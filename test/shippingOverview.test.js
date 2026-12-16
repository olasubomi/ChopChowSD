"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { shippingOverview } = require("../services/shippingOverview");
const store = "a".repeat(24), actor = "b".repeat(24);
const context = { store, actor, owner: actor, pilot: store };
const id = "c".repeat(24);
const shipping = { inventory: [id, id], destinations: ["NC-27701"], source: "SUPPLIER_DIRECT", cents: 0, tax_bps: 500 };

function policies(row) {
  return { findOne(query) {
    assert.deepEqual(query, { store, owner_type: "CHOP_CHOW", order_managers: actor });
    return { select(fields) {
      assert.equal(fields, "owner_type shipping vendor_mappings");
      return { lean: async () => row };
    } };
  } };
}

test("no lookup outside the configured store and verified owner", async () => {
  for (const change of [{ pilot: undefined }, { store: id }, { owner: id }, { actor: undefined }]) {
    assert.equal(await shippingOverview({ ...context, ...change }, {}), undefined);
  }
});
test("missing assignment or partner policy grants no view", async () => {
  for (const row of [null, { owner_type: "THIRD_PARTY", shipping }]) {
    assert.equal(await shippingOverview(context, policies(row)), undefined);
  }
});
test("distinguish absent, incomplete and configured policy without leaking identifiers", async () => {
  const view = value => shippingOverview(context, policies({ owner_type: "CHOP_CHOW", shipping: value, vendor_mappings:[{ inventory:id, vendor:actor, approved:true, sku:"TEST", unit:"each", pack:1, cost:200, freight:100 }] }));
  assert.deepEqual(await view(), { store, state: "UNSET" });
  for (const change of [{ inventory: [] }, { destinations: ["bad"] }, { cents: -1 }, { tax_bps: 10001 }, { source: "OTHER" }]) {
    assert.deepEqual(await view({ ...shipping, ...change }), { store, state: "INCOMPLETE" });
  }
  for (const source of ["SUPPLIER_DIRECT", "WAREHOUSE"]) {
    assert.deepEqual(await view({ ...shipping, source }), {
      store, state: "CONFIGURED", offers: 1, destinations: 1, source, feeCents: 0, taxBps: 500
    });
  }
});
