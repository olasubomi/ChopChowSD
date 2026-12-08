"use strict";
const verify = require("../authentication/2.verifyTokenAuthenticator");
const { User, Supplier } = require("../../db/dbMongo/config/db_buildSchema");
const validId = value => typeof value === "string" && /^[a-f\d]{24}$/i.test(value);
function requireVerifiedActor(req,res,next) {
  if (!req.headers.authorization && !req.headers["x-access-token"]) return res.status(401).json({message:"Sign in required."});
  return verify(req,res,async () => {
    try {
      const actor = req.decoded?.id;
      if (!validId(actor)) return res.status(401).json({message:"Invalid account."});
      if (!await User.exists({_id:actor,isVerified:true})) return res.status(403).json({message:"Verified account required."});
      req.storeActor = actor;
      next();
    } catch (error) { next(error); }
  });
}
async function requireStoreOwner(req,res,next) {
  try {
    if (!validId(req.params.storeId)) return res.status(400).json({message:"Invalid store."});
    if (!await Supplier.exists({_id:req.params.storeId,store_owner:req.storeActor})) return res.status(403).json({message:"Store owner access required."});
    next();
  } catch (error) { next(error); }
}
const editable = new Set(["store_name","description","supplier_address","hours","currency","email","phone_number","profile_picture","background_picture"]);
function restrictStoreUpdate(req,res,next) {
  if (Object.keys(req.query || {}).length || Object.keys(req.body || {}).some(key => !editable.has(key))) return res.status(400).json({message:"Unsupported store update fields."});
  next();
}
function requireSelf(req,res,next) {
  if (!validId(req.params.userId) || req.params.userId.toLowerCase() !== req.storeActor.toLowerCase()) return res.status(403).json({message:"Account access required."});
  next();
}
function restrictStoreCreate(req,res,next) {
  const body = req.body || {};
  if (Object.keys(body).some(key => !editable.has(key) && key !== "store_owner")) return res.status(400).json({message:"Unsupported store creation fields."});
  if (body.store_owner && body.store_owner !== req.storeActor) return res.status(403).json({message:"Cannot assign another store owner."});
  req.body = {...body,store_owner:req.storeActor,status:"PENDING"};
  next();
}
function blockUnsafeDeletion(req,res) {
  return res.status(409).json({message:"Store deletion requires a dependency review."});
}
module.exports = {requireVerifiedActor,requireStoreOwner,restrictStoreUpdate,requireSelf,restrictStoreCreate,blockUnsafeDeletion};
