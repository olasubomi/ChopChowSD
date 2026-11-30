"use strict";

// Isolated QA records. Fixed IDs allow repeatable setup without changing existing offers or stock.
const id = n => "cc48100000000000000000" + String(n).padStart(2, "0");
const region = "DURHAM_NC";
const products = [
  { item: id(1), store: id(11), inventory: id(21), name: "Test rice", store_name: "Test Pantry", price: 600, fee: 200 },
  { item: id(2), store: id(12), inventory: id(22), name: "Test plantains", store_name: "Test Produce", price: 400, fee: 300 }
];
const sample = { region, postal_code: "27701", items: products.map(p => ({ item: p.item, store: p.store, name: p.name, quantity: 1 })) };
function records(toId) {
  const rows = [];
  const put = (collection, doc) => rows.push({ collection, doc: { ...doc, checkout_sample: true } });
  for (const p of products) {
    const item = toId(p.item), store = toId(p.store), inventory = toId(p.inventory);
    put("items", { _id: item, item_name: p.name, item_type: "Product", item_available: true, item_status: [{ status: "Public" }], inventories: [inventory], store_available: [store], item_price: p.price / 100 });
    put("suppliers", { _id: store, store_name: p.store_name, status: "PUBLIC", currency: { name: "USD", symbol: "$" } });
    // Existing marketplace discovery reads legacy inventories. Checkout prices only the verified offer.
    put("inventories", { _id: inventory, item, storeId: [store], item_type: "Product", in_stock: true,
      quantityInStock: "100", meal_price: [{ store_id: store, currency: "USD", price: p.price / 100 }] });
    put("store_checkout_policies", { _id: store, store, region, owner_type: "THIRD_PARTY", pickup_enabled: true,
      delivery_postcodes: [sample.postal_code], delivery_cents: p.fee, delivery_tax_bps: 0 });
    put("store_inventories_v2", { _id: inventory, item, store, currency: "USD", price_cents: p.price,
      tax_bps: 500, unit_discount_cents: 0, stock_policy: "TRACKED", quantity_in_stock: 100, availability: "AVAILABLE",
      is_private: false, migration_status: "VERIFIED" });
  }
  return rows;
}
module.exports = { sample, records };
if (require.main === module) {
  const mongoose = require("mongoose");
  (async () => {
    const uri = process.env.MONGO_URI_DEV;
    if (process.env.STAGING_MODE !== "true" || new URL(uri).pathname !== "/chopchow_staging") throw new Error("A staging database is required");
    await mongoose.connect(uri);
    try {
      for (const { collection, doc } of records(x => new mongoose.Types.ObjectId(x))) {
        await mongoose.connection.collection(collection).updateOne({ _id: doc._id, checkout_sample: true },
          { $setOnInsert: doc }, { upsert: true });
      }
    } finally { await mongoose.disconnect(); }
  })().catch(() => { console.error("Staging checkout sample setup failed"); process.exitCode = 1; });
}
