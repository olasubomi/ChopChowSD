const { test } = require("node:test");
const assert = require("node:assert/strict");
const { preview, sample } = require("../services/shippingPlan");
const plan = { inventory:"sample", source:"SUPPLIER_DIRECT", lead:"sample", sku:"DEMO", pack:1, unit:"each",
  cost:400, quantity:1, freight:350, handling:0, processing:73, fee:0, threshold:null, tax:0,
  destinations:["NC-27701"], preparation:2, transit:4 };
const check = change => preview({...plan,...change},[sample],[{id:"sample"}]);
test("one shipment, integer cents, shipping tax excluded, free threshold after discount", () => {
  assert.equal(check({}).contribution,676);
  assert.equal(check({ samplePrice:1599 }).contribution,776);
  assert.equal(check({}).margin,4510);
  assert.equal(check({ quantity:2, fee:500, threshold:2998 }).contribution,1775);
  assert.equal(check({ fee:500, tax:525 }).shippingTax,26);
  assert.equal(check({ fee:500, tax:525 }).contribution,1176);
  assert.ok(check({ cost:2000 }).contribution<0);
  assert.ok(check({ source:"WAREHOUSE", lead:"" }));
});
test("incomplete costs, invalid destinations and foreign references fail closed", () => {
  for(const change of [{cost:null},{cost:3.7},{lead:"other"},{inventory:"other"},{quantity:0},
    {pack:0},{sku:" "},{fee:-1},{destinations:["bad"]},{tax:10001}]) assert.equal(check(change), null);
});
