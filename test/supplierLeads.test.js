"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { validateList } = require("../services/supplierLeads");
const row = { supplier: " Demo ", product: "Cup", platform: "Direct" };
test("only unverified research fields persist", () => {
  assert.deepEqual(validateList({ revision: 1, leads: [row] }).leads,
    [{ supplier: "Demo", product: "Cup", platform: "Direct", email: "", url: "" }]);
  for (const extra of [{ approved: true }, { price: 3 }, { store: "other" }, { url: "http://example.com" },
    { url: "https://user:pass@example.org" }, { email: "bad" }, { product: "" }, { supplier: {} }]) {
    assert.throws(() => validateList({ revision: 1, leads: [{ ...row, ...extra }] }));
  }
});
test("reject invalid revisions, duplicates and oversized lists", () => {
  for (const revision of [-1, "0", null, 1.5, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => validateList({ revision, leads: [] }));
  }
  assert.throws(() => validateList({ revision: 0, leads: [row, { ...row, supplier: "demo" }] }));
  assert.throws(() => validateList({ revision: 0, leads: Array(501).fill(row) }));
});
