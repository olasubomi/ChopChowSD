"use strict";

const { User, Supplier } = require("../../db/dbMongo/config/db_buildSchema");
const { validateToken } = require("../../repository/user");
const { Types } = require("mongoose");

const validId = value => typeof value === "string" && /^[a-f\d]{24}$/i.test(value);
const listingFields = new Set([
  "store_name", "description", "supplier_address", "hours", "currency",
  "email", "phone_number", "profile_picture", "background_picture"
]);
const objectFields = ["supplier_address", "hours", "currency"];
const profileFormFields = [
  "store_owner", "intro", "profile_picture_name", "profile_picture_data",
  "background_picture_name", "background_picture_data"
];

async function signedActor(req) {
  const header = req.get("x-access-token") || req.get("authorization");
  if (!header) return null;
  const token = header.startsWith("Bearer ") ? header.slice(7) : header;
  try {
    const { id } = await validateToken(token);
    return validId(id) ? id.toLowerCase() : null;
  } catch {
    return null;
  }
}

async function verifiedActor(req) {
  const actor = await signedActor(req);
  return actor && await User.exists({ _id: actor, isVerified: true }) ? actor : null;
}

async function requireVerifiedActor(req, res, next) {
  res.set("Cache-Control", "no-store");
  try {
    const actor = await signedActor(req);
    if (!actor) return res.status(401).json({ message: "Sign in required." });
    if (!await User.exists({ _id: actor, isVerified: true })) {
      return res.status(403).json({ message: "Verified account required." });
    }
    req.storeActor = actor;
    next();
  } catch (error) {
    next(error);
  }
}

async function requireStoreModerator(req, res, next) {
  try {
    // The legacy platform flag is stored in MongoDB but is not a User schema path.
    const admin = await User.collection.findOne({
      _id: new Types.ObjectId(req.storeActor), isVerified: true, super_app_admin: true
    }, { projection: { isVerified: 1, super_app_admin: 1 } });
    if (admin?.isVerified !== true || admin?.super_app_admin !== true) {
      return res.status(403).json({ message: "Platform administrator access required." });
    }
    next();
  } catch (error) {
    next(error);
  }
}

function managedBy(actor) {
  return { $or: [{ store_owner: actor }, { store_sub_admins: actor }] };
}

function profileScope(storeId, actor, ownerOnly = false) {
  return { _id: storeId, ...(ownerOnly ? { store_owner: actor } : managedBy(actor)) };
}

async function storeAccess(storeId, actor) {
  const store = await Supplier.findOne(profileScope(storeId, actor)).select("store_owner").lean();
  if (!store) return null;
  const owner = String(store.store_owner ?? "");
  const isOwner = owner === actor;
  return { owner, canEditProfile: true, canManageStaff: isOwner, canEditCurrency: isOwner };
}

function requireStoreAccess(ownerOnly = false) {
  return async (req, res, next) => {
    try {
      if (!validId(req.params.storeId)) return res.status(400).json({ message: "Invalid store." });
      const access = await storeAccess(req.params.storeId, req.storeActor);
      if (!access || (ownerOnly && !access.canManageStaff)) {
        return res.status(403).json({ message: ownerOnly ? "Store owner access required." : "Store management access required." });
      }
      req.storeAccess = access;
      next();
    } catch (error) {
      next(error);
    }
  };
}

function requireSelf(req, res, next) {
  if (!validId(req.params.userId) || req.params.userId.toLowerCase() !== req.storeActor) {
    return res.status(403).json({ message: "Account access required." });
  }
  next();
}

function listingBody(body, legacyFields) {
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).some(key => !listingFields.has(key) && !legacyFields.includes(key))) {
    throw new Error("Unsupported store fields.");
  }
  const listing = Object.fromEntries(Object.entries(body).filter(([key]) => listingFields.has(key)));
  for (const field of objectFields) {
    if (!Object.hasOwn(listing, field)) continue;
    try {
      const value = typeof listing[field] === "string" ? JSON.parse(listing[field]) : listing[field];
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
      listing[field] = value;
    } catch {
      throw new Error("Invalid " + field.replaceAll("_", " ") + ".");
    }
  }
  return listing;
}

function restrictStoreUpdate(req, res, next) {
  if (Object.keys(req.query ?? {}).length) return res.status(400).json({ message: "Unsupported store update query." });
  if (Object.hasOwn(req.body ?? {}, "store_owner") && req.body.store_owner !== req.storeAccess.owner) {
    return res.status(403).json({ message: "Store ownership cannot be changed here." });
  }
  if (Object.hasOwn(req.body ?? {}, "currency") && !req.storeAccess.canEditCurrency) {
    return res.status(403).json({ message: "Only the store owner can change currency." });
  }
  try {
    // The older management form echoes the current owner. Drop that field
    // without letting it affect the persisted store.
    const listing = listingBody(req.body, profileFormFields);
    if (!Object.hasOwn(listing, "description") && typeof req.body.intro === "string") {
      listing.description = req.body.intro;
    }
    req.body = listing;
  } catch (error) {
    return res.status(400).json({ message: error.message });
  }
  next();
}

function restrictStoreCreate(req, res, next) {
  const body = req.body ?? {};
  for (const key of ["store_owner", "store_admin"]) {
    if (Object.hasOwn(body, key) && body[key] !== req.storeActor) {
      return res.status(403).json({ message: "Cannot assign another store account." });
    }
  }
  if (body.store_owner && body.store_admin) return res.status(400).json({ message: "Choose to open or suggest a store." });
  try {
    const listing = listingBody(body, ["store_owner", "store_admin"]);
    if (typeof listing.store_name !== "string" || !listing.store_name.trim()) {
      return res.status(400).json({ message: "Enter the store name." });
    }
    // The legacy marketplace form uses store_admin to indicate a suggestion.
    // A suggestion creates a pending listing and grants no store access.
    req.body = { ...listing, ...(body.store_admin ? {} : { store_owner: req.storeActor }), status: "PENDING" };
  } catch (error) {
    return res.status(400).json({ message: error.message });
  }
  next();
}

module.exports = {
  validId, verifiedActor, requireVerifiedActor, requireStoreModerator, managedBy, profileScope,
  storeAccess, requireStoreAccess, requireSelf, restrictStoreUpdate, restrictStoreCreate
};
