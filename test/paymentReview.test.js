"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { review } = require("../services/paymentReview");

test("flag unresolved delivery refunds and inconsistent order snapshots without exposing amounts as balanced", () => {
  const q = {store:"store",store_name:"Store",currency:"USD",subtotal_cents:500,discount_cents:40,
    tax_cents:30,delivery_cents:100,total_cents:590};
  const group = {...q,_id:"checkout",payment_provider:"stripe",payment_reference:"ref",payment_intent:"intent",
    customer:"buyer",status:"PAYMENT_VERIFIED",orders:["order"],supplier_quotes:[q],item_subtotal_cents:500,
    fulfillment:{method:"DELIVERY",address:"private"}};
  const order = {_id:"order",checkout:"checkout",store:q.store,customer:"buyer",quote:{...q},status:"READY",delivery_batch:"batch"};
  assert.equal(review(group,[order]).remaining_cents,590);
  order.status = "REFUND_PENDING";
  const held = review(group,[order]);
  assert.ok(held.issues.includes("Check delivery assignment"));
  assert.equal(held.remaining_cents,null);
  assert.ok(!JSON.stringify(held).includes("private"));
  order.quote.tax_cents++;
  assert.ok(review(group,[order]).issues.includes("Supplier allocation mismatch"));
  assert.equal(review(group,[]).remaining_cents,null);
  group.fulfillment.method = "SHIPPING";
  q.shipping_source = "SUPPLIER_DIRECT";
  assert.ok(review(group,[order]).issues.includes("Check shipping source"));
});
