"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Types } = require("mongoose");
const { StoreInventoryV2 } = require("../model/storeInventoryV2");

test("only untracked offers can omit stock and made-to-order meals cannot carry stock", async () => {
  const offer = (stock_policy, quantity_in_stock, availability = "AVAILABLE") => new StoreInventoryV2({
    item: new Types.ObjectId(), store: new Types.ObjectId(), currency: "USD", price_cents: 700,
    tax_bps: 0, stock_policy, quantity_in_stock, availability, migration_status: "VERIFIED"
  }).validate();
  await offer("MADE_TO_ORDER", null);
  await offer("MADE_TO_ORDER", undefined);
  await assert.rejects(offer("MADE_TO_ORDER", 1), /quantity_in_stock/);
  for (const value of [null, undefined, -1, 1.5]) {
    await assert.rejects(offer("TRACKED", value, "UNAVAILABLE"), /quantity_in_stock/);
  }
  await offer("TRACKED", 0, "UNAVAILABLE");
  await assert.rejects(offer("TRACKED", 0), /OUT_OF_STOCK/);
  await offer("TRACKED", 1);
});
