"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");
const { normalize, makeQuote } = require("../services/checkoutQuote");
const stripe = require("../services/stagingStripe");
const { sample, records } = require("../scripts/checkoutSample");
function fixture() {
  const rows = records(x => x);
  const list = key => rows.filter(row => row.collection === key).map(row => row.doc);
  const offers = list("store_inventories_v2").map(row => ({
    ...row, item: list("items").find(i => i._id === row.item), store: list("suppliers").find(s => s._id === row.store)
  }));
  return { offers, policies: list("store_checkout_policies") };
}
function review(body = {}, change = () => {}) {
  const data = fixture();
  change(data);
  return makeQuote(normalize({ ...sample, method: "PICKUP", ...body }), data.offers, data.policies);
}
test("calculates pickup and delivery from independently priced stores", () => {
  const pickup = review();
  assert.deepEqual(pickup.suppliers.map(s => s.total_cents), [630,420]);
  assert.equal(pickup.total_cents, 1050);
  assert.equal(review({ method: "DELIVERY", address: "200 Test Way" }).total_cents, 1550);
});
test("cart amounts never determine the quote and duplicate lines have one quantity", () => {
  assert.equal(review({ total: 1, tax_cents: 9000, items: sample.items.map(x => ({ ...x, price: 99999 })) }).total_cents, 1050);
  const many = review({ items: [...sample.items, sample.items[0]] });
  assert.equal(many.suppliers[0].line_items[0].quantity, 2);
  assert.equal(many.total_cents, 1680);
});
test("only approved inventory, currency, stock, fulfillment and complete tax rules may be quoted", () => {
  for (const change of [
    d => { d.offers[0].currency = "NGN"; }, d => { d.offers[0].quantity_in_stock = 0; },
    d => { d.offers[0].item.item_status.push({ status: "Private" }); }, d => { d.offers[0].store.status = "PRIVATE"; },
    d => { d.offers[0].tax_bps = undefined; }, d => { d.offers[0].is_private = true; },
    d => { d.offers.pop(); }, d => { d.policies[0].region = "SAN_DIEGO_CA"; }
  ]) assert.throws(() => review({}, change));
  assert.throws(() => review({ method: "DELIVERY", address: "201 Test Lane", postal_code: "90210" }));
});
test("calculates approved line discounts before rounding tax to a cent", () => {
  const result = review({}, d => { d.offers[0].unit_discount_cents = 10; d.offers[0].tax_bps = 750; });
  assert.equal(result.suppliers[0].tax_cents, 44);
  assert.equal(result.total_cents, 1054);
});
test("validates test-mode webhook signatures, freshness and billing reference", () => {
  process.env.STAGING_MODE = "true";
  process.env.STRIPE_TEST_SECRET_KEY = "sk_test_local";
  const secret = process.env.STRIPE_TEST_WEBHOOK_SECRET = "local-fixture-secret";
  const body = Buffer.from('{"type":"checkout.session.completed"}');
  const sign = t => "t=" + t + ",v1=" + createHmac("sha256", secret).update(t + ".").update(body).digest("hex");
  assert.equal(stripe.webhookEvent(body, sign(Math.floor(Date.now()/1000))).type, "checkout.session.completed");
  assert.throws(() => stripe.webhookEvent(body, sign(1000)));
  const group = { _id: "abc", currency: "USD", total_cents: 1050 };
  const remote = { id: "cs_test_sample", object: "checkout.session", client_reference_id: "abc", mode: "payment", livemode: false, currency: "usd", amount_total: 1050 };
  stripe.assertSession(group, remote);
  for (const change of [{ amount_total: 50 }, { currency: "ngn" }, { livemode: true }, { client_reference_id: "other" }]) {
    assert.throws(() => stripe.assertSession(group, { ...remote, ...change }));
  }
});

test("first-party shipping quotes require an approved offer, destination and rate", () => {
  const body = { method: "SHIPPING", items: [sample.items[0]], recipient: "Demo Buyer",
    address: "12 Example St", city: "Durham", state: "nc", postal_code: "27701", delivery_cents: 0 };
  function enable(data) {
    Object.assign(data.policies[0], { owner_type: "CHOP_CHOW", vendor_mappings:[{inventory:data.offers[0]._id, vendor:"c".repeat(24), approved:true, sku:"PRIVATE", unit:"each", pack:1, cost:200, freight:100}], shipping: {
      source: "SUPPLIER_DIRECT", destinations: ["NC-27701"], cents: 500, tax_bps: 500,
      inventory: [data.offers[0]._id]
    } });
  }
  const quote = review(body, enable);
  assert.equal(quote.total_cents, 1155);
  assert.equal(JSON.stringify(quote).includes("PRIVATE"), false);
  for (const change of [{ approved:false }, { inventory:"wrong" }, { cost:-1 }, { sku:"" }, { pack:0 }]) {
    assert.throws(() => review(body, d => { enable(d); Object.assign(d.policies[0].vendor_mappings[0], change); }));
  }
  assert.notEqual(review(body,d=>{ enable(d); d.policies[0].vendor_mappings[0].cost++; }).quote_hash,quote.quote_hash);
  assert.equal(quote.tax_cents, 55);
  assert.equal(quote.suppliers[0].shipping_source, "SUPPLIER_DIRECT");
  assert.equal(quote.fulfillment.state, "NC");
  assert.equal(review({...body,items:[...body.items,...body.items]},enable).delivery_cents,500);
  assert.throws(() => review(body));
  for (const change of [{state:"CA"}, {postal_code:"27702"}, {recipient:" "}, {city:""}, {items:sample.items}]) {
    assert.throws(() => review({...body,...change}, enable));
  }
  for (const change of [{inventory:[]}, {source:"OTHER"}, {tax_bps:null}, {cents:-1}]) {
    assert.throws(() => review(body, d => { enable(d); Object.assign(d.policies[0].shipping,change); }));
  }
  const pair = {...body, items:[sample.items[0], {...sample.items[1], store:sample.items[0].store}]};
  function together(d) {
    enable(d);
    d.offers[1].store = d.offers[0].store;
    const policy = d.policies[0];
    policy.shipping.inventory.push(d.offers[1]._id);
    policy.vendor_mappings.push({...policy.vendor_mappings[0],inventory:d.offers[1]._id});
  }
  assert.equal(review(pair,together).delivery_cents,500);
  assert.throws(()=>review(pair,d=>{ together(d); d.policies[0].vendor_mappings[1].vendor="d".repeat(24); }), /one fulfillment source/);
  const warehouse = review(body, d => { enable(d); d.policies[0].shipping.source = "WAREHOUSE"; });
  assert.notEqual(warehouse.quote_hash, quote.quote_hash);
  assert.throws(() => review(body, d => { enable(d); d.policies[0].owner_type = "THIRD_PARTY"; }));
});
