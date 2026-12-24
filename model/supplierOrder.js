"use strict";

const mongoose = require("mongoose");
const { isCheckoutRegion } = require("../utils/checkoutRegion");
const { Schema } = mongoose;
const id = { type: Schema.Types.ObjectId, required: true };
const cents = { type: Number, required: true, min: 0, validate: Number.isSafeInteger };

const lineSchema = new Schema({
  inventory: { ...id, ref: "StoreInventoryV2" }, item: { ...id, ref: "Item" },
  item_name: { type: String, required: true }, item_type: { type: String, enum: ["Meal", "Product", "Utensil"], required: true },
  quantity: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
  unit_price_cents: cents, subtotal_cents: cents, discount_cents: cents, tax_cents: cents,
  tracked: { type: Boolean, required: true }
}, { _id: false });

const supplierQuoteSchema = new Schema({
  store: { ...id, ref: "Supplier" }, store_name: { type: String, required: true },
  owner_type: { type: String, enum: ["CHOP_CHOW", "THIRD_PARTY"], required: true },
  shipping_source: { type: String, enum: ["SUPPLIER_DIRECT", "WAREHOUSE"] },
  fulfillment_region: { type: String, validate: isCheckoutRegion, required: true },
  currency: { type: String, enum: ["USD"], required: true },
  line_items: { type: [lineSchema], required: true },
  subtotal_cents: cents, discount_cents: cents, tax_cents: cents, delivery_cents: cents, total_cents: cents
}, { _id: false });

const supplierOrderSchema = new Schema({
  checkout: { ...id, ref: "CheckoutGroup", immutable: true },
  customer: { ...id, ref: "User", immutable: true },
  store: { ...id, ref: "Supplier", immutable: true },
  quote: { type: supplierQuoteSchema, required: true, immutable: true },
  status: { type: String, required: true, default: "AWAITING_ACCEPTANCE" },
  tracking: { type: new Schema({ carrier: String, number: String }, { _id: false }) },
  unavailable_inventory: {type: [Schema.Types.ObjectId], default: undefined},
  cancellation_reason: { type: String, enum: ["CUSTOMER", "SUPPLIER_UNAVAILABLE"] },
  refund_approved_by: { type: Schema.Types.ObjectId, ref: "User" },
  refund_approved_at: Date,
  refund_reference: { type: String, select: false },
  refund_cents: { type: Number, min: 0, validate: Number.isSafeInteger },
  status_history: { type: [new Schema({
    status: { type: String, required: true },
    // Older provider confirmations predate source. Require the full audit trail
    // before accepting an actorless event, including the private reference.
    source: { type: String, enum: ["STRIPE"], validate() {
      return this.status === "REFUNDED" && !this.changed_by;
    } },
    changed_by: { ...id, ref: "User", required() {
      const order = this.ownerDocument();
      return !(this.status === "REFUNDED" && order.status === "REFUNDED" &&
        order.cancellation_reason && order.refund_approved_by && order.refund_approved_at &&
        /^re_[A-Za-z0-9]+$/.test(order.refund_reference || "") &&
        order.refund_cents > 0 && order.refund_cents === order.quote?.total_cents);
    } },
    changed_at: { type: Date, required: true }
  }, { _id: false })], default: undefined },
  delivery_batch: { type: Schema.Types.ObjectId }
}, { timestamps: true, collection: "supplier_orders" });
supplierOrderSchema.index({ checkout: 1, store: 1 }, { unique: true });
supplierOrderSchema.index({ store: 1, _id: -1 });
supplierOrderSchema.pre("validate", function (next) {
  if (this.store && this.quote && !this.store.equals(this.quote.store)) {
    this.invalidate("store", "Supplier must match the quoted store");
  }
  next();
});

const policySchema = new Schema({
  store: { ...id, ref: "Supplier", unique: true }, region: { type: String, validate: isCheckoutRegion, required: true },
  owner_type: { type: String, required: true, enum: ["CHOP_CHOW", "THIRD_PARTY"] },
  // Fulfillment access is assigned on the server-controlled checkout policy.
  shipping_draft: { type: Schema.Types.Mixed, select: false },
  shipping_draft_history: { type: [Schema.Types.Mixed], default: undefined, select: false },
  vendor_mappings: { type: [new Schema({ inventory: Schema.Types.ObjectId, vendor: Schema.Types.ObjectId,
    sku: String, pack: Number, unit: String, cost: Number, freight: Number, approved: Boolean }, { _id:false })], default: undefined, select:false },
  order_managers: { type: [{ type: Schema.Types.ObjectId, ref: "User" }], default: undefined, select: false },
  supplier_access: { type: [new Schema({ user: Schema.Types.ObjectId, inventory: Boolean, fulfillment: Boolean }, { _id: false })], default: undefined, select: false },
  access_revision: { type: Number, select: false },
  access_history: { type: [new Schema({ actor: Schema.Types.ObjectId, user: Schema.Types.ObjectId, at: Date, reason: String,
    before: { inventory: Boolean, fulfillment: Boolean }, after: { inventory: Boolean, fulfillment: Boolean } }, { _id: false })], default: undefined, select: false },
  // Explicit pilot allowlist. No shipping defaults for existing stores.
  shipping: { type: new Schema({
    source: { type: String, enum: ["SUPPLIER_DIRECT", "WAREHOUSE"], required: true },
    inventory: [{ type: Schema.Types.ObjectId, ref: "StoreInventoryV2" }],
    destinations: [{ type: String, match: /^[A-Z]{2}-[0-9]{5}$/ }],
    cents: cents, tax_bps: { type: Number, required: true, min: 0, max: 10000, validate: Number.isSafeInteger }
  }, { _id: false }) },
  pickup_enabled: Boolean, delivery_postcodes: [String],
  delivery_cents: cents, delivery_tax_bps: { type: Number, min: 0, max: 10000, validate: Number.isSafeInteger }
}, { collection: "store_checkout_policies" });

module.exports = {
  supplierQuoteSchema,
  SupplierOrder: mongoose.model("SupplierOrder", supplierOrderSchema),
  StoreCheckoutPolicy: mongoose.model("StoreCheckoutPolicy", policySchema)
};
