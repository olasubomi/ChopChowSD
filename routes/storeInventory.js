"use strict";

const { Router } = require("express");
const { User } = require("../db/dbMongo/config/db_buildSchema");
const verify = require("../utils/authentication/2.verifyTokenAuthenticator");
const { CheckoutError, reject } = require("../services/checkoutQuote");
const service = require("../services/storeInventory");

const router = Router();

function authenticate(req, res, next) {
  res.set("Cache-Control", "no-store");
  if (!req.headers.authorization && !req.headers["x-access-token"]) {
    return res.status(401).json({ message: "Sign in to manage store inventory." });
  }
  return verify(req, res, next);
}

function handle(work, status = 200) {
  return async (req, res) => {
    try {
      const actor = req.decoded?.id;
      if (typeof actor !== "string" || !/^[a-f\d]{24}$/i.test(actor)) reject(401, "Sign in to manage store inventory.");
      if (!await User.exists({ _id: actor, isVerified: true })) reject(403, "A verified account is required.");
      const store = req.params.storeId ? await service.managedStore(actor, req.params.storeId) : null;
      res.status(status).json(await work(req, actor, store));
    } catch (error) {
      if (error instanceof CheckoutError) return res.status(error.status).json({ message: error.message });
      if (error.code === 11000) return res.status(409).json({ message: "An offer already exists for this item in the store." });
      if (error.name === "ValidationError") return res.status(400).json({ message: "The offer fields are invalid." });
      console.error("Store inventory request failed", error.name, error.code || "");
      res.status(503).json({ message: "Store inventory is temporarily unavailable." });
    }
  };
}

router.get("/inventory-v2/managed-stores", authenticate, handle(async (req, actor) => ({
  stores: await service.managedStores(actor)
})));
router.get("/:storeId/inventory-v2/catalog", authenticate, handle(req => service.inventoryCatalog(req.query.after)));
router.get("/:storeId/inventory-v2", authenticate, handle(async (req, actor, store) => ({
  offers: await service.inventoryOffers(store)
})));
router.post("/:storeId/inventory-v2", authenticate, handle(async (req, actor, store) => ({
  offer: await service.createOffer(store, req.body)
}), 201));
router.patch("/:storeId/inventory-v2/:inventoryId", authenticate, handle(async (req, actor, store) => ({
  offer: await service.changeOffer(store, req.params.inventoryId, req.body)
})));
router.delete("/:storeId/inventory-v2/:inventoryId", authenticate, handle(async (req, actor, store) => ({
  offer: await service.changeOffer(store, req.params.inventoryId, req.body, true)
})));

module.exports = router;
