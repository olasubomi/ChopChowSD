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
  const app = express().use(express.json()).use("/api/order", require("../routes/checkout").router)
    .use("/api/items/catalog", require("../routes/groceryCatalog"))
    .use("/api/cart", require("../routes/cart")).use("/api/stores", require("../routes/store"));
  const server = await new Promise(resolve => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const post = async (path, data, key, requestToken = token) => {
    const response = await fetch("http://127.0.0.1:" + server.address().port + "/api/order/" + path, {
      method: "POST", headers: { "Content-Type": "application/json", ...(requestToken ? { Authorization: "Bearer " + requestToken } : {}),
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
  await t.test("grocery search exposes only current public names and customer prices", async () => {
    const hidden = new mongoose.Types.ObjectId();
    await db.collection("items").insertOne({ _id:hidden, item_type:"Product", item_name:"Hidden",
      item_status:[{status:"Public"},{status:"Private"}] });
    const url = "http://127.0.0.1:" + server.address().port + "/api/items/catalog/grocery";
    const result = await fetch(url);
    assert.equal(result.status, 200);
    const data = await result.json();
    assert.equal(data.items.some(item => item.id === String(hidden)), false);
    const rice = data.items.find(item => item.id === sample.items[0].item);
    assert.deepEqual(rice, { id:sample.items[0].item, name:"Test rice", type:"Product", catalogPrice:6,
      stores:[{ name:"Test Pantry", cents:600 }] });
    assert.equal((await fetch(url+"?after=invalid")).status,400);
  });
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
  const resumeOnly = { ...body, resume_only: true };
  const resumed = await post("createOrder", resumeOnly, key);
  assert.equal(resumed.status, 200);
  assert.equal(resumed.data.id, id);
  assert.equal((await post("createOrder", resumeOnly)).status, 400);
  assert.equal((await post("createOrder", { ...resumeOnly, items: [sample.items[0]] }, key)).status, 409);
  assert.equal((await post("createOrder", resumeOnly, "test-idempotency-key-unknown")).status, 404);
  assert.equal((await post("createOrder", { ...resumeOnly, region: "NO_CONFIGURED_POLICY" }, "test-idempotency-key-unknown")).status, 404);
  const otherCustomer = oid();
  await db.collection("users").insertOne({ _id: otherCustomer, isVerified: true });
  const otherToken = require("jsonwebtoken").sign({ id: String(otherCustomer) }, process.env.SECRET);
  assert.equal((await post("createOrder", resumeOnly, key, otherToken)).status, 404);
  assert.equal(await CheckoutGroup.countDocuments(), 1);
  const session = { id: "cs_test_sample1", mode: "payment", object: "checkout.session", livemode: false, client_reference_id: id,
    amount_total: 1050, currency: "usd", status: "open", payment_status: "unpaid", expires_at: Date.now()/1000 + 7200,
    url: "https://checkout.stripe.com/sample" };
  const gateway = { createSession: async () => session, retrieve: async () => session };
  const stock = async () => (await StoreInventoryV2.find().sort("item").lean()).map(o => o.quantity_in_stock);
  const invalidSessionChanges = [
    { livemode: true }, { id: "cs_live_sample1" }, { amount_total: 1049 }, { currency: "cad" },
    { url: "https://checkout.stripe.com.example.test/sample" }, { url: "https://name@checkout.stripe.com/sample" },
    { url: "http://checkout.stripe.com/sample" }
  ];
  for (const changes of invalidSessionChanges) {
    await assert.rejects(service.pay(customer, id, { createSession: async () => ({ ...session, ...changes }) }), { status: 502 });
  }
  assert.equal((await service.owned(customer, id)).status, "DRAFT");
  assert.deepEqual(await stock(), [100,100]);

  const sandboxLink = { url: session.url, sandbox: true, amount_total: 1050, currency: "usd" };
  assert.deepEqual(await Promise.all([service.pay(customer, id, gateway), service.pay(customer, id, gateway)]), [sandboxLink, sandboxLink]);
  const resume = remote => service.pay(customer, id, { retrieve: async () => remote });
  for (const changes of [...invalidSessionChanges, { id: "cs_test_wrong1" }]) {
    await assert.rejects(resume({ ...session, ...changes }), { status: 502 });
  }
  assert.deepEqual(await resume(session), sandboxLink);
  assert.deepEqual(await stock(), [99,99]); assert.equal(await SupplierOrder.countDocuments(), 0);
  await t.test("only a staging checkout owner can read provider status without settling payment", async () => {
    const stripe = require("../services/stagingStripe");
    const originalRetrieve = stripe.retrieve;
    const originalStagingMode = process.env.STAGING_MODE;
    let reads = 0;
    let remote = { ...session, status: "complete", payment_status: "paid",
      payment_intent: { id: "pi_fixture", status: "succeeded", currency: "usd", amount_received: 1050 } };
    stripe.retrieve = async reference => {
      assert.equal(reference, session.id);
      reads++;
      return remote;
    };
    async function providerRequest(requestToken) {
      const result = await fetch("http://127.0.0.1:" + server.address().port + "/api/order/checkout/" + id + "/provider-status", {
        headers: requestToken ? { Authorization: "Bearer " + requestToken } : {}
      });
      assert.equal(result.headers.get("Cache-Control"), "no-store");
      return { status: result.status, data: await result.json() };
    }
    try {
      process.env.STAGING_MODE = "false";
      assert.equal((await providerRequest(token)).status, 404);
      process.env.STAGING_MODE = "true";
      assert.equal((await providerRequest()).status, 401);
      assert.equal((await providerRequest(otherToken)).status, 404);
      assert.equal(reads, 0);
      assert.deepEqual(await providerRequest(token), { status: 200, data: {
        session_status: "complete", payment_status: "paid", intent_status: "succeeded", has_payment_error: false
      } });
      assert.equal((await service.owned(customer, id)).status, "PAYMENT_PENDING");
      assert.equal(await SupplierOrder.countDocuments(), 0);
      assert.deepEqual(await stock(), [99,99]);

      remote = { ...session, payment_intent: { status: "requires_action", last_payment_error: { code: "fixture_error" } } };
      assert.deepEqual((await providerRequest(token)).data, {
        session_status: "open", payment_status: "unpaid", intent_status: "requires_action", has_payment_error: true
      });
      remote = { ...session, status: "invalid", payment_status: "invalid", payment_intent: { status: "invalid" } };
      assert.deepEqual((await providerRequest(token)).data, {
        session_status: null, payment_status: null, intent_status: null, has_payment_error: false
      });
      remote = { ...session, livemode: true };
      assert.equal((await providerRequest(token)).status, 502);
    } finally {
      stripe.retrieve = originalRetrieve;
      if (originalStagingMode === undefined) delete process.env.STAGING_MODE;
      else process.env.STAGING_MODE = originalStagingMode;
    }
  });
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
  assert.deepEqual(await resume(session), {});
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
    const unverified = new mongoose.Types.ObjectId();
    await db.collection("users").insertMany([
      { _id: pantry, isVerified: true }, { _id: produce, isVerified: true }, { _id: unverified, isVerified: false }
    ]);
    await StoreCheckoutPolicy.updateOne({ store: sample.items[0].store }, {
      $addToSet: { order_managers: { $each: [pantry, unverified] } }
    });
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
    assert.equal((await request(pantry, list + "/" + rice, "FULFILLED")).code, 409);
    for (const target of ["ACCEPTED", "READY"]) {
      const repeated = await Promise.all([request(pantry, list + "/" + rice, target), request(pantry, list + "/" + rice, target)]);
      assert.ok(repeated.every(r => r.code === 200 && r.body.status === target));
    }
    await assert.rejects(require("../services/pickupCancellation").requestCancellation(customer, rice), {status:409});
    assert.equal((await request(pantry, list + "/" + rice, "ACCEPTED")).body.status, "READY");
    assert.equal((await request(unverified, list + "/" + rice, "FULFILLED")).code, 403);
    assert.equal((await request(produce, list + "/" + rice, "FULFILLED")).code, 404);
    // Exercise the persisted fulfillment mode with disposable delivery and legacy shapes.
    const checkoutFilter = { _id: oid(id) };
    await CheckoutGroup.collection.updateOne(checkoutFilter, { $set: { "fulfillment.method": "DELIVERY" } });
    assert.equal((await request(pantry, list + "/" + rice, "FULFILLED")).code, 409);
    await CheckoutGroup.collection.updateOne(checkoutFilter, { $unset: { "fulfillment.method": 1 } });
    assert.equal((await request(pantry, list + "/" + rice, "FULFILLED")).code, 409);
    await CheckoutGroup.collection.updateOne(checkoutFilter, { $set: { "fulfillment.method": "PICKUP" } });
    const completed = await Promise.all([
      request(pantry, list + "/" + rice, "FULFILLED"), request(pantry, list + "/" + rice, "FULFILLED")
    ]);
    for (const result of completed) {
      assert.deepEqual(result, { code: 200, body: { id: rice, status: "FULFILLED" } });
    }
    assert.equal((await request(pantry, list + "/" + rice, "READY")).body.status, "FULFILLED");
    assert.equal((await request(pantry, list + "/" + rice, "ACCEPTED")).body.status, "FULFILLED");
    const audit = (await SupplierOrder.findById(rice).lean()).status_history;
    assert.deepEqual(audit.map(e => [e.status, String(e.changed_by)]),
      ["ACCEPTED", "READY", "FULFILLED"].map(status => [status, String(pantry)]));
    assert.ok(audit.every(event => event.changed_at instanceof Date));
    const customerReceipt = await request(customer, "checkout/" + id);
    assert.equal(customerReceipt.code, 200);
    assert.equal(customerReceipt.body.status, "PAYMENT_VERIFIED");
    assert.deepEqual(Object.fromEntries(customerReceipt.body.orders.map(o => [o.id, o.status])), {
      [rice]: "FULFILLED", [plantains]: "AWAITING_ACCEPTANCE"
    });
    assert.equal((await request(produce, list)).body.orders[0].status, "AWAITING_ACCEPTANCE");
    for (const target of ["ACCEPTED", "READY"]) {
      assert.equal((await request(produce, list + "/" + plantains, target)).body.status, target);
    }
    await service.settle(id, { ...paid, payment_intent: { ...paid.payment_intent, latest_charge: { refunded: true } } });
    assert.equal((await SupplierOrder.findById(rice)).status, "FULFILLED");
    assert.equal((await SupplierOrder.findById(plantains)).status, "REFUNDED");
    assert.equal((await request(customer, "checkout/" + id)).body.status, "REFUNDED");
    assert.deepEqual((await request(pantry, list)).body.orders, []);
    assert.equal((await request(pantry, list + "/" + rice, "FULFILLED")).code, 409);
  });
  await t.test("managers publish independent store offers and stale edits cannot overwrite reserved stock", async t => {
    const firstManager = new mongoose.Types.ObjectId();
    const secondManager = new mongoose.Types.ObjectId();
    const unverified = new mongoose.Types.ObjectId();
    const product = new mongoose.Types.ObjectId();
    const privateProduct = new mongoose.Types.ObjectId();
    const [firstStore, secondStore] = sample.items.map(line => line.store);
    await db.collection("users").insertMany([
      { _id: firstManager, isVerified: true },
      { _id: secondManager, isVerified: true },
      { _id: unverified, isVerified: false }
    ]);
    await StoreCheckoutPolicy.updateOne({ store: firstStore }, { $addToSet: { order_managers: { $each: [firstManager, unverified] } } });
    await StoreCheckoutPolicy.updateOne({ store: secondStore }, { $addToSet: { order_managers: secondManager } });
    await db.collection("items").insertMany([
      { _id: product, item_name: "Salt", itemImage0: "salt.jpg", item_type: "Product", item_available: false, item_status: [{ status: "Public" }] },
      { _id: privateProduct, item_name: "Private item", item_type: "Product", item_status: [{ status: "Private" }] }
    ]);
    const offerData = {
      item: String(product), price_cents: 500, tax_bps: 500, currency: "USD",
      stock_policy: "TRACKED", quantity_in_stock: 3, availability: "AVAILABLE"
    };
    const path = store => store + "/inventory-v2";
    const request = async (actor, route, method = "GET", data) => {
      const auth = actor ? { Authorization: "Bearer " + require("jsonwebtoken").sign({ id: String(actor) }, process.env.SECRET) } : {};
      const response = await fetch("http://127.0.0.1:" + server.address().port + "/api/stores/" + route, {
        method, headers: { ...auth, "Content-Type": "application/json" },
        body: data === undefined ? undefined : JSON.stringify(data)
      });
      return { status: response.status, body: await response.json() };
    };
    assert.equal((await request(null, "inventory-v2/managed-stores")).status, 401);
    assert.equal((await request(unverified, path(firstStore))).status, 403);
    assert.deepEqual((await request(customer, "inventory-v2/managed-stores")).body.stores, []);
    assert.deepEqual((await request(firstManager, "inventory-v2/managed-stores")).body.stores,
      [{ id: firstStore, name: "Test Pantry" }]);
    assert.equal((await request(firstManager, path(secondStore), "POST", offerData)).status, 403);
    assert.equal((await request(firstManager, path(firstStore), "POST", { ...offerData, store: secondStore })).status, 400);
    assert.equal((await request(firstManager, path(firstStore), "POST", { ...offerData, tax_bps: 10001 })).status, 400);
    assert.equal((await request(firstManager, path(firstStore), "POST", { ...offerData, item: String(privateProduct) })).status, 409);

    const one = await request(firstManager, path(firstStore), "POST", offerData);
    const two = await request(secondManager, path(secondStore), "POST", { ...offerData, price_cents: 700 });
    assert.equal(one.status, 201);
    assert.equal(two.status, 201);
    const a = one.body.offer;
    const b = two.body.offer;
    assert.equal(a.item_name, "Salt");
    assert.equal(a.item_type, "Product");
    const listed = (await request(firstManager, path(firstStore))).body.offers;
    assert.equal(listed.find(row => row.id === a.id).item_type, "Product");
    assert.equal(a.item, b.item);
    assert.notEqual(a.store, b.store);
    assert.equal((await request(firstManager, path(firstStore), "POST", offerData)).status, 409);
    await t.test("non-fixture cart and supplier cancellation restore only the confirmed refund allocation", async () => {
      const {requestCancellation, reconcileRefund} = require("../services/pickupCancellation");
      const {updateStatus} = require("../services/supplierFulfillment");
      for (const storeId of [firstStore, secondStore]) {
        await cartPost("addtocart", {item: a.item, storeId, quantity: 1, item_type: "Product"});
      }
      const lines = (await cartPost("cart", {})).data.data.filter(line => line.item === a.item);
      assert.equal(lines.length, 2);
      const pickup = {region: sample.region, method: "PICKUP", items: lines.map(line => ({
        item: line.item, store: line.store[0]._id, quantity: line.quantity_of_item
      }))};
      const review = await post("checkout/quote", pickup);
      assert.equal(review.status, 200);
      assert.equal(review.data.total_cents, 1260);
      const created = await post("createOrder", {...pickup, quote_hash:review.data.quote_hash}, "non-fixture-cancel-checkout");
      assert.equal(created.status, 200);
      const checkout = created.data.id;
      const open = {...session, id:"cs_test_other", client_reference_id:checkout, amount_total:1260};
      await service.pay(customer, checkout, {createSession:async () => open});
      await service.settle(checkout, {...open,status:"complete",payment_status:"paid",
        payment_intent:{id:"pi_other",status:"succeeded",currency:"usd",amount_received:1260}});
      const read = async () => service.receipt(await service.owned(customer, checkout));
      const orders = (await read()).orders;
      const left = orders.find(o => o.store === firstStore).id;
      const right = orders.find(o => o.store === secondStore).id;
      const units = () => Promise.all([a,b].map(async offer => (await StoreInventoryV2.findById(offer.id)).quantity_in_stock));
      assert.deepEqual(await units(), [2,2]);
      await assert.rejects(requestCancellation(String(secondManager),left), {status:404});
      await assert.rejects(requestCancellation(String(unverified),left), {status:403});
      await StoreCheckoutPolicy.updateOne({store:firstStore}, {$set:{supplier_access:[
        {user:firstManager,inventory:true,fulfillment:false}
      ]}});
      await assert.rejects(requestCancellation(String(firstManager),left), {status:404});
      await StoreCheckoutPolicy.updateOne({store:firstStore}, {$unset:{supplier_access:1}});
      await assert.rejects(requestCancellation(String(firstManager), left, [1]), {status:400});
      assert.equal(await requestCancellation(String(firstManager),left),"REFUND_PENDING");
      assert.equal(await requestCancellation(String(firstManager),left),"REFUND_PENDING");
      const held = await StoreInventoryV2.findById(a.id);
      assert.equal(held.pending_stockouts,1);
      assert.equal(held.availability,"UNAVAILABLE");
      const relist = (revision,extra) => request(firstManager,path(firstStore)+"/"+a.id,"PATCH",
        {revision,availability:"AVAILABLE",...extra});
      assert.equal((await relist(held.revision,{confirm_stock:true, quantity_in_stock:3})).status,409);
      await assert.rejects(updateStatus(firstManager,left,"ACCEPTED"), {status:409});
      const refund = {object:"refund", id:"re_first", livemode:false, payment_intent:"pi_other",
        amount:525, currency:"usd", status:"succeeded", metadata:{supplier_order:left}};
      const apply = (changes = {}) => reconcileRefund(left,refund.id,async () => ({...refund,...changes}));
      await assert.rejects(apply(), /Administrator approval/);
      const stripe = require("../services/stagingStripe");
      const administrator = new mongoose.Types.ObjectId();
      await db.collection("users").insertOne({_id:administrator, isVerified:true, super_app_admin:true});
      const adminToken = require("jsonwebtoken").sign({id:String(administrator)}, process.env.SECRET);
      const approval = "pickup-refunds/" + left + "/approve";
      const cancel = "supplier-orders/" + left + "/cancel";
      const original = {...stripe};
      try {
        stripe.refundsEnabled = () => false;
        assert.equal((await post(cancel, {})).status,404);
        stripe.refundsEnabled = () => true;
        stripe.configured = () => true;
        assert.equal((await post(cancel, {}, null, null)).status,401);
        assert.equal((await post(cancel, {})).data.status,"REFUND_PENDING");
        assert.equal((await post(approval, {})).status,403);
        const queue = async auth => fetch("http://127.0.0.1:" + server.address().port + "/api/order/pickup-refunds",
          {headers:{Authorization:"Bearer " + auth}});
        assert.equal((await queue(token)).status,403);
        const ledger = (auth, suffix="") => fetch("http://127.0.0.1:"+server.address().port+"/api/order/payment-review"+suffix,
          {headers: auth ? {Authorization:"Bearer "+auth} : {}});
        assert.equal((await ledger()).status,401);
        assert.equal((await ledger(token)).status,403);
        assert.equal((await ledger(adminToken,"?before=bad")).status,400);
        const report = await (await ledger(adminToken)).json();
        const check = report.payments.find(row => row.id === checkout);
        assert.deepEqual(check.issues,[]);
        assert.equal(check.captured_cents,1260);
        assert.equal(check.suppliers.find(o=>o.id===left).status,"REFUND_PENDING");
        assert.ok(!JSON.stringify(report).includes("pi_other"));
        assert.equal((await (await ledger(adminToken,"?before="+checkout)).json()).payments.some(row=>row.id===checkout),false);
        const pending = await (await queue(adminToken)).json();
        assert.deepEqual(pending.orders.map(o => [o.id,o.reason,o.total_cents]),[[left,"SUPPLIER_UNAVAILABLE",525]]);
        assert.equal(pending.orders[0].customer,undefined);
        await assert.rejects(require("../services/pickupCancellation").confirmRefund(left,refund.id,stripe),{status:409});
        let submissions = 0;
        stripe.createRefund = async (id,intent,amount) => {
          assert.deepEqual([id,intent,amount],[left,"pi_other",525]);
          submissions++;
          return {...refund, status:"pending"};
        };
        stripe.retrieveRefund = async () => ({...refund,status:"pending"});
        assert.equal((await post(approval,{amount:1260},null,adminToken)).data.status,"REFUND_PENDING");
        assert.equal((await post(approval,{},null,adminToken)).data.status,"REFUND_PENDING");
        assert.equal(submissions,1);
        assert.equal(String((await SupplierOrder.findById(left)).refund_approved_by),String(administrator));
        assert.deepEqual(await units(),[2,2]);
        stripe.retrieveRefund = async () => ({...refund,status:"failed"});
        assert.equal((await post(approval,{},null,adminToken)).status,409);
        assert.equal(submissions,1);
        assert.deepEqual(await units(),[2,2]);
        for (const changes of [{amount:1260},{payment_intent:"pi_wrong"},{currency:"cad"},{livemode:true},
          {metadata:{supplier_order:right}},{status:"failed"},{status:"pending"}]) {
          await assert.rejects(apply(changes), {status:409});
        }
        assert.deepEqual(await units(), [2,2]);
        assert.equal((await read()).orders.find(o => o.id === left).status,"REFUND_PENDING");
        // A failed inventory write must roll the refund record and order back too.
        const write = StoreInventoryV2.updateOne;
        try {
          StoreInventoryV2.updateOne = async () => ({matchedCount:0});
          await assert.rejects(apply(), {status:409});
        } finally { StoreInventoryV2.updateOne = write; }
        assert.equal((await read()).orders.find(o => o.id === left).status,"REFUND_PENDING");
        assert.deepEqual(await units(), [2,2]);
        // A lost provider response must never trigger a new refund submission.
        await SupplierOrder.updateOne({_id:left},{$unset:{refund_reference:1}});
        stripe.findRefund = async (intent,id) => {
          assert.deepEqual([intent,id],["pi_other",left]);
          return refund.id;
        };
        stripe.retrieveRefund = async () => refund;
        assert.equal((await post(approval,{},null,adminToken)).data.status,"REFUNDED");
        assert.equal(submissions,1);
        const event = {type:"refund.updated",livemode:false,data:{object:refund}};
        await Promise.all([service.processEvent(event),service.processEvent(event)]);
        assert.equal((await post(approval,{},null,adminToken)).status,409);
        assert.equal(submissions,1);
      } finally { Object.assign(stripe, original); }
      await Promise.all([apply(),apply()]);
      await apply();
      assert.deepEqual(await units(), [3,2]);
      const report = async () => (await require("../services/paymentReview").paymentReview()).payments.find(row => row.id === checkout);
      assert.equal((await report()).remaining_cents,735);
      const partial = await read();
      assert.equal(partial.status,"PAYMENT_VERIFIED");
      assert.equal(partial.orders.find(o => o.id === left).status,"REFUNDED");
      assert.equal(partial.orders.find(o => o.id === right).status,"AWAITING_ACCEPTANCE");
      assert.equal((await service.owned(customer,checkout)).supplier_refunded_cents,525);
      assert.equal((await SupplierOrder.findById(left)).refund_cents,525);
      await assert.rejects(requestCancellation(String(otherCustomer),right), {status:404});
      const gateway = require("../services/stagingStripe");
      const enabled = gateway.refundsEnabled;
      try {
        gateway.refundsEnabled = () => true;
        assert.equal((await post("supplier-orders/" + right + "/cancel", {})).data.status, "REFUND_PENDING");
        assert.equal((await SupplierOrder.findById(right)).cancellation_reason, "CUSTOMER");
      } finally { gateway.refundsEnabled = enabled; }
      assert.equal(await requestCancellation(customer,right),"REFUND_PENDING");
      const other = {...refund,id:"re_second",amount:735,metadata:{supplier_order:right}};
      const pendingOther = async () => ({...other, status:"pending"});
      await require("../services/pickupCancellation").approveRefund(String(administrator),right,{
        createRefund:pendingOther, retrieveRefund:pendingOther
      });
      // The full Stripe charge event can arrive before allocation-level reconciliation.
      await service.settle(checkout, {...open,status:"complete",payment_status:"paid",
        payment_intent:{id:"pi_other",status:"succeeded",currency:"usd",amount_received:1260,
          latest_charge:{refunded:true}}});
      assert.deepEqual(await units(), [3,2]);
      await reconcileRefund(right,other.id,async () => other);
      await reconcileRefund(right,other.id,async () => other);
      const saved = await SupplierOrder.findById(right).select("+refund_reference").lean();
      assert.equal(saved.refund_cents,735);
      const confirmations = saved.status_history.filter(e => e.status === "REFUNDED");
      assert.equal(confirmations.length,1);
      assert.equal(confirmations[0].source,"STRIPE");
      assert.equal(confirmations[0].changed_by,undefined);
      const validate = patch => SupplierOrder.hydrate({...saved,...patch}).validate();
      await validate({});
      delete confirmations[0].source;
      await validate({}); // existing automatic confirmation, no migration
      for (const patch of [{refund_reference:null},{refund_cents:1},{refund_approved_by:null},
        {refund_approved_at:null},{cancellation_reason:null},{status:"REFUND_PENDING"}]) {
        await assert.rejects(validate(patch), /changed_by/);
      }
      confirmations[0].status = "ACCEPTED";
      await assert.rejects(validate({}), /changed_by/);
      assert.equal((await read()).status,"REFUNDED");
      assert.equal((await report()).remaining_cents,0);
      const paused = await StoreInventoryV2.findById(a.id);
      assert.equal(paused.availability,"UNAVAILABLE");
      assert.equal(paused.pending_stockouts,0);
      assert.equal((await StoreInventoryV2.findById(b.id)).availability,"AVAILABLE");
      assert.equal((await relist(paused.revision,{})).status,409);
      assert.equal((await relist(paused.revision,{confirm_stock:true})).status,409);
      assert.equal((await relist(paused.revision,{confirm_stock:true,quantity_in_stock:3})).status,200);
      const historical = await require("../services/supplierFulfillment").listOrders(String(firstManager));
      assert.equal(historical.orders.find(row => row.id === left).status, "REFUNDED");
      assert.equal((await read()).orders.find(row => row.id === right).refund_cents, 735);
      assert.equal((await service.owned(customer,checkout)).supplier_refunded_cents,1260);
      assert.deepEqual(await units(), [3,3]);
      for (const storeId of [firstStore, secondStore]) {
        await cartPost("deletefromcart", {item: a.item, storeId});
      }
    });
    // Refresh the revision after the disposable reservation and release.
    a.revision = (await StoreInventoryV2.findById(a.id)).revision;
    // A public catalog item can be stocked independently of its contributor.
    const line = (storeId, quantity) => ({ item: a.item, storeId, quantity,
      item_Name: "Stale label", item_image: "stale.jpg", item_type: "Meal", item_price: 0.01 });
    const savedSalt = async () => (await cartPost("cart", {})).data.data
      .filter(row => row.item === a.item)
      .map(row => [row.store[0]._id, row.item_Name, row.item_type, row.item_price, row.quantity_of_item])
      .sort((x, y) => x[0].localeCompare(y[0]));
    const rejectedCart = async (route, payload, expected) => {
      const res = await fetch("http://127.0.0.1:" + server.address().port + "/api/cart/" + route, {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
        body: JSON.stringify(payload)
      });
      assert.equal(res.status, expected);
    };
    await cartPost("addtocart", line(firstStore, 1));
    await cartPost("addMultipleItemsToCart", { items: [line(firstStore, 1), line(secondStore, 1)] });
    const expectedSalt = [[firstStore, "Salt", "Product", "5", 2], [secondStore, "Salt", "Product", "7", 1]];
    assert.deepEqual(await savedSalt(), expectedSalt);
    const saved = (await cartPost("cart", {})).data.data.find(row => row.item === a.item);
    assert.deepEqual(Object.keys(saved.store[0]).sort(), ["_id", "store_name"]);
    assert.equal(saved.item_image, "salt.jpg");
    await rejectedCart("addtocart", line(firstStore, 2), 409);
    await rejectedCart("addtocart", line(firstStore, 0), 400);
    await rejectedCart("addtocart", line(String(new mongoose.Types.ObjectId()), 1), 409);
    assert.deepEqual(await savedSalt(), expectedSalt);
    await rejectedCart("addMultipleItemsToCart", { items: [line(secondStore, 1), line(firstStore, 1), line(firstStore, 1)] }, 409);
    assert.deepEqual(await savedSalt(), expectedSalt);
    const offerPath = path(firstStore) + "/" + a.id;
    assert.equal((await request(secondManager, offerPath, "DELETE", { revision: a.revision })).status, 403);
    assert.equal((await request(firstManager, path(firstStore) + "/" + b.id, "PATCH", { revision: b.revision, price_cents: 600 })).status, 404);
    assert.equal((await request(firstManager, offerPath, "PATCH", { revision: a.revision, stock_policy: "MADE_TO_ORDER", quantity_in_stock: null })).status, 409);

    await StoreInventoryV2.updateOne({ _id: a.id }, { $set: { unit_discount_cents: 100 }, $unset: { revision: 1 } });
    const discounted = await request(firstManager, offerPath, "PATCH", { revision: 0, price_cents: 99 });
    assert.equal(discounted.status, 409);
    assert.match(discounted.body.message, /discount/i);
    const competing = await Promise.all([600, 650].map(price_cents =>
      request(firstManager, offerPath, "PATCH", { revision: 0, price_cents })));
    assert.deepEqual(competing.map(result => result.status).sort(), [200, 409]);
    const latest = competing.find(result => result.status === 200).body.offer;
    const basket = { region: sample.region, method: "PICKUP", items: [
      { item: a.item, store: a.store, quantity: 1 }, { item: b.item, store: b.store, quantity: 1 }
    ] };
    const quote = await post("checkout/quote", basket);
    assert.equal(quote.status, 200);
    assert.deepEqual(quote.data.suppliers.map(supplier => supplier.line_items[0].unit_price_cents), [latest.price_cents, 700]);
    await cartPost("addtocart", line(firstStore, 1));
    expectedSalt[0][3] = String(latest.price_cents / 100);
    expectedSalt[0][4] = 3;
    assert.deepEqual(await savedSalt(), expectedSalt);
    const order = await post("createOrder", { ...basket, quote_hash: quote.data.quote_hash }, "inventory-checkout-reservation");
    assert.equal(order.status, 200);
    const payment = { ...session, id: "cs_test_inventory", amount_total: quote.data.total_cents, client_reference_id: order.data.id };
    await service.pay(customer, order.data.id, { createSession: async () => payment });
    assert.equal((await request(firstManager, offerPath, "PATCH", { revision: latest.revision, quantity_in_stock: 4 })).status, 409);
    const offers = (await request(firstManager, path(firstStore))).body.offers;
    const reserved = offers.find(offer => offer.id === a.id);
    assert.equal(reserved.quantity_in_stock, 2);
    const unlisted = await request(firstManager, offerPath, "DELETE", { revision: reserved.revision });
    assert.equal(unlisted.status, 200);
    assert.equal(unlisted.body.offer.availability, "UNAVAILABLE");
    assert.equal(unlisted.body.offer.quantity_in_stock, 2);
    await service.settle(order.data.id, { ...payment, status: "expired" });
    const restored = (await request(firstManager, path(firstStore))).body.offers.find(offer => offer.id === a.id);
    assert.equal(restored.quantity_in_stock, 3);
    assert.equal(restored.availability, "UNAVAILABLE");
    assert.equal((await post("checkout/quote", basket)).status, 409);
    await cartPost("deletefromcart", { item: a.item, storeId: firstStore });
    await rejectedCart("addtocart", line(firstStore, 1), 409);
    assert.deepEqual(await savedSalt(), [expectedSalt[1]]);
    const secondQuote = await post("checkout/quote", { ...basket, items: [basket.items[1]] });
    assert.equal(secondQuote.status, 200);
    assert.equal(secondQuote.data.suppliers[0].store, secondStore);
    assert.equal(secondQuote.data.suppliers[0].line_items[0].unit_price_cents, 700);
    assert.equal(await db.collection("inventories").countDocuments({ item: product }), 0);
    assert.equal((await db.collection("items").findOne({ _id: product })).item_available, false);
  });
  const historical = await db.collection("orders").insertOne({ total: 12, subtotal: 12, status: "PENDING" });
  assert.equal((await require("../model/order").Order.findById(historical.insertedId)).total, 12);
  await t.test("checkout discovers configured regions and preserves exact supplier eligibility", async () => {
    const [selected, other] = sample.items;
    const items = [selected.item];
    const region = "RALEIGH_NC";
    const original = await StoreInventoryV2.findOne({ item: selected.item, store: selected.store }).lean();
    await StoreInventoryV2.create({ ...original, _id: oid(), store: other.store, price_cents: 900 });
    await StoreCheckoutPolicy.updateOne({ store: selected.store }, {
      region, pickup_enabled: true, delivery_postcodes: ["27601"]
    }, { runValidators: true });

    const available = await post("checkout/options", { items }, undefined, false);
    assert.equal(available.status, 200);
    assert.deepEqual(available.data.map(offer => [offer.store, offer.region]).sort(),
      [[selected.store, region], [other.store, sample.region]].sort());
    assert.equal(available.data[0].pickup_enabled, true);
    assert.equal(available.data[0].delivery_enabled, true);
    assert.ok(available.data.every(offer => !Object.hasOwn(offer, "delivery_postcodes")));
    assert.deepEqual((await post("checkout/options", { items, region })).data.map(row => row.store), [selected.store]);
    assert.deepEqual((await post("checkout/options", { items, region: sample.region })).data.map(row => row.store), [other.store]);
    assert.deepEqual((await post("checkout/options", { items, region: "NO_CONFIGURED_POLICY" })).data, []);
    for (const invalidRegion of [null, "Raleigh, NC", "A".repeat(65)]) {
      assert.equal((await post("checkout/options", { items, region: invalidRegion })).status, 400);
    }

    const basket = { region, method: "PICKUP", items: [selected] };
    assert.equal((await post("checkout/quote", { ...basket, region: sample.region })).status, 409);
    assert.equal((await post("checkout/quote", { ...basket, items: [selected, { ...selected, store: other.store }] })).status, 409);
    assert.equal((await post("checkout/quote", { ...basket, method: "DELIVERY", address: "100 Fixture Avenue", postal_code: sample.postal_code })).status, 409);
    assert.equal((await post("checkout/quote", { ...basket, method: "DELIVERY", address: "100 Fixture Avenue", postal_code: "27601" })).status, 200);
    await StoreCheckoutPolicy.updateOne({ store: selected.store }, { pickup_enabled: false });
    assert.equal((await post("checkout/quote", basket)).status, 409);
    await StoreCheckoutPolicy.updateOne({ store: selected.store }, { pickup_enabled: true });

    const quote = await post("checkout/quote", basket);
    assert.equal(quote.status, 200);
    assert.deepEqual(quote.data.suppliers.map(supplier => [supplier.store, supplier.fulfillment_region, supplier.total_cents]),
      [[selected.store, region, 630]]);
    const saved = await post("createOrder", { ...basket, quote_hash: quote.data.quote_hash }, "dynamic-region-checkout-key");
    assert.equal(saved.status, 200);
    const payment = { ...session, id: "cs_test_region", amount_total: quote.data.total_cents, client_reference_id: saved.data.id };
    await service.pay(customer, saved.data.id, { createSession: async () => payment });
    await service.settle(saved.data.id, { ...paid, id: payment.id, amount_total: payment.amount_total,
      client_reference_id: payment.client_reference_id,
      payment_intent: { id: "pi_test_region", status: "succeeded", currency: "usd", amount_received: payment.amount_total } });
    const paidOrder = await SupplierOrder.findOne({ checkout: saved.data.id }).lean();
    assert.equal(String(paidOrder.store), selected.store);
    assert.equal(paidOrder.quote.fulfillment_region, region);
  });
  await t.test("first-party shipping from payment to assigned manager and customer tracking", async () => {
    const item = sample.items[1];
    const manager = oid();
    await db.collection("users").insertOne({_id:manager, isVerified:true});
    const inventory = await StoreInventoryV2.findOne({store:item.store,item:item.item}).lean();
    await StoreCheckoutPolicy.updateOne({store:item.store}, {$set:{
      owner_type:"CHOP_CHOW", order_managers:[manager], vendor_mappings:[{inventory:inventory._id,vendor:new mongoose.Types.ObjectId(),approved:true,sku:"SECRET-SKU",pack:1,unit:"each",cost:100,freight:200}], shipping:{
        source:"SUPPLIER_DIRECT", destinations:["NC-27701"], inventory:[inventory._id], cents:350, tax_bps:0
      }
    }}, {runValidators:true});
    const options = await post("checkout/options",{items:[item.item]});
    assert.ok(options.data.some(o => o.store === item.store && o.shipping_enabled));
    const basket = {items:[item],method:"SHIPPING",region:sample.region,recipient:"Demo Buyer",
      address:"12 Example St",city:"Durham",state:"NC",postal_code:"27701"};
    const quote = await post("checkout/quote",basket);
    assert.equal(quote.data.total_cents,770);
    const created = await post("createOrder",{...basket,quote_hash:quote.data.quote_hash},"first-party-shipping-test");
    assert.equal(created.status,200);
    const checkoutId = created.data.id;
    assert.equal((await CheckoutGroup.findById(checkoutId).select("+vendor_assignment").lean()).vendor_assignment[0].sku,"SECRET-SKU");
    assert.equal(JSON.stringify(created.data).includes("SECRET-SKU"),false);
    const payment = {...session,id:"cs_test_shipping",amount_total:770,client_reference_id:checkoutId};
    await service.pay(customer,checkoutId,{createSession:async () => payment});
    await service.settle(checkoutId,{...payment,status:"complete",payment_status:"paid",
      payment_intent:{id:"pi_ship",status:"succeeded",currency:"usd",amount_received:770}});
    const receipt = async () => service.receipt(await service.owned(customer,checkoutId));
    const order = (await receipt()).orders[0].id;
    const ledger = await require("../services/paymentReview").paymentReview();
    assert.ok(!JSON.stringify(ledger).includes("SECRET-SKU"));
    const shippingRow = ledger.payments.find(row => row.id === checkoutId);
    assert.deepEqual(shippingRow.issues,[]);
    assert.equal(shippingRow.suppliers[0].delivery_cents,350);
    const tracking = {carrier:"UPS",number:"DEMO123456"};
    async function route(actor,status,details) {
      const res = await fetch("http://127.0.0.1:"+server.address().port+"/api/order/supplier-orders"+(status?"/"+order:""),{
        method:status?"PATCH":"GET",headers:{"Content-Type":"application/json",Authorization:"Bearer "+require("jsonwebtoken").sign({id:String(actor)},process.env.SECRET)},
        body:status?JSON.stringify({status,tracking:details}):undefined
      });
      return {code:res.status,data:await res.json()};
    }
    assert.equal((await route(manager)).data.orders[0].ship_to,undefined);
    assert.equal((await route(customer,"ACCEPTED")).code,404);
    assert.equal((await route(manager,"SHIPPED",tracking)).code,409);
    assert.equal((await route(manager,"ACCEPTED")).code,200);
    const active = (await route(manager)).data.orders[0];
    assert.equal(active.ship_to.recipient,basket.recipient);
    assert.equal(active.shipping_source,"SUPPLIER_DIRECT");
    assert.equal((await route(manager,"READY")).code,409);
    assert.equal((await route(manager,"FULFILLED")).code,409);
    assert.equal((await route(manager,"SHIPPED",{carrier:"custom",number:"https://example.com"})).code,400);
    assert.equal((await route(manager,"SHIPPED",tracking)).code,200);
    assert.equal((await route(manager,"SHIPPED",tracking)).code,200);
    assert.equal((await route(manager,"SHIPPED",{...tracking,number:"OTHER123"})).code,409);
    assert.equal((await route(manager)).data.orders[0].ship_to,undefined);
    assert.deepEqual((await receipt()).orders[0].tracking,tracking);
    assert.equal((await SupplierOrder.findById(order)).status_history.length,2);
  });
  await t.test("first-party pickup uses verified utensil pricing despite conflicting legacy stock and price", async () => {
    const item = oid(), store = oid(), region = "SAN_DIEGO_CA";
    await db.collection("items").insertOne({ _id: item, item_name: "13 inch Cast Iron Pan",
      item_type: "Utensil", item_status: [{ status: "Public" }] });
    await db.collection("suppliers").insertOne({ _id: store, store_name: "Chop Chow Market US",
      status: "PUBLIC", currency: { name: "USD" } });
    await db.collection("inventories").insertOne({ item, storeId: [store], meal_price: "55", in_stock: true });
    await db.collection("store_checkout_policies").insertOne({ store, region, owner_type: "CHOP_CHOW",
      pickup_enabled: false, delivery_postcodes: [], delivery_cents: 0 });
    await StoreInventoryV2.create({ item, store, currency: "USD", price_cents: 5000, tax_bps: 0,
      stock_policy: "TRACKED", quantity_in_stock: 5, migration_status: "VERIFIED", availability: "UNAVAILABLE" });
    const line = { item: String(item), store: String(store), quantity: 1 };
    const basket = { method: "PICKUP", region, items: [line] };
    const quote = () => post("checkout/quote", basket);
    assert.equal((await quote()).status, 409);
    await StoreInventoryV2.updateOne({ item, store }, { availability: "AVAILABLE" });
    assert.equal((await quote()).status, 409);
    await StoreCheckoutPolicy.updateOne({ store }, { pickup_enabled: true });
    await cartPost("addtocart", { item: line.item, storeId: line.store, item_price: "55", quantity: 1 });
    const saved = (await cartPost("cart", {})).data.data.find(row => row.item === line.item);
    assert.equal(saved.store[0]._id, line.store);
    assert.equal(saved.item_type, "Utensil");
    assert.equal(saved.item_price, "50");
    const review = await quote();
    assert.equal(review.status, 200);
    assert.equal(review.data.total_cents, 5000);
    const created = await post("createOrder", { ...basket, quote_hash: review.data.quote_hash }, "first-party-pickup-pan");
    assert.equal(created.status, 200);
    const checkout = created.data.id;
    const remote = { ...session, id: "cs_test_pan", amount_total: 5000, client_reference_id: checkout };
    await service.pay(customer, checkout, { createSession: async () => remote });
    const success = { ...remote, status: "complete", payment_status: "paid",
      payment_intent: { id: "pi_pan", status: "succeeded", currency: "usd", amount_received: 5000 } };
    await service.settle(checkout, success);
    await service.settle(checkout, success);
    const result = await service.receipt(await service.owned(customer, checkout));
    assert.equal(result.status, "PAYMENT_VERIFIED");
    assert.deepEqual(result.orders.map(order => order.store), [line.store]);
    assert.equal((await StoreInventoryV2.findOne({ item, store })).quantity_in_stock, 4);
    await StoreCheckoutPolicy.updateOne({ store }, { pickup_enabled: false });
    assert.equal((await quote()).status, 409);
  });
});
