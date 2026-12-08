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
const editable = new Set(["store_name","description","supplier_address","hours","currency","email","profile_picture","background_picture"]);
function restrictStoreUpdate(req,res,next) {
  if (Object.keys(req.query || {}).length || Object.keys(req.body || {}).some(key => !editable.has(key))) return res.status(400).json({message:"Unsupported store update fields."});
  next();
}
module.exports = {requireVerifiedActor,requireStoreOwner,restrictStoreUpdate};
