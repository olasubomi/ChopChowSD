"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const express = require("express");
const { sign } = require("jsonwebtoken");
const { Supplier, User } = require("../db/dbMongo/config/db_buildSchema");
const { StoreCheckoutPolicy } = require("../model/supplierOrder");

test("store management preserves listing, staff, and purchasing role boundaries", async t => {
  const uri = process.env.CHECKOUT_TEST_MONGO_URI;
  assert.ok(/^mongodb:\/\/127\.0\.0\.1:\d+\/checkout_ci\?replicaSet=rs0$/.test(uri || ""), "A disposable local replica set is required");
  await mongoose.connect(uri, { dbName: "store_authorization_ci" });
  t.after(() => mongoose.disconnect());
  const db = mongoose.connection.db;
  const owner = new mongoose.Types.ObjectId();
  const delegate = new mongoose.Types.ObjectId();
  const second = new mongoose.Types.ObjectId();
  const unverified = new mongoose.Types.ObjectId();
  const staff = new mongoose.Types.ObjectId();
  const firstStore = new mongoose.Types.ObjectId();
  const otherStore = new mongoose.Types.ObjectId();
  await db.collection("users").insertMany([
    { _id: owner, isVerified: true, user_type: ["supplier"], email: "owner@example.test" },
    { _id: delegate, isVerified: true, user_type: ["customer"], email: "delegate@example.test" },
    { _id: second, isVerified: true, user_type: ["driver", "admin"], email: "second@example.test" },
    { _id: unverified, isVerified: false, user_type: ["customer"], email: "pending@example.test" },
    { _id: staff, isVerified: true, user_type: ["customer"], email: "staff@example.test", first_name: "Test Staff", tokens: { emailValidationToken: "fixture" } }
  ]);
  await db.collection("suppliers").insertMany([
    { _id: firstStore, store_owner: owner, store_sub_admins: [delegate, unverified], store_name: "First Test Store",
      status: "PUBLIC", supplier_address: { city: "Durham", state: "NC", place_id: "fixture-place" } },
    { _id: otherStore, store_sub_admins: [delegate], store_name: "Second Test Store", status: "PRIVATE" }
  ]);

  process.env.SECRET = "disposable-store-authorization-tests";
  const app = express().use(express.json())
    .use("/stores", require("../routes/store")).use("/user", require("../routes/user"));
  const server = await new Promise(resolve => { const listener = app.listen(0, "127.0.0.1", () => resolve(listener)); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  async function request(actor, path, method = "GET", body) {
    const auth = actor ? { Authorization: "Bearer " + sign({ id: String(actor) }, process.env.SECRET) } : {};
    const json = body !== undefined && !(body instanceof FormData);
    const response = await fetch("http://127.0.0.1:" + server.address().port + path, {
      method,
      headers: json ? { ...auth, "Content-Type": "application/json" } : auth,
      body: json ? JSON.stringify(body) : body
    });
    return { status: response.status, body: await response.json() };
  }

  const manage = "/stores/manage/" + firstStore;
  const update = "/stores/updatestore/" + firstStore;
  const ownerAccess = { canEditProfile: true, canManageStaff: true, canEditCurrency: true };
  const delegateAccess = { canEditProfile: true, canManageStaff: false, canEditCurrency: false };

  await t.test("public detail is limited and existing management reads remain scoped", async () => {
    const display = await request(null, "/stores/getstore/" + firstStore);
    assert.equal(display.status, 202);
    assert.equal(display.body.data.supplier.has_owner, true);
    assert.equal(Object.hasOwn(display.body.data.supplier, "store_owner"), false);
    assert.equal(Object.hasOwn(display.body.data.supplier, "store_sub_admins"), false);
    assert.equal((await request(null, "/stores/getstore/" + otherStore)).status, 404);
    assert.equal((await request(null, manage)).status, 401);
    assert.equal((await request(unverified, manage)).status, 403);
    assert.equal((await request(second, manage)).status, 403);
    assert.deepEqual((await request(owner, manage)).body.data.access, ownerAccess);
    assert.deepEqual((await request(delegate, manage)).body.data.access, delegateAccess);
    const legacy = await request(delegate, "/stores/getstore/" + otherStore);
    assert.equal(legacy.status, 202);
    assert.deepEqual(legacy.body.data.access, delegateAccess);
    const myStores = await request(delegate, "/stores/user/" + delegate);
    assert.deepEqual(myStores.body.data.map(store => store._id).sort(), [String(firstStore), String(otherStore)].sort());
    assert.equal((await request(second, "/stores/user/" + delegate)).status, 403);
    assert.equal((await request(second, "/stores/getstore/user?userId=" + owner)).status, 403);
    assert.deepEqual((await request(delegate, "/stores/inventory-v2/managed-stores")).body.stores, []);
  });

  await t.test("current delegates edit listings and owner alone controls staff and currency", async () => {
    assert.equal((await request(second, update, "PUT", { description: "Another account" })).status, 403);
    assert.equal((await request(delegate, update, "PUT", { currency: { name: "NGN" } })).status, 403);
    assert.equal((await request(owner, update, "PUT", { status: "PRIVATE" })).status, 400);
    assert.equal((await request(owner, update + "?mode=profile", "PUT", { description: "Unsupported query" })).status, 400);
    const form = new FormData();
    form.set("store_owner", String(owner));
    form.set("intro", "Edited by the assigned delegate");
    form.set("profile_picture_data", "blob:local-preview");
    form.set("supplier_address", JSON.stringify({ city: "Raleigh" }));
    form.set("hours", JSON.stringify({ monday: { open: true, from: "09:00:00", to: "17:00:00" } }));
    assert.equal((await request(delegate, update, "PUT", form)).status, 202);
    const updated = await Supplier.findById(firstStore).lean();
    assert.equal(updated.description, "Edited by the assigned delegate");
    assert.equal(updated.profile_picture_data, undefined);
    assert.deepEqual(updated.supplier_address, { city: "Raleigh", state: "NC", place_id: "fixture-place" });
    assert.equal(updated.hours.monday.from, "09:00:00");
    assert.equal(await Supplier.countDocuments({ _id: firstStore, store_owner: owner, status: "PUBLIC" }), 1);

    const add = "/stores/add-user/" + firstStore;
    const remove = "/stores/removeuser/" + staff + "/" + firstStore;
    assert.equal((await request(delegate, add, "POST", { email: "staff@example.test" })).status, 403);
    assert.equal((await request(owner, add, "POST", { email: "pending@example.test" })).status, 422);
    assert.equal((await request(owner, add, "POST", { email: "missing@example.test" })).status, 422);
    const results = await Promise.all([1, 2].map(() =>
      request(owner, add, "POST", { email: "STAFF@example.test", first_name: "Legacy input", last_name: "", number: "" })));
    assert.ok(results.every(result => result.status === 202));
    assert.equal(await User.countDocuments(), 5);
    assert.deepEqual((await User.findById(staff).lean()).user_type, ["customer"]);
    const staffList = (await request(owner, manage)).body.data.supplier.store_sub_admins;
    const added = staffList.filter(person => person._id === String(staff));
    assert.deepEqual(added, [{ _id: String(staff), first_name: "Test Staff" }]);
    assert.deepEqual((await request(delegate, manage)).body.data.supplier.store_sub_admins, []);
    assert.equal((await request(delegate, remove, "DELETE")).status, 403);
    assert.equal((await request(owner, remove, "DELETE")).status, 202);
    assert.equal((await request(staff, update, "PUT", { description: "After revocation" })).status, 403);
    assert.equal((await request(delegate, "/stores/updatestore/" + otherStore, "PUT", { description: "Existing ownerless listing" })).status, 202);
    assert.equal(await StoreCheckoutPolicy.countDocuments(), 0);
  });

  await t.test("create, suggest, claim and deletion respect ownership and preserve existing role fields", async () => {
    const create = new FormData();
    create.set("store_name", "Owned listing");
    create.set("supplier_address", JSON.stringify({ city: "Durham" }));
    const owned = await request(owner, "/stores/createstore", "POST", create);
    assert.equal(owned.status, 202);
    assert.equal(owned.body.data.store_owner, String(owner));
    assert.equal(owned.body.data.status, "PENDING");
    const anotherOwned = await request(delegate, "/stores/createstore", "POST", { store_name: "New owned listing" });
    assert.equal(anotherOwned.status, 202);
    assert.deepEqual((await User.findById(delegate).lean()).user_type, ["customer", "supplier"]);
    const suggestion = await request(second, "/stores/createstore", "POST", { store_name: "Suggested store", store_admin: String(second) });
    assert.equal(suggestion.status, 202);
    assert.equal(suggestion.body.data.store_owner, undefined);
    assert.deepEqual(suggestion.body.data.store_sub_admins, []);
    assert.deepEqual((await User.findById(second).lean()).user_type, ["driver", "admin"]);
    assert.equal((await request(second, "/stores/manage/" + suggestion.body.data._id)).status, 403);
    assert.equal((await request(second, "/stores/claimstore/" + otherStore, "PATCH", {})).status, 409);
    assert.equal((await request(owner, "/stores/deletestore/" + firstStore, "DELETE")).status, 409);
    assert.equal(await Supplier.countDocuments({ _id: firstStore }), 1);
  });

  await t.test("existing self profile writes cannot change verification or roles", async () => {
    const profile = "/user/updateuserprofile/" + delegate;
    assert.equal((await request(delegate, profile, "PUT", { newsletter_subscription: false, first_name: "Test Delegate" })).status, 202);
    for (const key of ["user_type", "isVerified", "sub_store_admin", "driver_store_affiliations"]) {
      assert.equal((await request(delegate, profile, "PUT", { [key]: true })).status, 400);
    }
    assert.equal((await request(second, profile, "PUT", { first_name: "Another account" })).status, 403);
    const persisted = await User.findById(delegate).lean();
    assert.equal(persisted.first_name, "Test Delegate");
    assert.equal(persisted.newsletter_subscription, false);
    assert.deepEqual(persisted.user_type, ["customer", "supplier"]);
  });

  await t.test("verified platform moderation is separate from store and purchasing access", async () => {
    const moderator = new mongoose.Types.ObjectId();
    const unverifiedModerator = new mongoose.Types.ObjectId();
    const malformedModerator = new mongoose.Types.ObjectId();
    const pendingStore = new mongoose.Types.ObjectId();
    await db.collection("users").insertMany([
      { _id: moderator, isVerified: true, super_app_admin: true },
      { _id: unverifiedModerator, isVerified: false, super_app_admin: true },
      { _id: malformedModerator, isVerified: true, super_app_admin: [true] }
    ]);
    await db.collection("users").updateOne({ _id: second }, { $set: { sub_app_admin: true } });
    await db.collection("suppliers").insertOne({
      _id: pendingStore, store_name: "Awaiting moderation", status: "PENDING",
      store_sub_admins: [delegate]
    });
    const detail = "/stores/moderation/" + pendingStore;
    const publicDetail = "/stores/getstore/" + pendingStore;
    const publicSearch = "/stores/store/" + encodeURIComponent("Awaiting moderation");
    const change = detail + "/status";
    assert.equal((await request(null, detail)).status, 401);
    assert.equal((await request(null, publicDetail)).status, 404);
    for (const actor of [owner, delegate, second, unverifiedModerator, malformedModerator]) {
      assert.equal((await request(actor, detail)).status, 403);
      assert.equal((await request(actor, change, "PATCH", { status: "PUBLIC" })).status, 403);
    }
    const review = await request(moderator, detail);
    assert.equal(review.status, 202);
    assert.equal(review.body.data.supplier.status, "PENDING");
    assert.equal(review.body.data.supplier.has_owner, false);
    assert.equal(Object.hasOwn(review.body.data.supplier, "store_owner"), false);
    assert.equal(Object.hasOwn(review.body.data.supplier, "store_sub_admins"), false);
    assert.equal((await request(moderator, "/stores/manage/" + pendingStore)).status, 403);
    const moderationList = "/stores/moderation/list/1?status=PENDING&store_key=Awaiting";
    assert.equal((await request(null, moderationList)).status, 401);
    assert.equal((await request(delegate, moderationList)).status, 403);
    const listed = await request(moderator, moderationList);
    assert.equal(listed.status, 202);
    assert.equal(listed.body.data.count, 1);
    assert.deepEqual(listed.body.data.products.map(store => store._id), [String(pendingStore)]);
    assert.equal(Object.hasOwn(listed.body.data.products[0], "store_sub_admins"), false);
    assert.deepEqual((await request(moderator, "/stores/inventory-v2/managed-stores")).body.stores, []);
    assert.equal((await request(moderator, "/stores/moderation/invalid")).status, 400);
    const missing = new mongoose.Types.ObjectId();
    assert.equal((await request(moderator, "/stores/moderation/" + missing)).status, 404);
    assert.equal((await request(moderator, "/stores/moderation/" + missing + "/status", "PATCH", { status: "PUBLIC" })).status, 404);
    assert.equal((await request(moderator, change, "PATCH", { status: "PRIVATE" })).status, 400);
    assert.equal((await request(moderator, change, "PATCH", { status: "PUBLIC", store_name: "Not moderation" })).status, 400);
    assert.equal((await request(moderator, change + "?mode=profile", "PATCH", { status: "PUBLIC" })).status, 400);
    for (const status of ["PUBLIC", "PENDING", "REJECTED"]) {
      const changed = await request(moderator, change, "PATCH", { status });
      assert.equal(changed.status, 202);
      assert.equal(changed.body.data.supplier.status, status);
      assert.equal((await request(null, publicDetail)).status, status === "PUBLIC" ? 202 : 404);
      const results = await request(null, publicSearch);
      assert.equal(results.status, 202);
      assert.deepEqual(results.body.data.supplier.map(store => store._id), status === "PUBLIC" ? [String(pendingStore)] : []);
      for (const store of results.body.data.supplier) {
        assert.equal(Object.hasOwn(store, "store_owner"), false);
        assert.equal(Object.hasOwn(store, "store_sub_admins"), false);
      }
    }
    const stored = await Supplier.findById(pendingStore).lean();
    assert.equal(stored.store_name, "Awaiting moderation");
    assert.equal(stored.store_owner, undefined);
    assert.deepEqual(stored.store_sub_admins.map(String), [String(delegate)]);
    assert.equal((await Supplier.findById(firstStore).lean()).status, "PUBLIC");
    assert.equal(await StoreCheckoutPolicy.countDocuments(), 0);
  });

  await t.test("private lead storage requires the assigned pilot owner and rejects stale saves", async () => {
    const path = manage + "/supplier-leads";
    const draft = { revision: 0, leads: [{ supplier: "Test vendor", product: "Cup", email: "private@example.test" }] };
    process.env.SHIPPING_OVERVIEW_STORE_ID = String(firstStore);
    delete process.env.SHIPPING_LEAD_STORAGE_ENABLED;
    assert.equal((await request(owner, path)).status, 404);
    process.env.SHIPPING_LEAD_STORAGE_ENABLED = "true";
    process.env.STAGING_MODE = "false";
    assert.equal((await request(owner, path)).status, 403);
    process.env.STAGING_MODE = "true";
    assert.deepEqual((await request(owner, manage)).body.data.access.shippingOverview,
      { store: String(firstStore), state: "UNSET", leadStorage: true });
    assert.equal((await request(delegate, path)).status, 403);
    assert.equal((await request(second, path)).status, 403);
    assert.equal((await request(unverified, path)).status, 403);
    assert.equal((await request(owner, path, "PUT", draft)).body.revision, 1);
    assert.equal((await request(owner, path)).body.leads[0].product, "Cup");
    assert.equal(await StoreCheckoutPolicy.exists({ store: firstStore }), null);
    await mongoose.connection.db.collection("supplier_lead_lists").deleteOne({ _id: firstStore });
    const policies = StoreCheckoutPolicy.collection;
    await policies.insertOne({ store: firstStore, owner_type: "THIRD_PARTY", order_managers: [owner, delegate] });
    assert.equal((await request(owner, path, "PUT", draft)).status, 403);
    await policies.updateOne({ store: firstStore }, { $set: { owner_type: "CHOP_CHOW" } });
    assert.equal((await request(owner, manage)).body.data.access.shippingOverview.leadStorage, true);
    assert.equal((await request(null, path)).status, 401);
    assert.equal((await request(delegate, path, "PUT", draft)).status, 403);
    assert.equal((await request(owner, "/stores/manage/" + otherStore + "/supplier-leads")).status, 403);
    assert.deepEqual((await request(owner, path)).body, { revision: 0, leads: [] });
    assert.equal((await request(owner, path, "PUT", { ...draft, approved: true })).status, 400);
    const saves = await Promise.all([1, 2].map(() => request(owner, path, "PUT", draft)));
    assert.deepEqual(saves.map(r => r.status).sort(), [200, 409]);
    const read = await request(owner, path);
    assert.equal(read.body.revision, 1);
    assert.equal(read.body.leads[0].email, draft.leads[0].email);
    assert.equal(JSON.stringify((await request(null, "/stores/getstore/" + firstStore)).body).includes("private@example.test"), false);
    assert.equal((await request(owner, path, "PUT", { revision: 1, leads: [] })).body.revision, 2);
    assert.equal((await request(owner, path, "PUT", { ...draft, revision: 1 })).status, 409);
    assert.deepEqual((await request(owner, path)).body.leads, []);
    await policies.updateOne({ store: firstStore }, { $set: {
      order_managers: [], pickup_enabled: false, delivery_postcodes: []
    } });
    assert.equal((await request(owner, path)).status, 200);
    assert.equal((await request(delegate, path)).status, 403);
    assert.deepEqual((await request(owner, "/stores/inventory-v2/managed-stores")).body.stores.map(s => s.id), [String(firstStore)]);
    assert.equal((await require("../services/supplierFulfillment").listOrders(String(owner))).assigned, true);
    const planner = manage + "/shipping-plan";
    const plan = { inventory:"sample", source:"SUPPLIER_DIRECT", lead:"sample", sku:"DEMO", pack:1, unit:"each",
      cost:400, quantity:1, freight:350, handling:0, processing:73, fee:0, threshold:null, tax:0,
      destinations:["NC-27701"], preparation:2, transit:4 };
    assert.equal((await request(null, planner)).status,401);
    assert.equal((await request(delegate, planner)).status,403);
    const { StoreInventoryV2 } = require("../model/storeInventoryV2");
    const item = new mongoose.Types.ObjectId();
    await mongoose.model("Item").collection.insertOne({ _id:item, item_name:"Test bowl", item_type:"Utensil" });
    const offer = { item, currency:"USD", price_cents:1200, is_private:false, migration_status:"VERIFIED" };
    const inserted = await StoreInventoryV2.collection.insertMany([
      { ...offer, store:firstStore }, { ...offer, store:otherStore }
    ]);
    assert.deepEqual((await request(owner, planner)).body.offers.slice(1), [{
      id:String(inserted.insertedIds[0]), itemId:String(item), type:"Utensil", name:"Test bowl", price:1200, discount:0
    }]);
    assert.equal((await request(owner, planner, "POST", { plan })).body.contribution,676);
    assert.equal((await request(owner, planner, "PUT", { plan, revision:0 })).status,403);
    process.env.SHIPPING_DRAFT_EDITS_ENABLED = "true";
    assert.equal((await request(owner, planner, "PUT", { plan, revision:0 })).body.revision,1);
    assert.equal((await request(owner, planner, "PUT", { plan, revision:0 })).status,409);
    assert.deepEqual((await request(owner, planner)).body.draft,plan);
    assert.equal((await policies.findOne({store:firstStore})).shipping,undefined);
    assert.equal((await StoreCheckoutPolicy.findOne({store:firstStore}).lean()).shipping_draft,undefined);
    delete process.env.SHIPPING_DRAFT_EDITS_ENABLED;
    await policies.updateOne({ store: firstStore }, { $set: { pickup_enabled: true } });
    assert.equal((await request(owner, path)).status, 403);
  });

  await t.test("only platform moderators can split and revoke supplier permissions", async t => {
    const moderator = new mongoose.Types.ObjectId();
    await db.collection("users").insertOne({ _id: moderator, isVerified: true, super_app_admin: true });
    const path = "/stores/moderation/" + firstStore + "/permissions";
    const other = "/stores/moderation/" + otherStore + "/permissions";
    await t.test("owner rights follow verified ownership over saved staff settings", async () => {
      const policy = StoreCheckoutPolicy.collection;
      await policy.updateOne({ store: firstStore }, { $set: {
        supplier_access: [{ user: owner, inventory: true, fulfillment: false }]
      } });
      const access = async actor => (await require("../services/supplierFulfillment").listOrders(String(actor))).assigned;
      const stores = async actor => (await request(actor, "/stores/inventory-v2/managed-stores")).body.stores.map(row => row.id);
      assert.equal(await access(owner), true);
      assert.deepEqual(await stores(owner), [String(firstStore)]);
      assert.equal(await access(delegate), false);
      assert.equal((await request(owner, "/stores/" + otherStore + "/inventory-v2/catalog")).status, 403);
      const inherited = (await request(moderator, path)).body.accounts.find(a => a.owner);
      assert.equal(inherited.inherited, true);
      assert.equal(inherited.fulfillment, true);
      assert.equal((await request(moderator, path, "PATCH", { user: String(owner), revision: 0,
        inventory: false, fulfillment: false, reason: "Cannot remove inherited rights" })).status, 403);
      await User.updateOne({ _id: owner }, { isVerified: false });
      assert.equal(await access(owner), false);
      await User.updateOne({ _id: owner }, { isVerified: true });
      await Supplier.updateOne({ _id: firstStore }, { store_owner: delegate });
      assert.deepEqual(await stores(owner), []);
      assert.equal(await access(owner), false);
      assert.equal(await access(delegate), true);
      await Supplier.updateOne({ _id: firstStore }, { store_owner: owner });
      await policy.updateOne({ store: firstStore }, { $unset: { supplier_access: "" } });
    });
    const patch = { user: String(delegate), revision: 0, reason: "Stock only", inventory: true, fulfillment: false };
    const save = changes => request(moderator, path, "PATCH", { ...patch, ...changes });
    const policies = StoreCheckoutPolicy.collection;
    await policies.updateOne({ store: firstStore }, { $set: { order_managers: [owner, delegate] } });
    assert.equal((await request(null, path)).status, 401);
    for (const actor of [owner, second, delegate]) {
      assert.equal((await request(actor, path)).status, 403);
      assert.equal((await request(actor, path, "PATCH", patch)).status, 403);
    }
    assert.equal((await request(moderator, other)).body.configured, false);
    assert.equal((await request(moderator, other, "PATCH", patch)).status, 409);
    const view = (await request(moderator, path)).body;
    assert.equal(view.accounts.find(a => a.id === String(delegate)).fulfillment, true);
    assert.equal((await save({ user: String(second) })).status, 403);
    assert.equal((await save({ reason: " " })).status, 400);
    assert.equal((await save({ shipping: true })).status, 400);
    assert.equal((await save({})).body.revision, 1);
    assert.equal((await save({})).status, 409);
    const inventory = async () => (await request(delegate, "/stores/inventory-v2/managed-stores")).body.stores.length;
    const orders = async actor => (await require("../services/supplierFulfillment").listOrders(actor)).assigned;
    assert.equal(await inventory(), 1);
    const catalog = "/stores/" + firstStore + "/inventory-v2/catalog";
    const salt = new mongoose.Types.ObjectId();
    const image = "https://res.cloudinary.com/demo/image/upload/salt.jpg";
    await mongoose.model("Item").collection.insertMany([
      { _id:salt, item_name:"salt", itemImage0:image, item_type:"Product", item_status:[{status:"Public"}] },
      { item_name:"Hidden", item_type:"Product", item_status:[{status:"Public"}, {status:"Private"}] },
      { item_name:"Recipe", item_type:"Recipe", item_status:[{status:"Public"}] }
    ]);
    assert.equal((await request(null, catalog)).status, 401);
    assert.equal((await request(delegate, catalog + "?after=bad")).status, 400);
    assert.deepEqual((await request(delegate, catalog)).body, {
      items:[{id:String(salt), name:"salt", image, type:"Product"}], next:null
    });
    assert.deepEqual((await request(delegate, catalog + "?after=" + salt)).body.items, []);
    assert.equal(await orders(String(delegate)), false);
    assert.equal(await orders(String(owner)), true);
    assert.equal((await save({ revision: 1, inventory: false, fulfillment: true })).body.revision, 2);
    assert.equal(await inventory(), 0);
    assert.equal((await request(delegate, catalog)).status, 403);
    assert.equal(await orders(String(delegate)), true);
    await Supplier.updateOne({ _id: firstStore }, { $pull: { store_sub_admins: delegate } });
    assert.equal(await orders(String(delegate)), false);
    assert.equal((await request(moderator, path)).body.accounts.find(a => a.id === String(delegate)).inactive, true);
    assert.equal((await save({ revision: 2, inventory: false })).body.revision, 3);
    assert.equal(await orders(String(delegate)), false);
    const stored = await policies.findOne({ store: firstStore });
    assert.equal(stored.access_history.length, 3);
    assert.equal(String(stored.access_history[0].actor), String(moderator));
    assert.equal(stored.order_managers.length, 2);
    assert.equal((await StoreCheckoutPolicy.findOne({ store: firstStore }).lean()).access_history, undefined);
  });
});
