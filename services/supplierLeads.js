"use strict";
const { shippingOverview } = require("./shippingOverview");
const fields = ["supplier", "product", "platform", "email", "url"];
const normalize = value => value.replace(/\s+/g, " ").toLowerCase();
const invalid = () => { throw new TypeError("Invalid supplier lead list"); };

function validateList(body) {
  if (!body || !Number.isSafeInteger(body.revision) || body.revision < 0 ||
      body.revision >= Number.MAX_SAFE_INTEGER || !Array.isArray(body.leads) ||
      body.leads.length > 500 || Object.keys(body).length !== 2) invalid();
  const seen = new Set();
  const leads = body.leads.map(row => {
    if (!row || typeof row !== "object" || Array.isArray(row) ||
        Object.keys(row).some(key => !fields.includes(key))) invalid();
    const lead = {};
    for (const key of fields) {
      const value = Object.hasOwn(row, key) ? row[key] : "";
      if (typeof value !== "string" || value.length > 2000 || /[\x00-\x1f]/.test(value)) invalid();
      lead[key] = value.trim();
    }
    const { supplier, product, platform, email, url } = lead;
    if (!supplier || !product || normalize(product) === "product missing") invalid();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) invalid();
    if (url) {
      const parsed = new URL(url);
      if (parsed.protocol !== "https:" || parsed.username || parsed.password) invalid();
    }
    const identity = JSON.stringify([supplier, product, platform].map(normalize));
    if (seen.has(identity)) invalid();
    seen.add(identity);
    return lead;
  });
  if (Buffer.byteLength(JSON.stringify(leads)) > 1024 * 1024) invalid();
  return { leads, revision: body.revision };
}

const storageEnabled = () => process.env.SHIPPING_LEAD_STORAGE_ENABLED === "true";
async function directory(req, res) {
  res.set("Cache-Control", "private, no-store");
  if (!storageEnabled()) return res.status(404).json({ message: "Directory storage is disabled." });
  const store = req.params.storeId.toLowerCase();
  const actor = req.storeActor;
  const conflict = () => res.status(409).json({ message: "The saved list has changed." });
  try {
    const overview = await shippingOverview({
      store, actor, owner: req.storeAccess.owner, pilot: process.env.SHIPPING_OVERVIEW_STORE_ID
    });
    if (!overview) return res.status(403).json({ message: "Directory access denied." });
    const List = require("../model/supplierLeadList");
    if (req.method !== "PUT") {
      const list = await List.findById(store).select("revision leads -_id").lean();
      return res.json(list || { revision: 0, leads: [] });
    }
    let input;
    try { input = validateList(req.body); }
    catch { return res.status(400).json({ message: "Review the supplier fields, duplicates and list size." }); }
    // Revision zero is create-only. A competing first save hits the unique store ID.
    const { revision, leads } = input;
    const saved = await List.findOneAndUpdate({ _id: store, revision },
      { $set: { leads, updated_by: actor, revision: revision + 1 } },
      { new: true, upsert: revision === 0, runValidators: true }
    ).select("revision -_id").lean();
    return saved ? res.json(saved) : conflict();
  } catch (error) {
    if (error.code === 11000) return conflict();
    return res.status(500).json({ message: "Supplier directory unavailable." });
  }
}
module.exports = { directory, validateList, storageEnabled };
