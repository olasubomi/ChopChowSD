"use strict";

const mongoose = require("mongoose");
const { User } = require("../db/dbMongo/config/db_buildSchema");
require("../model/item");
const { CheckoutGroup } = require("../model/checkoutGroup");
const { SupplierOrder, StoreCheckoutPolicy } = require("../model/supplierOrder");
const { StoreInventoryV2: Inventory } = require("../model/storeInventoryV2");
const { isCheckoutRegion } = require("../utils/checkoutRegion");
const { objectId, normalize, canShip, available, makeQuote, digest, reject } = require("./checkoutQuote");
const stripe = require("./stagingStripe");
const intentStatuses = [
  "requires_payment_method", "requires_confirmation", "requires_action", "processing",
  "requires_capture", "canceled", "succeeded"
];

async function rows(items, session) {
  const offers = await Inventory.find({ item: { $in: items }, availability: "AVAILABLE", migration_status: "VERIFIED", is_private: false })
    .session(session || null).populate("item", "item_name item_type item_status itemImage0")
    .populate("store", "store_name status currency").lean();
  const stores = offers.filter(row => row.store).map(row => row.store._id);
  const policies = await StoreCheckoutPolicy.find({ store: { $in: stores } }).select("+vendor_mappings").session(session || null).lean();
  return { offers, policies };
}
async function eligibleOffers(items, region) {
  if (!Array.isArray(items) || !items.length || items.length > 100) reject(400, "Choose 1 to 100 basket items.");
  if (region !== undefined && !isCheckoutRegion(region)) reject(400, "Choose a valid region.");
  const { offers, policies } = await rows(items.map(objectId));
  const byStore = new Map(policies.map(p => [String(p.store), p]));
  return offers.flatMap(row => {
    const policy = byStore.get(String(row.store?._id));
    if (!available(row, policy, region ?? policy?.region)) return [];
    return [{
      row, region: policy.region,
      shipping_enabled: canShip(row, policy),
      pickup_enabled: policy.pickup_enabled === true,
      delivery_enabled: Array.isArray(policy.delivery_postcodes) && policy.delivery_postcodes.some(zip => typeof zip === "string" && /^\d{5}$/.test(zip))
    }];
  });
}
async function options(items, region) {
  return (await eligibleOffers(items, region)).map(({ row, ...methods }) => ({
    item: String(row.item._id), store: String(row.store._id), store_name: row.store.store_name, item_name: row.item.item_name,
    unit_price_cents: row.price_cents, currency: row.currency, ...methods
  }));
}

// Internal snapshots only. Checkout still quotes and reserves against live inventory.
async function cartOffers(items) {
  const offers = await eligibleOffers(items);
  return new Map(offers.filter(o => o.pickup_enabled || o.delivery_enabled || o.shipping_enabled)
    .map(({ row }) => [row.item._id + ":" + row.store._id, {
      limit: row.stock_policy === "TRACKED" ? Math.min(999, row.quantity_in_stock) : 999,
      fields: { item_Name: row.item.item_name, item_type: row.item.item_type,
        item_image: row.item.itemImage0 || "", item_price: String(row.price_cents / 100) }
    }]));
}
async function quote(request, session, assignment) {
  const { offers, policies } = await rows(request.items.map(line => line.item), session);
  return makeQuote(request, offers, policies, assignment);
}
async function verifiedCustomer(id) {
  if (!id || !await User.exists({ _id: objectId(id), isVerified: true })) reject(403, "Sign in with a verified Chop Chow account.");
}
async function save(customer, body, rawKey) {
  if (typeof rawKey !== "string" || !/^[a-z0-9-]{16,80}$/i.test(rawKey)) reject(400, "A checkout retry key is required.");
  if (typeof body.quote_hash !== "string" || !/^[0-9a-f]{64}$/.test(body.quote_hash)) reject(400, "Review the latest supplier quote before continuing.");
  const request = normalize(body);
  const idempotency_key = digest([customer, rawKey]), request_hash = digest([request, body.quote_hash]);
  const existing = () => CheckoutGroup.findOne({ customer, idempotency_key }).lean();
  let group = await existing();
  if (!group && body.resume_only === true) reject(404, "Checkout could not be found.");
  if (!group) {
    const assignment = [];
    const { suppliers, fulfillment, quote_hash, ...amounts } = await quote(request, null, assignment);
    if (quote_hash !== body.quote_hash) reject(409, "The supplier quote changed. Review the updated price before continuing.");
    try {
      group = (await CheckoutGroup.create({ ...amounts, vendor_assignment:assignment.length ? assignment : undefined, customer, idempotency_key, request_hash, quote_hash, fulfillment,
        fulfillment_region: request.region, supplier_quotes: suppliers })).toObject();
    } catch (err) {
      if (err.code !== 11000) throw err;
      group = await existing();
      if (!group) throw err;
    }
  }
  if (group.request_hash !== request_hash) reject(409, "This retry belongs to a different checkout.");
  return group;
}
function restoreRequest(group) {
  const items = group.supplier_quotes.flatMap(g => g.line_items.map(line => ({
    item: String(line.item), store: String(g.store), quantity: line.quantity
  })));
  return normalize({ ...group.fulfillment, items });
}
async function owned(customer, id) {
  const group = await CheckoutGroup.findOne({ _id: objectId(id), customer }).lean();
  if (!group) reject(404, "Checkout could not be found.");
  return group;
}
async function providerStatus(customer, id) {
  if (process.env.STAGING_MODE !== "true") reject(404, "Payment status unavailable.");
  const group = await owned(customer, id);
  if (group.payment_provider !== "stripe" || !group.payment_reference) reject(404, "Payment status unavailable.");
  const remote = await stripe.retrieve(group.payment_reference);
  stripe.assertSession(group, remote);
  const intent = remote.payment_intent;
  return {
    session_status: ["open", "complete", "expired"].includes(remote.status) ? remote.status : null,
    payment_status: ["unpaid", "paid", "no_payment_required"].includes(remote.payment_status) ? remote.payment_status : null,
    intent_status: intentStatuses.includes(intent?.status) ? intent.status : null,
    has_payment_error: Boolean(intent?.last_payment_error)
  };
}
async function transaction(work) {
  const session = await mongoose.startSession();
  try { await session.withTransaction(() => work(session)); } finally { await session.endSession(); }
}
async function reserve(group, session) {
  const current = await quote(restoreRequest(group), session);
  if (current.quote_hash !== group.quote_hash) reject(409, "The supplier quote changed. Return to the basket for a new quote.");
  for (const supplier of group.supplier_quotes) {
    for (const line of supplier.line_items) {
      // A management edit must conflict with a payment that uses the previous
      // offer, even when there is no counted stock to decrement.
      const stock = line.tracked ? { stock_policy: "TRACKED", quantity_in_stock: { $gte: line.quantity } } :
        { stock_policy: "MADE_TO_ORDER" };
      const change = line.tracked ? { revision: 1, quantity_in_stock: -line.quantity } : { revision: 1 };
      const result = await Inventory.updateOne({ _id: line.inventory, ...stock }, { $inc: change }, { session });
      if (result.modifiedCount !== 1) reject(409, "A supplier has insufficient stock.");
    }
  }
}
async function pay(customer, id, gateway = stripe) {
  const group = await owned(customer, id);
  if (group.status === "PAYMENT_PENDING") {
    const remote = await gateway.retrieve(group.payment_reference);
    stripe.assertSession(group, remote);
    await settle(group._id, remote);
    if (remote.status === "open" && remote.payment_status === "unpaid") return hostedUrl(remote);
    return {};
  }
  if (group.status !== "DRAFT") return {};
  // A URL is only exposed after stock and the session ID are committed together.
  if (Date.now() - new Date(group.createdAt).getTime() > 12 * 3600000) reject(409, "This draft expired. Return to the basket for a new quote.");
  const remote = await gateway.createSession(group);
  stripe.assertSession(group, remote);
  if (remote.status !== "open" || remote.payment_status !== "unpaid" || remote.expires_at * 1000 <= Date.now()) {
    reject(409, "The payment session expired. Start a new checkout.");
  }
  const link = hostedUrl(remote);
  await transaction(async session => {
    const fresh = await CheckoutGroup.findById(group._id).session(session).lean();
    if (fresh.status === "PAYMENT_PENDING" && fresh.payment_reference === remote.id) return;
    if (fresh.status !== "DRAFT") reject(409, "The payment state changed. Refresh this checkout.");
    await reserve(fresh, session);
    await CheckoutGroup.updateOne({ _id: group._id }, { $set: { status: "PAYMENT_PENDING",
      payment_provider: "stripe", payment_reference: remote.id, expires_at: new Date(remote.expires_at * 1000) } }, { session });
  });
  return link;
}
function hostedUrl(remote) {
  const url = typeof remote.url === "string" ? URL.parse(remote.url) : null;
  if (url?.origin !== "https://checkout.stripe.com" || url.username || url.password) {
    reject(502, "The hosted payment link is unavailable.");
  }
  return { url: remote.url, sandbox: true, amount_total: remote.amount_total, currency: remote.currency };
}
async function releaseStock(group, session) {
  for (const supplier of group.supplier_quotes) {
    for (const line of supplier.line_items.filter(entry => entry.tracked)) {
      const result = await Inventory.updateOne({ _id: line.inventory, stock_policy: "TRACKED" },
        { $inc: { quantity_in_stock: line.quantity, revision: 1 } }, { session });
      if (!result.matchedCount) reject(503, "Stock reconciliation requires review.");
    }
  }
}
async function settle(id, remote) {
  await transaction(async session => {
    const group = await CheckoutGroup.findById(id).session(session).lean();
    if (!group || !group.payment_reference) return;
    stripe.assertSession(group, remote);
    const intent = remote.payment_intent;
    if (group.status === "PAYMENT_VERIFIED" && intent?.id === group.payment_intent && intent?.latest_charge?.refunded === true) {
      await SupplierOrder.updateMany({
        checkout: id, status: { $in: ["AWAITING_ACCEPTANCE", "ACCEPTED", "READY"] }
      }, { $set: { status: "REFUNDED" } }, { session });
      await CheckoutGroup.updateOne({ _id: id }, { $set: { status: "REFUNDED" } }, { session });
      return;
    }
    if (group.status !== "PAYMENT_PENDING") return;
    if (remote.status === "complete" && remote.payment_status === "paid") {
      if (intent?.status !== "succeeded" || intent.amount_received !== group.total_cents || intent.currency !== remote.currency) {
        reject(502, "Payment confirmation is still pending.");
      }
      if (intent.latest_charge?.refunded) {
        await releaseStock(group, session);
        await CheckoutGroup.updateOne({ _id: id }, { $set: { status: "REFUNDED", payment_intent: intent.id } }, { session });
        return;
      }
      const children = group.supplier_quotes.map(snapshot => ({ checkout: id, customer: group.customer, store: snapshot.store, quote: snapshot }));
      const orders = await SupplierOrder.insertMany(children, { session, ordered: true });
      await CheckoutGroup.updateOne({ _id: id }, { $set: { status: "PAYMENT_VERIFIED",
        payment_intent: intent.id, orders: orders.map(order => order._id) } }, { session });
    } else if (remote.status === "expired" && remote.payment_status === "unpaid") {
      await releaseStock(group, session);
      await CheckoutGroup.updateOne({ _id: id }, { $set: { status: "PAYMENT_FAILED" } }, { session });
    }
  });
}
async function receipt(group) {
  const orders = group.orders?.length ? await SupplierOrder.find({ checkout: group._id, customer: group.customer }).select("store status tracking refund_cents").lean() : [];
  return { id: String(group._id), status: group.status, payment_state: group.payment_state, currency: group.currency, fulfillment: group.fulfillment,
    item_subtotal_cents: group.item_subtotal_cents, tax_cents: group.tax_cents, delivery_cents: group.delivery_cents,
    discount_cents: group.discount_cents, total_cents: group.total_cents, suppliers: group.supplier_quotes,
    orders: orders.map(o => ({ id: String(o._id), store: String(o.store), status: o.status, tracking: o.tracking, refund_cents: o.refund_cents })), pickup_refunds_enabled: stripe.refundsEnabled(), payment_configured: stripe.configured() };
}
async function refresh(group, gateway = stripe) {
  if (group.status === "DRAFT" && Date.now() - new Date(group.createdAt).getTime() > 12 * 3600000) {
    await CheckoutGroup.updateOne({ _id: group._id, status: "DRAFT" }, { $set: { status: "CANCELLED" } });
    return CheckoutGroup.findById(group._id).lean();
  }
  if (group.status === "PAYMENT_PENDING") {
    const remote = await gateway.retrieve(group.payment_reference);
    stripe.assertSession(group, remote);
    if (remote.status !== "open") await settle(group._id, remote);
    const latest = await CheckoutGroup.findById(group._id).lean();
    if (latest.status === "PAYMENT_PENDING") {
      if (remote.payment_intent?.status === "requires_action") latest.payment_state = "REQUIRES_ACTION";
      if (remote.payment_intent?.last_payment_error && remote.payment_intent?.status === "requires_payment_method") latest.payment_state = "RETRY_PAYMENT";
    }
    return latest;
  }
  return group;
}
async function processEvent(event) {
  if (event.livemode !== false) return;
  const object = event.data?.object;
  if (["refund.created", "refund.updated"].includes(event.type) && object?.metadata?.supplier_order &&
      object.status === "succeeded" && stripe.configured()) {
    await require("./pickupCancellation").confirmRefund(object.metadata.supplier_order, object.id, stripe);
    return;
  }
  let group;
  if (["checkout.session.completed","checkout.session.expired","checkout.session.async_payment_succeeded","checkout.session.async_payment_failed"].includes(event.type)) {
    group = await CheckoutGroup.findOne({ payment_reference: object.id }).lean();
  } else if (event.type === "charge.refunded" && typeof object?.payment_intent === "string") {
    group = await CheckoutGroup.findOne({ payment_intent: object.payment_intent }).lean();
  }
  if (group) await settle(group._id, await stripe.retrieve(group.payment_reference));
}
async function reconcile() {
  if (!stripe.configured()) return;
  const pending = await CheckoutGroup.find({ status: "PAYMENT_PENDING", expires_at: { $lte: new Date() } })
    .sort({ expires_at: 1 }).limit(25).lean();
  for (const group of pending) {
    try { await refresh(group); } catch { console.warn("Staging checkout reconciliation deferred", String(group._id)); }
  }
}
module.exports = { normalize, options, cartOffers, quote, verifiedCustomer, save, owned, providerStatus, pay, settle, receipt, refresh, processEvent, reconcile };
