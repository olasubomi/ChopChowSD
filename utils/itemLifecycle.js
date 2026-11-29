// The first status entry is the current lifecycle state (approval updates it in place).
const ITEM_STATUSES = Object.freeze(["Draft", "Private", "Pending", "Public", "Rejected"]);

function buildPublicItemSearch(name, query = {}) {
  const escaped = String(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Only supported search filters may be supplied by a caller.
  const type = typeof query.item_type === "string" &&
    ["Meal", "Product", "Utensil", "Other"].includes(query.item_type)
    ? { item_type: query.item_type } : {};
  return {
    "item_status.0.status": "Public",
    ...type,
    $or: [
      { ingredeints_in_item: { $elemMatch: { item_name: String(name) } } },
      { item_name: { $regex: escaped, $options: "i" } },
    ],
  };
}

function isCatalogAdmin(actor) {
  return Array.isArray(actor?.user_type) && actor.user_type.includes("admin");
}

function itemReadScope(actor, requestedUser) {
  if (isCatalogAdmin(actor)) return {};
  if (actor && typeof requestedUser === "string" && requestedUser === String(actor._id)) {
    return { user: actor._id };
  }
  return { "item_status.0.status": "Public" };
}

function canModerateItem(actor, status) {
  return isCatalogAdmin(actor) && ["Public", "Rejected", "Pending", "Draft", "Private"].includes(status);
}

module.exports = { ITEM_STATUSES, buildPublicItemSearch, isCatalogAdmin, itemReadScope, canModerateItem };
