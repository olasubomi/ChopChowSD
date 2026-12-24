"use strict";

// Staging pickup only. Provider calls must stay outside retryable transactions.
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

async function requestCancellation(actor, id, unavailable) {
  await verifiedCustomer(actor);
  return atomic(async session => {
    const order = await SupplierOrder.findById(objectId(id)).session(session).lean();
    if (!order || (String(order.customer) !== actor && !(await assignedStores(actor, "fulfillment", order.store, session)).length)) {
      reject(404, "Supplier order unavailable.");
    }
    if (order.status === "REFUND_PENDING") return order.status;
    if (order.status !== "AWAITING_ACCEPTANCE") reject(409, "Only an unaccepted pickup may be cancelled.");
    const { allocation } = await purchase(order, session);
    const missing = [];
    if (String(order.customer) !== actor) {
      const lines = allocation.line_items;
      const indexes = unavailable ?? (lines.length === 1 ? [0] : []);
      if (!Array.isArray(indexes) || !indexes.length || indexes.length > lines.length ||
          new Set(indexes).size !== indexes.length ||
          indexes.some(i => !Number.isInteger(i) || i < 0 || i >= lines.length)) {
        reject(400, "Select the unavailable items in this pickup.");
      }
      for (const index of indexes) {
        const line = lines[index];
        const held = await StoreInventoryV2.updateOne({
          _id: line.inventory, store: order.store, item: line.item
        }, {$set: {availability: "UNAVAILABLE", stock_review_required: true},
          $inc: {revision: 1, pending_stockouts: 1}}, {session});
        if (!held.matchedCount) reject(409, "Inventory requires review.");
        missing.push(line.inventory);
      }
    }
    const result = await SupplierOrder.updateOne({_id: order._id, status: order.status}, {
      $set: {status: "REFUND_PENDING", unavailable_inventory: missing, cancellation_reason: String(order.customer) === actor ? "CUSTOMER" : "SUPPLIER_UNAVAILABLE"},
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
    if (!order.refund_approved_by || !order.refund_approved_at || !order.cancellation_reason) {
      reject(409, "Administrator approval is required.");
    }
    const {group, allocation} = await purchase(order, session);
    const amount = allocation.total_cents;
    const total = (group.supplier_refunded_cents || 0) + amount;
    if (refund.payment_intent !== group.payment_intent || refund.amount !== amount ||
        refund.currency !== group.currency.toLowerCase() || total > group.total_cents ||
        (order.refund_reference && order.refund_reference !== reference) ||
        await SupplierOrder.exists({_id: {$ne: orderId}, refund_reference: reference}).session(session)) {
      reject(409, "Refund allocation mismatch.");
    }
    const result = await SupplierOrder.updateOne({_id: order._id, status: "REFUND_PENDING"}, {
      $set: {status: "REFUNDED", refund_reference: reference, refund_cents: amount},
      $push: {status_history: {status: "REFUNDED", source: "STRIPE", changed_at: new Date()}}
    }, {session});
    if (!result.modifiedCount) reject(409, "Order changed during reconciliation.");
    const held = new Set((order.unavailable_inventory || []).map(String));
    for (const line of allocation.line_items) {
      const missing = held.has(String(line.inventory));
      if (!line.tracked && !missing) continue;
      const update = await StoreInventoryV2.updateOne({
        _id: line.inventory, store: order.store, item: line.item,
        stock_policy: line.tracked ? "TRACKED" : "MADE_TO_ORDER",
        ...(missing && {pending_stockouts: {$gt:0}, stock_review_required:true, availability:"UNAVAILABLE"})
      }, {$inc: {revision: 1, ...(line.tracked && {quantity_in_stock:line.quantity}),
        ...(missing && {pending_stockouts:-1})}}, {session});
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


async function pendingRefunds() {
  const pending = await SupplierOrder.find({status:"REFUND_PENDING"})
    .sort({updatedAt:1}).limit(50).select("quote.store_name quote.total_cents quote.currency cancellation_reason refund_approved_at").lean();
  return pending.map(order => ({
    id: String(order._id), store_name: order.quote.store_name, total_cents: order.quote.total_cents,
    currency: order.quote.currency, reason: order.cancellation_reason, approved: !!order.refund_approved_at
  }));
}

// An existing approval may only retrieve the original refund, even after a timeout.
async function approveRefund(actor, id, gateway) {
  const orderId = objectId(id);
  const approval = await atomic(async session => {
    const order = await SupplierOrder.findById(orderId).select("+refund_reference").session(session).lean();
    if (!order || order.status !== "REFUND_PENDING") reject(409, "No pending refund.");
    const { group, allocation } = await purchase(order, session);
    if (order.refund_reference) return {reference:order.refund_reference};
    if (order.refund_approved_at) return {lookup: group.payment_intent};
    if (group.status !== "PAYMENT_VERIFIED" || (group.supplier_refunded_cents || 0) + allocation.total_cents > group.total_cents) {
      reject(409, "Review the existing payment before retrying.");
    }
    await SupplierOrder.updateOne({_id: orderId, status:"REFUND_PENDING"}, {
      $set: {refund_approved_by: actor, refund_approved_at: new Date()}
    }, {session});
    return {intent: group.payment_intent, amount: allocation.total_cents};
  });
  if (approval.reference) return confirmRefund(orderId, approval.reference, gateway);
  if (approval.lookup) {
    const reference = await gateway.findRefund(approval.lookup, orderId);
    return confirmRefund(orderId, reference, gateway);
  }
  const result = await gateway.createRefund(orderId, approval.intent, approval.amount);
  if (!result || (result.livemode !== undefined && result.livemode !== false) || !/^re_[a-zA-Z0-9]+$/.test(result.id || "")) reject(502, "Refund requires provider review.");
  if (result.metadata?.supplier_order !== orderId || result.amount !== approval.amount || result.payment_intent !== approval.intent) {
    reject(502, "Refund does not match this order.");
  }
  await SupplierOrder.updateOne({_id:orderId, status:"REFUND_PENDING", refund_reference:{$exists:false}},
    {$set:{refund_reference:result.id}});
  return confirmRefund(orderId, result.id, gateway);
}

async function confirmRefund(id, reference, gateway) {
  const orderId = objectId(id);
  const approved = await SupplierOrder.exists({_id: orderId, refund_approved_at: {$type:"date"},
    $or: [{refund_reference: {$exists:false}}, {refund_reference: reference}]});
  if (!approved) reject(409, "Administrator approval is required.");
  const refund = await gateway.retrieveRefund(reference);
  if (refund?.id === reference && refund.livemode === false && refund.metadata?.supplier_order === orderId &&
      ["pending", "requires_action"].includes(refund.status)) return "REFUND_PENDING";
  return reconcileRefund(orderId, reference, async () => refund);
}

module.exports = { requestCancellation, reconcileRefund, pendingRefunds, approveRefund, confirmRefund };
