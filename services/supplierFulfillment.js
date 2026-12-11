"use strict";

const mongoose = require("mongoose");
const { CheckoutGroup } = require("../model/checkoutGroup");
const { SupplierOrder, StoreCheckoutPolicy } = require("../model/supplierOrder");
const { reject } = require("./checkoutQuote");

const PAGE_SIZE = 25;
const fulfillmentSteps = ["AWAITING_ACCEPTANCE", "ACCEPTED", "READY", "FULFILLED"];

function parseId(value) {
  if (typeof value !== "string" || !/^[a-f\d]{24}$/i.test(value)) {
    reject(400, "Invalid supplier order reference.");
  }
  return new mongoose.Types.ObjectId(value);
}

function assignedStores(actor) {
  return StoreCheckoutPolicy.distinct("store", { order_managers: actor });
}

async function listOrders(actor, before) {
  const stores = await assignedStores(actor);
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
      pipeline: [{ $match: { status: "PAYMENT_VERIFIED" } }, { $project: { "fulfillment.method": 1, orders: 1 } }]
    } },
    { $unwind: "$purchase" },
    { $match: { $expr: { $in: ["$_id", { $ifNull: ["$purchase.orders", []] }] } } },
    { $limit: PAGE_SIZE + 1 },
    { $project: {
      _id: 0, id: { $toString: "$_id" }, status: 1, createdAt: 1,
      store_name: "$quote.store_name", method: "$purchase.fulfillment.method",
      currency: "$quote.currency", total_cents: "$quote.total_cents",
      items: { $map: { input: "$quote.line_items", as: "line", in: {
        name: "$$line.item_name", quantity: "$$line.quantity"
      } } }
    } }
  ]);
  const orders = rows.slice(0, PAGE_SIZE);
  return { assigned: true, orders, next: rows.length > PAGE_SIZE ? orders[PAGE_SIZE - 1].id : null };
}

async function updateStatus(actor, id, target) {
  const step = fulfillmentSteps.indexOf(target);
  if (step < 1) reject(400, "Choose Accept, Ready or Confirm pickup.");
  const filter = { _id: parseId(id), store: { $in: await assignedStores(actor) } };
  const order = await SupplierOrder.findOne(filter).select("checkout").lean();
  if (!order) reject(404, "Supplier order unavailable.");
  const checkout = await CheckoutGroup.findOne({
    _id: order.checkout, orders: order._id, status: "PAYMENT_VERIFIED"
  }).select("fulfillment.method").lean();
  if (!checkout) reject(409, "This order is no longer available for fulfillment.");
  if (target === "FULFILLED" && checkout.fulfillment?.method !== "PICKUP") {
    reject(409, "Only pickup orders can be marked as picked up.");
  }

  // Compare and update the same document that a full refund moves out of fulfillment.
  // Repeated or delayed requests must not append a second event or move an order backwards.
  const updated = await SupplierOrder.findOneAndUpdate({ ...filter, status: fulfillmentSteps[step - 1] }, {
    $set: { status: target },
    $push: { status_history: { status: target, changed_by: actor, changed_at: new Date() } }
  }, { new: true, runValidators: true }).select("status").lean();
  const current = updated || await SupplierOrder.findOne(filter).select("status").lean();
  if (!current) reject(404, "Supplier order unavailable.");
  if (fulfillmentSteps.indexOf(current.status) >= step) {
    return { id: String(current._id), status: current.status };
  }
  reject(409, "The order status has changed. Refresh the order list.");
}

module.exports = { listOrders, updateStatus };
