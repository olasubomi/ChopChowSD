"use strict";

const { StoreCheckoutPolicy } = require("../model/supplierOrder");
const { canShip } = require("./checkoutQuote");

async function shippingOverview({ store, actor, owner, pilot }, policies = StoreCheckoutPolicy) {
  // The pilot only adds a read-only view for an existing owner AND order manager.
  if (!pilot || pilot !== store || !actor || actor !== owner) return;
  const policy = await policies.findOne({
    store, owner_type: "CHOP_CHOW", order_managers: actor
  }).select("owner_type shipping").lean();
  if (policy?.owner_type !== "CHOP_CHOW") return;
  const ship = policy.shipping;
  if (!ship) return { store, state: "UNSET" };
  const id = ship.inventory?.[0];
  if (!id || !canShip({ _id: id }, policy) ||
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
