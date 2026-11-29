const verifyAuthentication = require("./2.verifyTokenAuthenticator");
const { User } = require("../../db/dbMongo/config/db_buildSchema");
const { canModerateItem, isCatalogAdmin } = require("../itemLifecycle");
const { Item } = require("../../model/item");
const { isValidObjectId } = require("mongoose");

function loadActor(req, res, next) {
  if (!req.decoded?.id) return res.status(401).json({ message: "Authentication required" });
  User.findById(req.decoded.id).select("_id user_type").lean()
    .then(actor => {
      if (!actor) return res.status(401).json({ message: "Authentication required" });
      req.itemActor = actor;
      next();
    }).catch(next);
}

function optionalItemActor(req, res, next) {
  if (!req.headers.authorization && !req.headers["x-access-token"]) return next();
  return verifyAuthentication(req, res, () => loadActor(req, res, next));
}

function requireItemActor(req, res, next) {
  if (!req.headers.authorization && !req.headers["x-access-token"]) {
    return res.status(401).json({ message: "Authentication required" });
  }
  return verifyAuthentication(req, res, () => loadActor(req, res, next));
}

function requireCatalogModerator(req, res, next) {
  if (!canModerateItem(req.itemActor, req.body?.status)) {
    return res.status(403).json({ message: "Catalog moderation not permitted" });
  }
  next();
}

async function authorizeItemEdit(req, res, next) {
  if (req.query.action !== undefined && !["create", "update"].includes(req.query.action)) {
    return res.status(400).json({ message: "Invalid item action" });
  }
  if (req.query.action !== "update") return next();
  if (typeof req.query._id !== "string" || !isValidObjectId(req.query._id)) {
    return res.status(400).json({ message: "Invalid item ID" });
  }
  try {
    const item = await Item.findById(req.query._id).select("user item_status").lean();
    if (!item || String(item.user) !== String(req.itemActor._id)) {
      return res.status(404).json({ message: "Item not found" });
    }
    const status = item.item_status?.[0]?.status;
    if (!["Draft", "Private", "Rejected"].includes(status)) {
      return res.status(409).json({ message: "This item requires revision review before editing" });
    }
    req.itemEditFilter = { _id: item._id, user: req.itemActor._id, "item_status.0.status": status };
    next();
  } catch (error) { next(error); }
}

function authorizeItemDelete(req, res, next) {
  if (!isValidObjectId(req.params.itemId)) return res.status(400).json({ message: "Invalid item ID" });
  req.itemDeleteScope = isCatalogAdmin(req.itemActor) ? {} : {
    user: req.itemActor._id,
    "item_status.0.status": { $in: ["Draft", "Private", "Rejected"] }
  };
  next();
}

module.exports = { optionalItemActor, requireItemActor, requireCatalogModerator, authorizeItemEdit, authorizeItemDelete };
