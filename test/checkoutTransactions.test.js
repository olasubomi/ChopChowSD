"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const service = require("../services/checkout");
const { CheckoutGroup } = require("../model/checkoutGroup");
const { SupplierOrder, StoreCheckoutPolicy } = require("../model/supplierOrder");
const { StoreInventoryV2 } = require("../model/storeInventoryV2");
const { records, sample } = require("../scripts/checkoutSample");

test("HTTP checkout, concurrent submits, stock reservation, rollback, expiry and verified supplier receipts", async t => {
  const uri = process.env.CHECKOUT_TEST_MONGO_URI;
  assert.ok(/^mongodb:\/\/127\.0\.0\.1:\d+\/checkout_ci\?replicaSet=rs0$/.test(uri || ""), "A disposable local replica set is required");
  await mongoose.connect(uri);
  t.after(() => mongoose.disconnect());
  await Promise.all([CheckoutGroup.init(), SupplierOrder.init(), StoreInventoryV2.init(), StoreCheckoutPolicy.init()]);
  const db = mongoose.connection.db;
  const oid = x => new mongoose.Types.ObjectId(x);
  for (const row of records(oid)) await db.collection(row.collection).insertOne(row.doc);
  const customer = new mongoose.Types.ObjectId().toHexString();
  await db.collection("users").insertOne({ _id: oid(customer), isVerified: true });
  process.env.SECRET = "isolated-checkout-integration-test";
  const token = require("jsonwebtoken").sign({ id: customer }, process.env.SECRET);
  const express = require("express");
  const app = express().use(express.json()).use("/api/order", require("../routes/checkout").router).use("/api/cart", require("../routes/cart"));
  const server = await new Promise(resolve => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const post = async (path, data, key, authenticated = true) => {
    const response = await fetch("http://127.0.0.1:" + server.address().port + "/api/order/" + path, {
      method: "POST", headers: { "Content-Type": "application/json", ...(authenticated ? { Authorization: "Bearer " + token } : {}),
        ...(key ? { "Idempotency-Key": key } : {}) }, body: JSON.stringify(data)
    });
    return { status: response.status, data: await response.json() };
  };
  async function cartPost(path, data) {
    const res = await fetch("http://127.0.0.1:" + server.address().port + "/api/cart/" + path, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: JSON.stringify(data)
    });
    assert.ok(res.ok, "Cart endpoint returned " + res.status);
    return res.json();
  }
  for (const line of sample.items) await cartPost("addtocart", { item: line.item, storeId: line.store, quantity: 1, item_type: "Product" });
  const cart = await cartPost("cart", {});
  assert.equal(cart.data.data.length, 2);
  assert.deepEqual(cart.data.data.map(line => String(line.store[0]._id)).sort(), sample.items.map(line => line.store).sort());
  const body = { ...sample, method: "PICKUP", items: cart.data.data.map(line => ({ item: line.item, store: line.store[0]._id, quantity: line.quantity_of_item })) };
  const reviewed = await post("checkout/quote", body);
  assert.equal(reviewed.status, 200);
  assert.equal(reviewed.data.total_cents, 1050);
  body.quote_hash = reviewed.data.quote_hash;
  const key = "test-idempotency-key-first";
  assert.equal((await post("createOrder", body, key, false)).status, 401);
  const [first, second] = await Promise.all([post("createOrder", body, key), post("createOrder", body, key)]);
  assert.equal(first.status, 200); assert.equal(first.data.id, second.data.id);
  assert.equal(await CheckoutGroup.countDocuments(), 1); assert.equal(await SupplierOrder.countDocuments(), 0);
  assert.equal((await post("createOrder", { ...body, items: [sample.items[0]] }, key)).status, 409);
  const id = first.data.id;
  const session = { id: "cs_test_sample1", mode: "payment", object: "checkout.session", livemode: false, client_reference_id: id,
    amount_total: 1050, currency: "usd", status: "open", payment_status: "unpaid", expires_at: Date.now()/1000 + 7200,
    url: "https://checkout.stripe.com/sample" };
  const gateway = { createSession: async () => session, retrieve: async () => session };
  await Promise.all([service.pay(customer, id, gateway), service.pay(customer, id, gateway)]);
  const stock = async () => (await StoreInventoryV2.find().sort("item").lean()).map(o => o.quantity_in_stock);
  assert.deepEqual(await stock(), [99,99]); assert.equal(await SupplierOrder.countDocuments(), 0);
  await service.settle(id, session);
  assert.equal((await service.owned(customer, id)).status, "PAYMENT_PENDING");
  const paid = { ...session, payment_status: "paid", status: "complete", payment_intent: { id: "pi_sample", status: "succeeded", currency: "usd", amount_received: 1050 } };
  const original = SupplierOrder.insertMany;
  SupplierOrder.insertMany = async function (rows, options) { await original.call(this, [rows[0]], options); throw new Error("Injected test failure"); };
  try { await assert.rejects(service.settle(id, paid), /Injected test failure/); } finally { SupplierOrder.insertMany = original; }
  assert.equal(await SupplierOrder.countDocuments(), 0); assert.equal((await service.owned(customer, id)).status, "PAYMENT_PENDING");
  await Promise.all([service.settle(id, paid), service.settle(id, paid)]);
  const receipt = await service.receipt(await service.owned(customer, id));
  assert.equal(receipt.status, "PAYMENT_VERIFIED"); assert.equal(receipt.orders.length, 2);
  assert.equal(new Set(receipt.orders.map(order => order.store)).size, 2);
  assert.deepEqual(await stock(), [99,99]);
  const expiredId = (await post("createOrder", body, "test-idempotency-key-expiry")).data.id;
  const expiring = { ...session, client_reference_id: expiredId, id: "cs_test_sample2" };
  await service.pay(customer, expiredId, { createSession: async () => expiring });
  const expired = { ...expiring, status: "expired" };
  await service.settle(expiredId, expired); await service.settle(expiredId, expired);
  assert.equal((await service.owned(customer, expiredId)).status, "PAYMENT_FAILED");
  assert.deepEqual(await stock(), [99,99]); assert.equal(await SupplierOrder.countDocuments(), 2);
  await t.test("two store managers fulfill their own paid orders independently", async () => {
    const pantry = new mongoose.Types.ObjectId();
    const produce = new mongoose.Types.ObjectId();
    await db.collection("users").insertMany([{ _id: pantry, isVerified: true }, { _id: produce, isVerified: true }]);
    await StoreCheckoutPolicy.updateOne({ store: sample.items[0].store }, { $addToSet: { order_managers: pantry } });
    await StoreCheckoutPolicy.updateOne({ store: sample.items[1].store }, { $addToSet: { order_managers: produce } });
    const sign = actor => require("jsonwebtoken").sign({ id: String(actor) }, process.env.SECRET);
    async function request(actor, route, status) {
      const response = await fetch("http://127.0.0.1:" + server.address().port + "/api/order/" + route, {
        method: status ? "PATCH" : "GET",
        headers: { "Content-Type": "application/json", ...(actor ? { Authorization: "Bearer " + sign(actor) } : {}) },
        body: status ? JSON.stringify({ status }) : undefined
      });
      return { code: response.status, body: await response.json() };
    }
    const list = "supplier-orders";
    assert.equal((await request(null, list)).code, 401);
    assert.deepEqual((await request(customer, list)).body, { assigned: false, orders: [], next: null });
    const pantryList = await request(pantry, list);
    const produceList = await request(produce, list);
    assert.equal(pantryList.code, 200);
    assert.equal(produceList.code, 200);
    assert.deepEqual(pantryList.body.orders.map(o => [o.store_name, o.method, o.total_cents]), [["Test Pantry", "PICKUP", 630]]);
    assert.deepEqual(produceList.body.orders.map(o => [o.store_name, o.total_cents]), [["Test Produce", 420]]);
    const rice = pantryList.body.orders[0].id;
    const plantains = produceList.body.orders[0].id;
    assert.deepEqual(pantryList.body.orders[0].items, [{ name: "Test rice", quantity: 1 }]);
    assert.equal((await request(pantry, list + "/" + plantains, "ACCEPTED")).code, 404);
    assert.equal((await request(pantry, list + "/" + rice, "READY")).code, 409);
    for (const target of ["ACCEPTED", "READY"]) {
      const repeated = await Promise.all([request(pantry, list + "/" + rice, target), request(pantry, list + "/" + rice, target)]);
      assert.ok(repeated.every(r => r.code === 200 && r.body.status === target));
    }
    assert.equal((await request(pantry, list + "/" + rice, "ACCEPTED")).body.status, "READY");
    const audit = (await SupplierOrder.findById(rice).lean()).status_history;
    assert.deepEqual(audit.map(e => [e.status, String(e.changed_by)]), [["ACCEPTED", String(pantry)], ["READY", String(pantry)]]);
    const customerReceipt = await request(customer, "checkout/" + id);
    assert.equal(customerReceipt.code, 200);
    assert.deepEqual(Object.fromEntries(customerReceipt.body.orders.map(o => [o.id, o.status])), {
      [rice]: "READY", [plantains]: "AWAITING_ACCEPTANCE"
    });
    assert.equal((await request(produce, list)).body.orders[0].status, "AWAITING_ACCEPTANCE");
    await service.settle(id, { ...paid, payment_intent: { ...paid.payment_intent, latest_charge: { refunded: true } } });
    assert.equal((await SupplierOrder.findById(rice)).status, "REFUNDED");
    assert.deepEqual((await request(pantry, list)).body.orders, []);
    assert.equal((await request(pantry, list + "/" + rice, "READY")).code, 409);
  });
  const historical = await db.collection("orders").insertOne({ total: 12, subtotal: 12, status: "PENDING" });
  assert.equal((await require("../model/order").Order.findById(historical.insertedId)).total, 12);
});
