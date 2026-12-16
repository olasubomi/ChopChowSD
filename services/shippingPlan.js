"use strict";
const { StoreCheckoutPolicy } = require("../model/supplierOrder");
const { StoreInventoryV2 } = require("../model/storeInventoryV2");
const { shippingOverview } = require("./shippingOverview");
const { digest } = require("./checkoutQuote");
const sample = { id: "sample", name: "Sample utensil · simulation only", price: 1499, discount: 0 };
const integer = (n, max = 99999999, min = 0) => Number.isSafeInteger(n) && n >= min && n <= max;
const label = s => typeof s === "string" && s.trim() && s.length <= 100 && !/[\x00-\x1f]/.test(s);

function preview(input, offers, leads) {
  const { inventory, source, lead, sku, pack, unit, cost, quantity, freight, handling,
    processing, fee, threshold, tax, destinations, preparation, transit } = input || {};
  const offer = offers.find(o => o.id === inventory);
  const price = inventory === "sample" && input?.samplePrice !== undefined ? input.samplePrice : offer?.price;
  const vendor = leads.find(l => l.id === lead);
  if (!offer || !["WAREHOUSE","SUPPLIER_DIRECT"].includes(source) ||
      (source === "SUPPLIER_DIRECT" ? !vendor : lead !== "") ||
      !label(sku) || !label(unit) || !integer(pack,10000,1) || !integer(quantity,1000,1) ||
      ![cost,freight,handling,processing,fee,price,offer.discount].every(n => integer(n)) ||
      price <= offer.discount || !(threshold === null || integer(threshold,99999999,1)) ||
      !integer(tax,10000) || !integer(preparation,365) || !integer(transit,365,1) ||
      !Array.isArray(destinations) || !destinations.length || destinations.length > 100 ||
      destinations.some(d => typeof d !== "string" || !/^[A-Z]{2}-[0-9]{5}$/.test(d)) ||
      new Set(destinations).size !== destinations.length) return null;
  const merchandise = (price - offer.discount) * quantity;
  const shipping = threshold !== null && merchandise >= threshold ? 0 : fee;
  const revenue = merchandise + shipping;
  const contribution = revenue - cost * quantity - freight - handling - processing;
  const plan = { inventory, source, lead, sku: sku.trim(), pack, unit: unit.trim(), cost, quantity,
    freight, handling, processing, fee, threshold, tax, destinations, preparation, transit };
  if (inventory === "sample" && input.samplePrice !== undefined) plan.samplePrice = price;
  return { plan, merchandise, shipping, shippingTax: Math.round(shipping * tax / 10000),
    contribution, margin: Math.round(contribution * 10000 / revenue), days: preparation + transit };
}

async function planner(req, res) {
  res.set("Cache-Control", "private, no-store");
  const store = req.params.storeId.toLowerCase();
  const actor = req.storeActor;
  const fail = (status, message) => res.status(status).json({ message });
  if (process.env.STAGING_MODE !== "true" || process.env.SHIPPING_LEAD_STORAGE_ENABLED !== "true" ||
      store !== process.env.SHIPPING_OVERVIEW_STORE_ID || actor !== req.storeAccess.owner)
    return fail(403, "Planning unavailable.");
  try {
    const overview = await shippingOverview({ store, actor, owner: req.storeAccess.owner, pilot: store });
    if (!overview) return fail(403, "Planning unavailable.");
    const policy = await StoreCheckoutPolicy.findOne({ store, owner_type:"CHOP_CHOW" }).select("shipping_draft").lean();
    if (!policy) return fail(409, "Set up a first-party checkout policy first.");
    const list = await require("../model/supplierLeadList").findById(store).select("leads").lean();
    const leads = (list?.leads || []).map(l => ({
      id: digest([store,l.supplier,l.product,l.platform,l.url]), name: l.supplier + " · " + l.product
    }));
    leads.unshift({ id:"sample", name:"Sample vendor · simulation only" });
    const rows = await StoreInventoryV2.find({ store, currency:"USD", migration_status:"VERIFIED",
      is_private:false }).populate("item","item_name item_type").lean();
    const offers = [sample, ...rows.filter(r => r.item && integer(r.price_cents)).map(r => ({
      id:String(r._id), itemId:String(r.item._id), type:r.item.item_type,
      name:r.item.item_name, price:r.price_cents, discount:r.unit_discount_cents ?? 0
    }))];
    const revision = policy.shipping_draft?.revision ?? 0;
    const editable = process.env.SHIPPING_DRAFT_EDITS_ENABLED === "true";
    if (req.method === "GET") return res.json({ offers, leads, revision, editable, draft:policy.shipping_draft?.plan });
    const result = preview(req.body?.plan, offers, leads);
    if (!result) return fail(400, "Check the selected offer, source, costs and destinations.");
    if (req.method === "POST") return res.json(result);
    if (!editable) return fail(403, "Saving is disabled.");
    const conflict = () => fail(409, "Draft changed. Reload before saving.");
    if (req.body.revision !== revision) return conflict();
    const next = { plan:result.plan, revision:revision+1, actor, at:new Date() };
    const update = await StoreCheckoutPolicy.updateOne({ _id:policy._id, store, owner_type:"CHOP_CHOW",
      "shipping_draft.revision": revision || { $exists:false } },
      { $set:{ shipping_draft:next }, $push:{ shipping_draft_history:next } });
    if (!update.modifiedCount) return conflict();
    return res.json({ ...result, revision:next.revision });
  } catch {
    return fail(503, "Shipping planner unavailable.");
  }
}
module.exports = { preview, planner, sample };
