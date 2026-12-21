"use strict";
const { assignedStores } = require("./supplierPermissions");

const mongoose = require("mongoose");
const { CheckoutGroup } = require("../model/checkoutGroup");
const { SupplierOrder } = require("../model/supplierOrder");
const { reject } = require("./checkoutQuote");

const PAGE_SIZE = 25;
const fulfillmentSteps = ["AWAITING_ACCEPTANCE", "ACCEPTED", "READY", "FULFILLED"];

function parseId(value) {
  if (typeof value !== "string" || !/^[a-f\d]{24}$/i.test(value)) {
    reject(400, "Invalid supplier order reference.");
  }
  return new mongoose.Types.ObjectId(value);
}

async function listOrders(actor, before) {
  const stores = await assignedStores(actor, "fulfillment");
  const filter = { store: { $in: stores } };
  if (before !== undefined) filter._id = { $lt: parseId(before) };
  if (!stores.length) return { assigned: false, orders: [], next: null };

  const rows = await SupplierOrder.aggregate([
    { $match: filter },
    { $sort: { _id: -1 } },
    { $lookup: {
      from: CheckoutGroup.collection.name,
      localField: "checkout",
      foreignField: "_id",
      as: "purchase",
      pipeline: [{ $match: { status: { $in: ["PAYMENT_VERIFIED", "REFUNDED"] } } }, { $project: { fulfillment: 1, orders: 1, status: 1 } }]
    } },
    { $unwind: "$purchase" },
    { $match: { $or: [{"purchase.status": "PAYMENT_VERIFIED"}, {status: {$in:["REFUND_PENDING","REFUNDED"]}, cancellation_reason: {$exists:true}}] } },
    { $match: { $expr: { $in: ["$_id", { $ifNull: ["$purchase.orders", []] }] } } },
    { $limit: PAGE_SIZE + 1 },
    { $project: {
      _id: 0, id: { $toString: "$_id" }, status: 1, createdAt: 1,
      store_name: "$quote.store_name", method: "$purchase.fulfillment.method",
      tracking: 1, shipping_source: "$quote.shipping_source",
      ship_to: { $cond: [{ $and: [
        { $eq: ["$purchase.fulfillment.method", "SHIPPING"] },
        { $eq: ["$status", "ACCEPTED"] }
      ] }, "$purchase.fulfillment", "$$REMOVE"] },
      currency: "$quote.currency", total_cents: "$quote.total_cents",
      items: { $map: { input: "$quote.line_items", as: "line", in: {
        name: "$$line.item_name", quantity: "$$line.quantity"
      } } }
    } }
  ]);
  const orders = rows.slice(0, PAGE_SIZE);
  return { assigned: true, pickup_refunds_enabled: require("./stagingStripe").refundsEnabled(), orders, next: rows.length > PAGE_SIZE ? orders[PAGE_SIZE - 1].id : null };
}

async function updateStatus(actor, id, target, tracking) {
  if (![...fulfillmentSteps.slice(1), "SHIPPED"].includes(target)) reject(400, "Unknown order action.");
  const filter = { _id: parseId(id), store: { $in: await assignedStores(actor, "fulfillment") } };
  const order = await SupplierOrder.findOne(filter).select("checkout").lean();
  if (!order) reject(404, "Supplier order unavailable.");
  const checkout = await CheckoutGroup.findOne({
    _id: order.checkout, orders: order._id, status: "PAYMENT_VERIFIED"
  }).select("fulfillment.method").lean();
  if (!checkout) reject(409, "This order is no longer available for fulfillment.");
  const shipping = checkout.fulfillment?.method === "SHIPPING";
  const steps = shipping ? ["AWAITING_ACCEPTANCE", "ACCEPTED", "SHIPPED"] : fulfillmentSteps;
  const step = steps.indexOf(target);
  if (step < 1) reject(409, "This action does not match the fulfillment method.");
  const changes = { status: target };
  if (target === "SHIPPED") {
    if (!["USPS", "UPS", "FedEx", "DHL"].includes(tracking?.carrier) ||
        typeof tracking.number !== "string" || !/^[A-Za-z0-9-]{6,50}$/.test(tracking.number)) {
      reject(400, "Choose a carrier and enter a tracking number.");
    }
    changes.tracking = { carrier: tracking.carrier, number: tracking.number };
  }
  if (target === "FULFILLED" && checkout.fulfillment?.method !== "PICKUP") {
    reject(409, "Only pickup orders can be marked as picked up.");
  }

  // Compare and update the same document that a full refund moves out of fulfillment.
  // Repeated or delayed requests must not append a second event or move an order backwards.
  const updated = await SupplierOrder.findOneAndUpdate({ ...filter, status: steps[step - 1] }, {
    $set: changes,
    $push: { status_history: { status: target, changed_by: actor, changed_at: new Date() } }
  }, { new: true, runValidators: true }).select("status tracking").lean();
  const current = updated || await SupplierOrder.findOne(filter).select("status tracking").lean();
  if (!current) reject(404, "Supplier order unavailable.");
  if (target === "SHIPPED" && current.status === target &&
      (current.tracking?.carrier !== tracking.carrier || current.tracking?.number !== tracking.number)) {
    reject(409, "This shipment already has different tracking details.");
  }
  if (steps.indexOf(current.status) >= step) {
    return { id: String(current._id), status: current.status, ...(current.tracking && {tracking: current.tracking}) };
  }
  reject(409, "The order status has changed. Refresh the order list.");
}

module.exports = { listOrders, updateStatus };
