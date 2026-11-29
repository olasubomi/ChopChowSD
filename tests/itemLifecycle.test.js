const test = require("node:test");
const assert = require("node:assert/strict");
const { buildPublicItemSearch, ITEM_STATUSES } = require("../utils/itemLifecycle");

test("five lifecycle states", () => {
  assert.deepEqual(ITEM_STATUSES, ["Draft", "Private", "Pending", "Public", "Rejected"]);
});
test("public guard applies to both search alternatives", () => {
  const query = buildPublicItemSearch("Sugar");
  assert.equal(query["item_status.0.status"], "Public");
  assert.equal(query.$or.length, 2);
  assert.equal(query.$or[0].ingredeints_in_item.$elemMatch.item_name, "Sugar");
});
test("caller cannot override visibility or inject operators", () => {
  const query = buildPublicItemSearch("a.*", { "item_status.0.status": "Private", $or: [], item_type: "Product" });
  assert.equal(query["item_status.0.status"], "Public");
  assert.equal(query.item_type, "Product");
  assert.equal(query.$or[1].item_name.$regex, "a\\.\\*");
  assert.equal(buildPublicItemSearch("a", { item_type: { $ne: "Meal" } }).item_type, undefined);
});

const { itemReadScope, canModerateItem } = require("../utils/itemLifecycle");
test("only verified creator can request personal list scope", () => {
  const actor = { _id: "a", user_type: ["customer"] };
  assert.deepEqual(itemReadScope(actor, "a"), { user: "a" });
  assert.deepEqual(itemReadScope(actor, "b"), { "item_status.0.status": "Public" });
  assert.deepEqual(itemReadScope(null, "a"), { "item_status.0.status": "Public" });
  assert.deepEqual(itemReadScope(actor, { $ne: null }), { "item_status.0.status": "Public" });
});
test("moderation requires database admin role and known status", () => {
  assert.equal(canModerateItem({ user_type: ["customer"] }, "Public"), false);
  assert.equal(canModerateItem(null, "Public"), false);
  assert.equal(canModerateItem({ user_type: ["admin"] }, "Public"), true);
  assert.equal(canModerateItem({ user_type: ["admin"] }, "Unknown"), false);
});
