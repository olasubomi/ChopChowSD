"use strict";
const { assignedStores } = require("./supplierPermissions");

const { Supplier } = require("../db/dbMongo/config/db_buildSchema");
const { Item } = require("../model/item");
const { StoreInventoryV2 } = require("../model/storeInventoryV2");
const { reject } = require("./checkoutQuote");
const { isPurchasableInventory, isPurchasableItem, isPurchasableStore } = require("./inventoryAvailability");

const fields = ["currency", "price_cents", "tax_bps", "stock_policy", "quantity_in_stock", "availability"];
const itemFields = "item_name item_status item_type";

function reference(value) {
  if (typeof value !== "string" || !/^[a-f\d]{24}$/i.test(value)) reject(400, "Choose a valid store, item or offer.");
  return value;
}

function revisionOf(offer) {
  // Older offers were created before revision tracking.
  return offer.revision ?? 0;
}

function represent(offer, item) {
  return {
    id: String(offer._id),
    item: String(offer.item),
    item_name: item?.item_name ?? "",
    item_type: item?.item_type ?? null,
    store: String(offer.store),
    currency: offer.currency ?? null,
    price_cents: offer.price_cents ?? null,
    tax_bps: offer.tax_bps ?? null,
    stock_policy: offer.stock_policy,
    quantity_in_stock: offer.quantity_in_stock ?? null,
    availability: offer.availability,
    stock_review_required: !!offer.stock_review_required,
    revision: revisionOf(offer)
  };
}

function validateBody(body, allowed) {
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).some(key => !allowed.includes(key))) {
    reject(400, "The inventory request contains unsupported fields.");
  }
}

function offerValues(input, previous = {}) {
  const values = Object.fromEntries(fields.map(key => [key, Object.hasOwn(input, key) ? input[key] : previous[key]]));
  const { currency, price_cents, tax_bps, stock_policy, quantity_in_stock, availability } = values;
  if (currency !== "USD" || !Number.isSafeInteger(price_cents) || price_cents < 0 ||
      !Number.isSafeInteger(tax_bps) || tax_bps < 0 || tax_bps > 10000) {
    reject(400, "Enter a USD price in cents and a valid tax rate.");
  }
  if (!["TRACKED", "MADE_TO_ORDER"].includes(stock_policy) ||
      (stock_policy === "TRACKED" ? !Number.isSafeInteger(quantity_in_stock) || quantity_in_stock < 0 : quantity_in_stock != null)) {
    reject(400, "Enter available units for tracked stock or leave quantity empty for made-to-order stock.");
  }
  if (previous.stock_policy && previous.stock_policy !== "UNCONFIRMED" && previous.stock_policy !== stock_policy) {
    reject(409, "A confirmed stock policy cannot change on an existing offer.");
  }
  if (!["AVAILABLE", "UNAVAILABLE"].includes(availability)) reject(400, "Choose whether the offer is available.");
  return { ...values, quantity_in_stock: quantity_in_stock ?? null, migration_status: "VERIFIED",
    is_private: previous.is_private ?? false };
}

async function managedStores(actor) {
  const ids = await assignedStores(actor, "inventory");
  const stores = await Supplier.find({ _id: { $in: ids } }).select("store_name").sort("store_name _id").lean();
  return stores.map(store => ({ id: String(store._id), name: store.store_name }));
}

async function managedStore(actor, id) {
  const store = reference(id);
  if (!(await assignedStores(actor, "inventory", store)).length) reject(403, "This store is not assigned to you.");
  const record = await Supplier.findById(store).select("store_name status currency").lean();
  if (!record) reject(404, "Store not found.");
  return record;
}

// Use the same eligibility check as offer creation. Never return status history or supplier details.
async function inventoryCatalog(after, grocery = false) {
  const limit = 250;
  const filter = { "item_status.status": /^public$/i };
  if (after !== undefined) filter._id = { $gt: reference(after) };
  const rows = await Item.find(filter).select(itemFields + " itemImage0" + (grocery ? " item_price" : "")).sort({ _id: 1 }).limit(limit + 1).lean();
  const items = rows.slice(0, limit).filter(row => isPurchasableItem(row) ||
    (grocery && row.item_type === "Other" && row.item_name && row.item_status?.at(-1)?.status?.toLowerCase() === "public")
  ).map(row => ({
    id: String(row._id), name: row.item_name, type: row.item_type,
    ...(grocery && Number.isFinite(row.item_price) && row.item_price > 0 ? { catalogPrice: row.item_price } : {}),
    ...(/^https:\/\/res\.cloudinary\.com\/[\w-]+\/image\/upload\/[^?#]+$/.test(row.itemImage0)
      ? { image: row.itemImage0 } : {})
  }));
  return { items, next: rows.length > limit ? String(rows[limit - 1]._id) : null };
}

async function inventoryOffers(store) {
  const offers = await StoreInventoryV2.find({ store: store._id }).sort("availability -updatedAt _id").lean();
  const items = await Item.find({ _id: { $in: offers.map(offer => offer.item) } }).select("item_name item_type").lean();
  const byId = new Map(items.map(item => [String(item._id), item]));
  return offers.map(offer => represent(offer, byId.get(String(offer.item))));
}

async function validateOffer(store, offer) {
  const item = await Item.findById(offer.item).select(itemFields).lean();
  if (!isPurchasableItem(item)) reject(409, "Choose a public catalog item that can be sold.");
  if (!isPurchasableStore(store)) reject(409, "The store must be public and use USD before it can sell this offer.");
  if (offer.availability === "AVAILABLE") {
    const discount = offer.unit_discount_cents ?? 0;
    if (!Number.isSafeInteger(discount) || discount < 0 || discount > offer.price_cents) {
      reject(409, "The price must cover the existing per-unit discount. Raise the price or unlist this offer.");
    }
    if (offer.is_private !== false || !isPurchasableInventory(offer).ok) {
      reject(409, "The offer cannot be listed. Check available stock and offer visibility.");
    }
  }
  return item;
}

async function createOffer(store, body) {
  validateBody(body, ["item", ...fields]);
  const values = { ...offerValues(body), item: reference(body.item), store: store._id };
  const item = await validateOffer(store, values);
  const offer = await StoreInventoryV2.create(values);
  return represent(offer, item);
}

async function changeOffer(store, id, body, unlist = false) {
  validateBody(body, unlist ? ["revision"] : ["revision", "confirm_stock", ...fields]);
  const { revision } = body;
  if (!Number.isSafeInteger(revision) || revision < 0) reject(400, "Reload the offer before saving changes.");
  const identity = { _id: reference(id), store: store._id };
  const existing = await StoreInventoryV2.findOne(identity).lean();
  if (!existing) reject(404, "Offer not found in this store.");
  if (revision !== revisionOf(existing)) reject(409, "The offer changed. Reload it before saving.");
  const values = unlist ? { availability: "UNAVAILABLE" } : offerValues(body, existing);
  if (existing.stock_review_required && values.availability === "AVAILABLE") {
    if (existing.pending_stockouts > 0) reject(409, "Wait for the pickup refund before relisting.");
    if (body.confirm_stock !== true || (existing.stock_policy === "TRACKED" && !Number.isSafeInteger(body.quantity_in_stock))) {
      reject(409, "Confirm the physical stock before relisting.");
    }
    values.stock_review_required = false;
  }
  const item = unlist ?
    await Item.findById(existing.item).select("item_name item_type").lean() :
    await validateOffer(store, { ...existing, ...values });
  const expected = revision === 0 ? { $or: [{ revision: 0 }, { revision: { $exists: false } }] } : { revision };
  // Stock reservations and releases increment this same revision.
  const updated = await StoreInventoryV2.findOneAndUpdate({ ...identity, ...expected },
    { $set: values, $inc: { revision: 1 } }, { new: true, runValidators: true }).lean();
  if (!updated) reject(409, "The offer changed. Reload it before saving.");
  return represent(updated, item);
}

module.exports = { managedStores, managedStore, inventoryCatalog, inventoryOffers, createOffer, changeOffer };
