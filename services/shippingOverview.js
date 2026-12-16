"use strict";

const { StoreCheckoutPolicy } = require("../model/supplierOrder");
const { canShip } = require("./checkoutQuote");

async function shippingOverview({ store, actor, owner, pilot }, policies = StoreCheckoutPolicy) {
  // The caller verifies the account and loads current store ownership.
  if (!pilot || pilot !== store || !actor || actor !== owner) return;
  const policy = await policies.findOne({
    store, owner_type: "CHOP_CHOW", order_managers: actor
  }).select("owner_type shipping vendor_mappings").lean();
  // A dormant first-party checkout policy must preserve the staging owner directory.
  // Never expose shipping settings through this exception.
  if (!policy && process.env.STAGING_MODE === "true" &&
      process.env.SHIPPING_LEAD_STORAGE_ENABLED === "true" &&
      !await policies.exists({ store, $or: [
        { owner_type: { $ne: "CHOP_CHOW" } }, { shipping: { $exists: true } },
        { pickup_enabled: true }, { "delivery_postcodes.0": { $exists: true } }
      ] })) {
    return { store, state: "UNSET" };
  }
  if (policy?.owner_type !== "CHOP_CHOW") return;
  const ship = policy.shipping;
  if (!ship) return { store, state: "UNSET" };
  const id = ship.inventory?.[0];
  if (!id || !ship.inventory.every(value => canShip({ _id:value }, policy)) ||
      !ship.inventory.every(value => /^[a-f0-9]{24}$/i.test(String(value))) ||
      !ship.destinations.every(value => /^[A-Z]{2}-[0-9]{5}$/.test(value))) {
    return { store, state: "INCOMPLETE" };
  }
  return {
    store, state: "CONFIGURED", source: ship.source,
    offers: new Set(ship.inventory.map(String)).size,
    destinations: new Set(ship.destinations).size,
    feeCents: ship.cents, taxBps: ship.tax_bps
  };
}
module.exports = { shippingOverview };
