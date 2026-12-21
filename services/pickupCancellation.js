"use strict";

// Internal reconciliation only. No HTTP entry point or refund initiation.
// The provider reader must retrieve an independently approved test refund.
const mongoose = require("mongoose");
const { CheckoutGroup } = require("../model/checkoutGroup");
const { assignedStores } = require("./supplierPermissions");
const { SupplierOrder } = require("../model/supplierOrder");
const { StoreInventoryV2 } = require("../model/storeInventoryV2");
const { objectId, reject } = require("./checkoutQuote");
const { verifiedCustomer } = require("./checkout");

async function atomic(work) {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => { result = await work(session); });
    return result;
  } finally {
    await session.endSession();
  }
}

async function purchase(order, session) {
  const group = await CheckoutGroup.findOne({
    _id: order.checkout, orders: order._id, customer: order.customer,
    payment_provider: "stripe", payment_reference: /^cs_test_[A-Za-z0-9]+$/,
    // A full-charge event can precede the last supplier refund notification.
    // Only reconcile an already pending allocation in that case.
    status: order.status === "REFUND_PENDING" ? { $in: ["PAYMENT_VERIFIED", "REFUNDED"] } : "PAYMENT_VERIFIED",
    "fulfillment.method": "PICKUP"
  }).session(session).lean();
  const allocation = group?.supplier_quotes.find(q => String(q.store) === String(order.store));
  if (!group?.payment_intent || !allocation || allocation.total_cents <= 0 ||
      allocation.total_cents !== order.quote.total_cents || allocation.currency !== group.currency ||
      allocation.delivery_cents !== 0 || order.delivery_batch) {
    reject(409, "This order requires a payment review.");
  }
  return { group, allocation };
}

async function requestCancellation(actor, id) {
  await verifiedCustomer(actor);
  return atomic(async session => {
    const order = await SupplierOrder.findById(objectId(id)).session(session).lean();
    if (!order || (String(order.customer) !== actor && !(await assignedStores(actor, "fulfillment", order.store, session)).length)) {
      reject(404, "Supplier order unavailable.");
    }
    if (order.status === "REFUND_PENDING") return order.status;
    if (order.status !== "AWAITING_ACCEPTANCE") reject(409, "Only an unaccepted pickup may be cancelled.");
    await purchase(order, session);
    const result = await SupplierOrder.updateOne({_id: order._id, status: order.status}, {
      $set: {status: "REFUND_PENDING"},
      $push: {status_history: {status: "REFUND_PENDING", changed_by: actor, changed_at: new Date()}}
    }, {session});
    if (!result.modifiedCount) reject(409, "Order changed during cancellation.");
    return "REFUND_PENDING";
  });
}

async function reconcileRefund(id, reference, readRefund) {
  const orderId = objectId(id);
  if (!/^re_[A-Za-z0-9]+$/.test(reference)) reject(400, "Invalid refund reference.");
  const refund = await readRefund(reference);
  if (!refund || refund.object !== "refund" || refund.livemode !== false || refund.id !== reference ||
      refund.metadata?.supplier_order !== orderId || refund.status !== "succeeded") {
    reject(409, "No confirmed matching sandbox refund.");
  }
  return atomic(async session => {
    const order = await SupplierOrder.findById(orderId).select("+refund_reference").session(session).lean();
    if (order?.status === "REFUNDED" && order.refund_reference === reference) return "REFUNDED";
    if (order?.status !== "REFUND_PENDING") reject(409, "No pending supplier refund.");
    const {group, allocation} = await purchase(order, session);
    const amount = allocation.total_cents;
    const total = (group.supplier_refunded_cents || 0) + amount;
    if (refund.payment_intent !== group.payment_intent || refund.amount !== amount ||
        refund.currency !== group.currency.toLowerCase() || total > group.total_cents ||
        await SupplierOrder.exists({refund_reference: reference}).session(session)) {
      reject(409, "Refund allocation mismatch.");
    }
    const result = await SupplierOrder.updateOne({_id: order._id, status: "REFUND_PENDING"}, {
      $set: {status: "REFUNDED", refund_reference: reference, refund_cents: amount},
      $push: {status_history: {status: "REFUNDED", changed_at: new Date()}}
    }, {session});
    if (!result.modifiedCount) reject(409, "Order changed during reconciliation.");
    for (const line of allocation.line_items.filter(line => line.tracked)) {
      const update = await StoreInventoryV2.updateOne({
        _id: line.inventory, store: order.store, item: line.item, stock_policy: "TRACKED"
      }, {$inc: {quantity_in_stock: line.quantity, revision: 1}}, {session});
      if (!update.matchedCount) reject(409, "Inventory requires review.");
    }
    const state = {supplier_refunded_cents: total};
    if (total === group.total_cents && !await SupplierOrder.exists({
      checkout: group._id, status: {$ne: "REFUNDED"}
    }).session(session)) state.status = "REFUNDED";
    await CheckoutGroup.updateOne({_id: group._id}, {$set: state}, {session});
    return "REFUNDED";
  });
}

module.exports = {requestCancellation, reconcileRefund};
