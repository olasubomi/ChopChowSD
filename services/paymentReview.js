"use strict";

const mongoose = require("mongoose");
const { CheckoutGroup } = require("../model/checkoutGroup");
const { SupplierOrder } = require("../model/supplierOrder");
const { reject } = require("./checkoutQuote");

const fields = ["subtotal_cents", "discount_cents", "delivery_cents", "tax_cents", "total_cents"];
const money = n => Number.isSafeInteger(n) && n >= 0;
const sum = (rows, key) => rows.reduce((n, row) => n + row[key], 0);
const equal = (a,b) => a != null && b != null && String(a) === String(b);

// Aggregation returns raw documents, including private fields. Only expose a
// generic issue when the audit trail cannot support this allocation.
function confirmedRefund(order, references) {
  const ref = order.refund_reference;
  if (typeof ref !== "string" || !/^re_[A-Za-z0-9]+$/.test(ref) || references.has(ref)) return false;
  references.add(ref);
  const events = Array.isArray(order.status_history)
    ? order.status_history.filter(event => event?.status === "REFUNDED") : [];
  const [event] = events;
  return events.length === 1 && (event.source === undefined || event.source === "STRIPE") &&
    !event.changed_by && order.refund_approved_by && order.refund_approved_at instanceof Date &&
    event.changed_at instanceof Date && event.changed_at >= order.refund_approved_at &&
    ["CUSTOMER","SUPPLIER_UNAVAILABLE"].includes(order.cancellation_reason);
}

// A ledger view of stored allocations. No fee schedule or payout authority is implied.
function review(group, orders) {
  const quotes = group.supplier_quotes || [];
  const issues = new Set();
  if (!group.payment_intent || group.payment_provider !== "stripe" || !group.payment_reference) issues.add("Missing payment evidence");
  if (!quotes.length || quotes.length !== orders.length || orders.length !== group.orders?.length ||
      new Set(quotes.map(q => String(q.store))).size !== quotes.length) issues.add("Supplier split mismatch");
  for (const key of fields) {
    const total = group[key === "subtotal_cents" ? "item_subtotal_cents" : key];
    if (!money(total) || total !== sum(quotes,key)) issues.add("Checkout totals differ");
  }
  const references = new Set();
  const suppliers = quotes.map(q => {
    const order = orders.find(o => equal(o.store,q.store));
    if (!order || !group.orders?.some(id => equal(order._id,id)) || !equal(order.customer,group.customer) ||
        !equal(order.quote?.store,q.store) || !equal(order.checkout,group._id) ||
        order.quote?.currency !== q.currency || q.currency !== group.currency ||
        fields.some(key => !money(q[key]) || q[key] !== order.quote?.[key]) ||
        q.subtotal_cents - q.discount_cents + q.tax_cents + q.delivery_cents !== q.total_cents) {
      issues.add("Supplier allocation mismatch");
    }
    const refunded = order?.refund_cents ?? 0;
    if (!money(refunded) || (order?.status === "REFUNDED" ?
      refunded <= 0 || refunded !== q.total_cents || !confirmedRefund(order, references) : refunded !== 0)) issues.add("Unverified supplier refund");
    if (order?.delivery_batch && ["REFUND_PENDING","REFUNDED"].includes(order.status)) issues.add("Check delivery assignment");
    if (group.fulfillment?.method === "SHIPPING" && q.shipping_source === "SUPPLIER_DIRECT") {
      const sources = (group.vendor_assignment || []).filter(row => equal(row.store,q.store));
      if (q.owner_type !== "CHOP_CHOW" || !q.line_items?.length || sources.length !== q.line_items.length ||
          new Set(sources.map(row => String(row.vendor))).size !== 1 ||
          q.line_items.some(line => !sources.some(row => equal(row.inventory,line.inventory) &&
            row.quantity === line.quantity && row.vendor && row.sku && row.unit && row.pack > 0 &&
            money(row.cost) && money(row.freight)))) issues.add("Check shipping source");
    }
    return {
      id: order ? String(order._id) : null, store: q.store_name, status: order?.status || "MISSING",
      source: q.shipping_source, ...Object.fromEntries(fields.map(k => [k,q[k]])), refunded_cents: refunded
    };
  });
  const refunded = sum(suppliers, "refunded_cents");
  if (refunded !== (group.supplier_refunded_cents ?? 0) || refunded > group.total_cents ||
      (group.status === "REFUNDED") !== (refunded === group.total_cents)) issues.add("Refund totals differ");
  return {
    id: String(group._id), currency: group.currency, method: group.fulfillment?.method,
    captured_cents: group.total_cents, refunded_cents: refunded,
    remaining_cents: issues.size ? null : group.total_cents - refunded, issues: [...issues], suppliers
  };
}

async function paymentReview(before) {
  const match = {status: {$in:["PAYMENT_VERIFIED","REFUNDED"]}};
  if (before !== undefined) {
    if (typeof before !== "string" || !/^[a-f0-9]{24}$/i.test(before)) reject(400,"Invalid page reference.");
    match._id = {$lt:new mongoose.Types.ObjectId(before)};
  }
  const rows = await CheckoutGroup.aggregate([
    {$match:match}, {$sort:{_id:-1}}, {$limit:21},
    {$lookup:{from:SupplierOrder.collection.name,localField:"_id",foreignField:"checkout",as:"children"}}
  ]);
  return {payments:rows.slice(0,20).map(row => review(row,row.children)),next:rows.length > 20 ? String(rows[19]._id) : null};
}
module.exports = {review, paymentReview};
