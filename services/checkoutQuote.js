"use strict";

const { createHash } = require("node:crypto");
const { isPurchasableInventory } = require("./inventoryAvailability");
const { buildSupplierOrders } = require("./checkoutGrouping");

const REGIONS = ["SAN_DIEGO_CA", "CHARLOTTE_NC", "DURHAM_NC"];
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
  if (!REGIONS.includes(body.region) || !["PICKUP", "DELIVERY"].includes(body.method)) reject(400, "Choose a supported region and pickup or delivery.");
  const fulfillment = { method: body.method, region: body.region, postal_code: "", address: "" };
  if (body.method === "DELIVERY") {
    if (typeof body.postal_code !== "string" || !/^\d{5}$/.test(body.postal_code) ||
        typeof body.address !== "string" || body.address.trim().length < 3 || body.address.length > 300) {
      reject(400, "Enter the full delivery address and five-digit ZIP code.");
    }
    fulfillment.postal_code = body.postal_code;
    fulfillment.address = body.address.trim();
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
  return { ...fulfillment, items: [...lines.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, line]) => line) };
}
function money(value) { return Number.isSafeInteger(value) && value >= 0; }
function tax(amount, rate) {
  if (!money(rate) || rate > 10000) reject(409, "Tax has not been confirmed for this offer.");
  const numerator = BigInt(amount) * BigInt(rate);
  return Number((numerator + 5000n) / 10000n);
}
function available(offer, policy, region) {
  const item = offer.item, supplier = offer.store;
  return Boolean(isPurchasableInventory(offer).ok && item?.item_status?.at(-1)?.status?.toLowerCase() === "public" &&
    item.item_available !== false && ["Product","Meal","Utensil"].includes(item.item_type) && item.item_name &&
    supplier?.status === "PUBLIC" && supplier.store_name && supplier.currency?.name === "USD" && offer.currency === "USD" &&
    policy?.region === region && ["CHOP_CHOW","THIRD_PARTY"].includes(policy.owner_type) &&
    money(offer.tax_bps) && offer.tax_bps <= 10000 && money(offer.unit_discount_cents ?? 0) &&
    (offer.unit_discount_cents || 0) <= offer.price_cents);
}
function makeQuote(request, offers, policies) {
  const policyByStore = new Map(policies.map(p => [String(p.store), p]));
  const byPair = new Map(offers.filter(o => o.store && o.item).map(o => [o.store._id + "/" + o.item._id, o]));
  const details = new Map();
  const quoted = request.items.map(line => {
    const key = line.store + "/" + line.item, offer = byPair.get(key), policy = policyByStore.get(line.store);
    if (!offer || !available(offer, policy, request.region)) reject(409, "A selected supplier offer is unavailable. Review your basket.");
    if (request.method === "PICKUP" ? !policy.pickup_enabled : !policy.delivery_postcodes?.includes(request.postal_code)) {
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
    group.delivery_cents = request.method === "PICKUP" ? 0 : policy.delivery_cents;
    if (!money(group.delivery_cents)) reject(409, "Delivery pricing is unavailable for one supplier.");
    group.tax_cents = group.delivery_cents ? tax(group.delivery_cents, policy.delivery_tax_bps) : 0;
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
  return { ...totals, currency: "USD", fulfillment, suppliers, quote_hash: digest({ request, suppliers }) };
}
module.exports = { CheckoutError, reject, objectId, normalize, available, makeQuote, digest, REGIONS };
