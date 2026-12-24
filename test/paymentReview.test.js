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

test("whole supplier refunds require distinct confirmation and approval evidence before balancing", () => {
  const quotes = ["one","two"].map(store => ({store,store_name:store,currency:"USD",subtotal_cents:500,
    discount_cents:40,tax_cents:30,delivery_cents:0,total_cents:490}));
  const group = {_id:"checkout",customer:"buyer",currency:"USD",payment_provider:"stripe",
    payment_reference:"ref",payment_intent:"intent",status:"REFUNDED",supplier_quotes:quotes,
    orders:["one","two"],item_subtotal_cents:1000,discount_cents:80,tax_cents:60,delivery_cents:0,
    total_cents:980,supplier_refunded_cents:980,fulfillment:{method:"PICKUP"}};
  const approved = new Date("2026-01-01T00:00:00Z");
  const event = {status:"REFUNDED",changed_at:new Date("2026-01-01T00:00:01Z")};
  const orders = quotes.map(quote => ({_id:quote.store,quote,store:quote.store,checkout:"checkout",
    customer:"buyer",status:"REFUNDED",refund_cents:490,refund_reference:"re_"+quote.store,
    refund_approved_by:"private-admin",refund_approved_at:approved,cancellation_reason:"CUSTOMER",
    status_history:[event]}));
  orders[1].status_history = [{...event,source:"STRIPE"}];
  const check = patch => review(group,[{...orders[0],...patch},orders[1]]);
  assert.equal(check({}).remaining_cents,0);
  assert.doesNotMatch(JSON.stringify(check({})), /private-admin|re_one|re_two/);
  for (const patch of [{refund_approved_by:null},{refund_approved_at:null},{cancellation_reason:null},
    {refund_reference:"bad"},{refund_reference:"re_two"},{status_history:[]},{status_history:[event,event]},
    {status_history:[{...event,changed_at:new Date(0)}]},{status_history:[{...event,source:"UNKNOWN"}]}]) {
    const result = check(patch);
    assert.ok(result.issues.includes("Unverified supplier refund"));
    assert.equal(result.remaining_cents,null);
  }
});
