"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {MongoClient,ObjectId} = require("mongoose").mongo;
const {run,target,inspect} = require("../scripts/checkoutSchema");

test("checkout DDL requires a matching explicit target and opt-in", () => {
  const uri = "mongodb+srv://user:secret@cluster.example/catalog";
  const name = "cluster.example/catalog";
  assert.equal(target(uri,[name]).mode,"plan");
  assert.equal(target(uri,["plan",name]).mode,"plan");
  assert.equal(target(uri,["apply",name,"--create-only="+name]).mode,"apply");
  for (const args of [[],["apply",name],["apply",name,"--create-only=other"],["plan","other/catalog"],["drop",name]]) {
    assert.throws(()=>target(uri,args));
  }
  assert.throws(()=>target("mongodb://localhost/admin",["verify","localhost/admin"]));
});

test("prepare an isolated checkout schema and reject unsafe changes", async t => {
  const uri = process.env.CHECKOUT_TEST_MONGO_URI;
  assert.match(uri || "",/^mongodb:\/\/127\.0\.0\.1:\d+\/checkout_ci\?replicaSet=rs0$/);
  const client = new MongoClient(uri);
  await client.connect();
  const isolated = [];
  t.after(async () => {
    try { for (const db of isolated) await db.dropDatabase(); }
    finally { await client.close(); }
  });
  async function catalog() {
    const db = client.db("checkout_schema_ci_"+new ObjectId().toHexString());
    isolated.push(db);
    await db.createCollection("items");
    await db.createCollection("suppliers");
    return db;
  }
  const db = await catalog();
  const supplier = {_id:new ObjectId(),name:"Existing supplier"};
  const item = {_id:new ObjectId(),name:"Existing item"};
  await db.collection("suppliers").insertOne(supplier);
  await db.collection("items").insertOne(item);
  const logs = [];
  const log = row=>logs.push(row);
  assert.equal(await run(db,"plan",log),0);
  assert.equal(logs[0].create.length,4);
  assert.equal(logs[0].indexes.length,9);
  assert.equal(await run(db,"verify",log),3);
  assert.equal((await db.listCollections().toArray()).length,2);
  assert.equal(await run(db,"apply",log),0);
  assert.equal(logs.at(-1).state,"verified");
  const before = logs.length;
  assert.equal(await run(db,"apply",log),0);
  assert.equal(logs.length,before+1);
  assert.equal(await run(db,"verify",log),0);
  assert.deepEqual(await db.collection("suppliers").findOne({}),supplier);
  assert.deepEqual(await db.collection("items").findOne({}),item);
  const inventory = db.collection("store_inventories_v2");
  const row = {item:item._id,store:supplier._id,availability:"UNAVAILABLE",stock_policy:"MADE_TO_ORDER"};
  await inventory.insertOne({...row});
  assert.equal((await inspect(db)).state,"verified");
  await assert.rejects(inventory.insertOne({...row}),{code:11000});
  const groups = db.collection("checkoutgroups");
  const draft = {currency:"USD",status:"DRAFT",customer:new ObjectId(),fulfillment_region:"TEST",
    total_cents:100,item_subtotal_cents:100};
  await groups.insertMany(["one","two"].map(idempotency_key=>({...draft,idempotency_key})));
  assert.equal((await inspect(db)).state,"verified");
  const paid = {...draft,payment_provider:"stripe",payment_reference:"private-reference"};
  await groups.insertOne({...paid,idempotency_key:"three"});
  await assert.rejects(groups.insertOne({...paid,idempotency_key:"four"}),{code:11000});
  const dirty = await catalog();
  await dirty.collection("checkoutgroups").insertMany(["a","b"].map(idempotency_key=>({...paid,idempotency_key})));
  await dirty.collection("store_inventories_v2").insertMany([{...row},{...row},{}]);
  await dirty.collection("checkoutgroups").insertOne({...draft,total_cents:999,idempotency_key:"invalid-total"});
  await dirty.collection("store_inventories_v2").createIndex({item:1,store:1});
  await dirty.collection("checkoutgroups").createIndex({expires_at:1},{expireAfterSeconds:1});
  assert.equal(await run(dirty,"apply",log),2);
  const reasons = logs.at(-1).blockers.join(" ");
  assert.match(reasons,/duplicate groups for payment_provider/);
  assert.match(reasons,/duplicate groups for item_1_store/);
  assert.match(reasons,/missing store references/);
  assert.match(reasons,/invalid required fields/);
  assert.match(reasons,/checkoutgroups model validation failures/);
  assert.match(reasons,/conflicting index item_1_store/);
  assert.match(reasons,/conflicting index expires_at/);
  assert.equal(JSON.stringify(logs).includes("private-reference"),false);
  assert.equal((await dirty.listCollections().toArray()).length,4);
  assert.equal(await dirty.collection("store_inventories_v2").countDocuments(),3);
});
