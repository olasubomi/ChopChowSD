"use strict";
const mongoose = require("mongoose");
const { Schema } = mongoose;

// Private research, independent of storefronts, inventory and vendor approval.
const lead = new Schema({
  supplier: { type: String, required: true },
  product: { type: String, required: true },
  platform: String, email: String, url: String
}, { _id: false, strict: "throw" });
const list = new Schema({
  _id: { type: Schema.Types.ObjectId, ref: "Supplier" },
  revision: { type: Number, required: true },
  leads: [lead],
  updated_by: { type: Schema.Types.ObjectId, ref: "User", required: true }
}, {
  collection: "supplier_lead_lists", timestamps: true,
  autoCreate: false, autoIndex: false, strict: "throw"
});
module.exports = mongoose.model("SupplierLeadList", list);
