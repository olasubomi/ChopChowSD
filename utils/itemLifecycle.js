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

module.exports = { ITEM_STATUSES, buildPublicItemSearch };
