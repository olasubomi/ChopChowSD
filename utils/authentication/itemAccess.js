const verifyAuthentication = require("./2.verifyTokenAuthenticator");
const { User } = require("../../db/dbMongo/config/db_buildSchema");
const { canModerateItem } = require("../itemLifecycle");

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

module.exports = { optionalItemActor, requireItemActor, requireCatalogModerator };
