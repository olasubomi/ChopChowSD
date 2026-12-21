"use strict";
const { Supplier, User } = require("../db/dbMongo/config/db_buildSchema");
const { StoreCheckoutPolicy } = require("../model/supplierOrder");
const validId = id => typeof id === "string" && /^[a-f0-9]{24}$/.test(id);

// An explicit choice, including both switches off, supersedes legacy access.
// Derive owner access from current membership on every request. Never persist an
// inherited grant that would follow an owner after a store transfer.
async function assignedStores(actor, capability, store, session = null) {
  if (!actor || !["inventory", "fulfillment"].includes(capability)) return [];
  const user = await User.findOne({ _id: actor, isVerified: true }).session(session).select("user_type").lean();
  if (!user) return [];
  const rules = [{ order_managers: actor, "supplier_access.user": { $ne: actor } }];
  if ([user.user_type].flat().includes("supplier")) {
    const membership = await Supplier.find({
      ...(store && { _id: store }), $or: [{ store_owner: actor }, { store_sub_admins: actor }]
    }).session(session).select("store_owner").lean();
    const owned = membership.filter(row => String(row.store_owner) === String(actor));
    rules.push({ store: { $in: owned.map(row => row._id) } },
      { store: { $in: membership.map(row => row._id) },
        supplier_access: { $elemMatch: { user: actor, [capability]: true } } });
  }
  return StoreCheckoutPolicy.distinct("store", { ...(store && { store }), $or: rules }).session(session);
}

async function permissions(req, res) {
  res.set("Cache-Control", "private, no-store");
  const fail = (status, message) => res.status(status).json({ message });
  const store = req.params.storeId;
  if (!validId(store)) return fail(400, "Invalid store.");
  try {
    const record = await Supplier.findById(store).select("store_owner store_sub_admins").lean();
    if (!record) return fail(404, "Store unavailable.");
    const policy = await StoreCheckoutPolicy.findOne({ store })
      .select("order_managers supplier_access access_revision").lean();
    if (!policy) return req.method === "GET" ? res.json({ configured: false }) :
      fail(409, "Checkout setup is required.");
    const revision = policy.access_revision ?? 0;
    const overrides = policy.supplier_access || [];
    const members = new Set([record.store_owner, ...(record.store_sub_admins || [])].filter(Boolean).map(String));
    const legacy = new Set((policy.order_managers || []).map(String));
    const ids = new Set([...members, ...legacy, ...overrides.map(row => String(row.user))]);
    const users = await User.find({ _id: { $in: [...ids] } })
      .select("first_name last_name email isVerified user_type").lean();
    const profiles = new Map(users.map(user => [String(user._id), user]));
    const choices = new Map(overrides.map(row => [String(row.user), row]));
    const accounts = [];
    for (const id of ids) {
      const profile = profiles.get(id);
      const member = members.has(id) && profile?.isVerified === true &&
        [profile.user_type].flat().includes("supplier");
      const inherited = member && id === String(record.store_owner);
      const eligible = member && !inherited && id !== String(req.storeActor);
      const choice = choices.get(id);
      // Show saved switches even after staff removal so admins can clear them.
      const inactive = !!choice && !member;
      const inventory = inherited || (choice ? choice.inventory === true : legacy.has(id));
      const fulfillment = inherited || (choice ? choice.fulfillment === true : legacy.has(id));
      if (!eligible && !inventory && !fulfillment) continue;
      accounts.push({ id, inherited, inactive, eligible, inventory, fulfillment,
        name: [profile?.first_name, profile?.last_name].filter(Boolean).join(" ") || "Account",
        email: profile?.email || "", owner: id === String(record.store_owner) });
    }
    if (req.method === "GET") return res.json({ configured: true, revision, accounts });
    const { user, inventory, fulfillment, reason, revision: expected } = req.body || {};
    if (!validId(user) || typeof inventory !== "boolean" || typeof fulfillment !== "boolean" ||
        typeof reason !== "string" || !reason.trim() || reason.length > 240 ||
        !Number.isSafeInteger(expected) || expected < 0 || Object.keys(req.body).length !== 5)
      return fail(400, "Check the user, permissions and change reason.");
    const stale = () => fail(409, "Permissions changed. Reload and review before saving.");
    if (expected !== revision) return stale();
    const current = accounts.find(account => account.id === user);
    if (current?.inherited) return fail(403, "Verified owners manage inventory and fulfillment automatically.");
    if (!current || (!current.eligible && ((inventory && !current.inventory) || (fulfillment && !current.fulfillment))))
      return fail(403, "Only verified supplier members can receive access. Self-grants are disabled.");
    const before = { inventory: current.inventory, fulfillment: current.fulfillment };
    if (inventory === before.inventory && fulfillment === before.fulfillment)
      return fail(400, "Choose a change first.");
    const after = { inventory, fulfillment };
    const result = await StoreCheckoutPolicy.updateOne({
      _id: policy._id, store, access_revision: policy.access_revision ?? { $exists: false }
    }, {
      $set: { supplier_access: [...overrides.filter(row => String(row.user) !== user), { user, ...after }] },
      $inc: { access_revision: 1 },
      $push: { access_history: { user, actor: req.storeActor, at: new Date(), reason: reason.trim(), before, after } }
    }, { runValidators: true });
    if (result.modifiedCount !== 1) return stale();
    return res.json({ revision: revision + 1 });
  } catch {
    return fail(503, "Supplier permissions are unavailable. Reload before retrying.");
  }
}
module.exports = { assignedStores, permissions };
