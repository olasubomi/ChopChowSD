"use strict";
const router = require("express").Router();
const { inventoryCatalog } = require("../services/storeInventory");
const { options } = require("../services/checkout");
const { CheckoutError } = require("../services/checkoutQuote");

// Public search never returns supplier contacts, stock records or private assignments.
router.get("/grocery", async (req, res) => {
  try {
    const page = await inventoryCatalog(req.query.after, true);
    const byId = new Map(page.items.map(item => [item.id, item]));
    const ids = [...byId.keys()];
    for (let start = 0; start < ids.length; start += 100) {
      const offers = await options(ids.slice(start, start + 100));
      for (const offer of offers) {
        if (!offer.pickup_enabled && !offer.delivery_enabled && !offer.shipping_enabled) continue;
        const item = byId.get(offer.item);
        item.stores ??= [];
        item.stores.push({ name: offer.store_name, cents: offer.unit_price_cents });
      }
    }
    res.set("Cache-Control", "public, max-age=60").json(page);
  } catch (error) {
    if (error instanceof CheckoutError) return res.status(error.status).json({message:error.message});
    res.status(503).json({message:"The grocery catalog is temporarily unavailable."});
  }
});
module.exports = router;
