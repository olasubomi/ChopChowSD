"use strict";

const { createHash } = require("node:crypto");
const { isCheckoutRegion } = require("../utils/checkoutRegion");
const { isPurchasableInventory, isPurchasableItem, isPurchasableStore } = require("./inventoryAvailability");
const { buildSupplierOrders } = require("./checkoutGrouping");

class CheckoutError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
function reject(status, message) { throw new CheckoutError(status, message); }
function objectId(value) {
  if (typeof value !== "string" || !/^[a-f\d]{24}$/i.test(value)) reject(400, "Choose a valid item and supplier.");
  return value.toLowerCase();
}
function digest(value) { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
function normalize(body = {}) {
  if (!Array.isArray(body.items) || !body.items.length || body.items.length > 100) reject(400, "Choose 1 to 100 basket lines.");
  if (!isCheckoutRegion(body.region) || !["PICKUP", "DELIVERY", "SHIPPING"].includes(body.method)) reject(400, "Choose a valid region and fulfillment method.");
  const fulfillment = { method: body.method, region: body.region, postal_code: "", address: "" };
  if (body.method === "DELIVERY") {
    if (typeof body.postal_code !== "string" || !/^\d{5}$/.test(body.postal_code) ||
        typeof body.address !== "string" || body.address.trim().length < 3 || body.address.length > 300) {
      reject(400, "Enter the full delivery address and five-digit ZIP code.");
    }
    fulfillment.postal_code = body.postal_code;
    fulfillment.address = body.address.trim();
  }
  if (body.method === "SHIPPING") {
    for (const [key, max] of Object.entries({ recipient: 100, address: 200, city: 100, state: 2, postal_code: 5 })) {
      const value = body[key];
      if (typeof value !== "string" || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value)) {
        reject(400, "Enter the recipient and complete US shipping address.");
      }
      fulfillment[key] = value.trim();
    }
    fulfillment.state = fulfillment.state.toUpperCase();
    if (!/^[A-Z]{2}$/.test(fulfillment.state) || !/^\d{5}$/.test(fulfillment.postal_code) || fulfillment.address.length < 3) {
      reject(400, "Enter a street address, two-letter state and five-digit ZIP code.");
    }
  }
  const lines = new Map();
  for (const line of body.items) {
    const item = objectId(line?.item), store = objectId(line?.store);
    if (!Number.isSafeInteger(line.quantity) || line.quantity < 1) reject(400, "Choose a whole, positive quantity.");
    const key = store + "/" + item;
    const quantity = (lines.get(key)?.quantity || 0) + line.quantity;
    if (quantity > 999) reject(400, "The maximum quantity per supplier item is 999.");
    lines.set(key, { item, store, quantity });
  }
  if (body.method === "SHIPPING" && new Set([...lines.values()].map(line => line.store)).size !== 1) {
    reject(409, "Ship items from one store at a time.");
  }
  return { ...fulfillment, items: [...lines.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, line]) => line) };
}
function money(value) { return Number.isSafeInteger(value) && value >= 0; }
function tax(amount, rate) {
  if (!money(rate) || rate > 10000) reject(409, "Tax has not been confirmed for this offer.");
  const numerator = BigInt(amount) * BigInt(rate);
  return Number((numerator + 5000n) / 10000n);
}
function available(offer, policy, region) {
  return Boolean(isPurchasableInventory(offer).ok &&
    isPurchasableItem(offer.item) && isPurchasableStore(offer.store) && offer.currency === "USD" &&
    isCheckoutRegion(policy?.region) && policy.region === region && ["CHOP_CHOW","THIRD_PARTY"].includes(policy.owner_type) &&
    money(offer.tax_bps) && offer.tax_bps <= 10000 && money(offer.unit_discount_cents ?? 0) &&
    (offer.unit_discount_cents || 0) <= offer.price_cents);
}
function mapping(offer, policy) {
  const matches = policy.vendor_mappings?.filter(m => String(m.inventory) === String(offer._id));
  if (matches?.length !== 1) return;
  const row = matches[0];
  if (row.approved !== true || !/^[a-f0-9]{24}$/i.test(String(row.vendor)) ||
      ![row.sku, row.unit].every(v => typeof v === "string" && v.trim()) ||
      !money(row.pack) || !row.pack || !money(row.cost) || !money(row.freight)) return;
  return { inventory:String(row.inventory), vendor:String(row.vendor), sku:row.sku,
    pack:row.pack, unit:row.unit, cost:row.cost, freight:row.freight };
}
function canShip(offer, policy) {
  const ship = policy?.shipping;
  return policy?.owner_type === "CHOP_CHOW" && ["SUPPLIER_DIRECT", "WAREHOUSE"].includes(ship?.source) &&
    Array.isArray(ship.inventory) && ship.inventory.some(id => String(id) === String(offer._id)) &&
    Array.isArray(ship.destinations) && ship.destinations.some(value => /^[A-Z]{2}-[0-9]{5}$/.test(value)) &&
    (ship.source === "WAREHOUSE" || Boolean(mapping(offer, policy))) && money(ship.cents) && money(ship.tax_bps) && ship.tax_bps <= 10000;
}
function makeQuote(request, offers, policies, assignment = []) {
  const policyByStore = new Map(policies.map(p => [String(p.store), p]));
  const byPair = new Map(offers.filter(o => o.store && o.item).map(o => [o.store._id + "/" + o.item._id, o]));
  const details = new Map();
  const quoted = request.items.map(line => {
    const key = line.store + "/" + line.item, offer = byPair.get(key), policy = policyByStore.get(line.store);
    if (!offer || !available(offer, policy, request.region)) reject(409, "A selected supplier offer is unavailable. Review your basket.");
    if (request.method === "SHIPPING") {
      if (!canShip(offer, policy) || !policy.shipping.destinations.includes(request.state + "-" + request.postal_code)) {
        reject(409, "Shipping is unavailable for this item or destination.");
      }
      if (policy.shipping.source === "SUPPLIER_DIRECT") {
        const source = mapping(offer, policy);
        if (assignment.length && assignment[0].vendor !== source.vendor)
          reject(409, "Choose items from one fulfillment source per shipment.");
        assignment.push({ ...source, quantity:line.quantity, store:line.store });
      }
    } else if (request.method === "PICKUP" ? !policy.pickup_enabled : !policy.delivery_postcodes?.includes(request.postal_code)) {
      reject(409, "One of the suppliers cannot fulfill this basket at the selected location.");
    }
    if (offer.stock_policy === "TRACKED" && offer.quantity_in_stock < line.quantity) reject(409, "A supplier has fewer units available than requested.");
    const subtotal = offer.price_cents * line.quantity;
    if (!money(subtotal)) reject(409, "The supplier price is outside the supported range.");
    const discount = (offer.unit_discount_cents || 0) * line.quantity;
    details.set(key, { inventory: String(offer._id), item_name: offer.item.item_name, tracked: offer.stock_policy === "TRACKED",
      discount_cents: discount, tax_cents: tax(subtotal - discount, offer.tax_bps) });
    return { itemId: line.item, storeId: line.store, itemType: offer.item.item_type, unitPriceCents: offer.price_cents,
      quantity: line.quantity, currency: offer.currency, region: policy.region, ownerType: policy.owner_type };
  });
  const suppliers = buildSupplierOrders(quoted, { currency: "USD", region: request.region });
  const totals = { item_subtotal_cents: 0, delivery_cents: 0, tax_cents: 0, discount_cents: 0, total_cents: 0 };
  for (const group of suppliers) {
    const policy = policyByStore.get(group.store);
    group.store_name = byPair.get(group.store + "/" + group.line_items[0].item).store.store_name;
    // Keep one transport fee in the existing receipt and Stripe allocation.
    const shipping = request.method === "SHIPPING" ? policy.shipping : null;
    if (shipping) group.shipping_source = shipping.source;
    group.delivery_cents = request.method === "PICKUP" ? 0 : shipping ? shipping.cents : policy.delivery_cents;
    if (!money(group.delivery_cents)) reject(409, "Delivery pricing is unavailable for one supplier.");
    group.tax_cents = group.delivery_cents ? tax(group.delivery_cents, shipping ? shipping.tax_bps : policy.delivery_tax_bps) : 0;
    group.discount_cents = 0;
    for (const line of group.line_items) {
      Object.assign(line, details.get(group.store + "/" + line.item));
      group.discount_cents += line.discount_cents;
      group.tax_cents += line.tax_cents;
    }
    group.total_cents = group.subtotal_cents - group.discount_cents + group.tax_cents + group.delivery_cents;
    totals.item_subtotal_cents += group.subtotal_cents;
    for (const key of ["delivery_cents","tax_cents","discount_cents","total_cents"]) totals[key] += group[key];
  }
  if (!Object.values(totals).every(money) || totals.total_cents < 50 || totals.total_cents > 99999999) {
    reject(409, "This total is outside the supported payment range.");
  }
  const { items, ...fulfillment } = request;
  return { ...totals, currency: "USD", fulfillment, suppliers, quote_hash: digest({ request, suppliers, assignment: assignment.length ? assignment : undefined }) };
}
module.exports = { canShip, CheckoutError, reject, objectId, normalize, available, makeQuote, digest };
