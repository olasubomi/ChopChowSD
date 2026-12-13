"use strict";

const express = require("express");
const service = require("../services/checkout");
const fulfillment = require("../services/supplierFulfillment");
const stripe = require("../services/stagingStripe");
const { CheckoutError } = require("../services/checkoutQuote");
const verify = require("../utils/authentication/2.verifyTokenAuthenticator");
const { sample } = require("../scripts/checkoutSample");

const router = express.Router();
function endpoint(work) {
  return async (req, res) => {
    res.set("Cache-Control", "no-store");
    try { res.json(await work(req)); }
    catch (err) {
      if (err instanceof CheckoutError) return res.status(err.status).json({ message: err.message });
      console.error("Checkout request failed", err.name, err.code || "");
      res.status(503).json({ message: "Checkout is temporarily unavailable. Retry the same checkout." });
    }
  };
}
function signedIn(work, prompt = "Sign in to save your checkout.") {
  function authenticate(req, res, next) {
    res.set("Cache-Control", "no-store");
    if (!req.headers.authorization && !req.headers["x-access-token"]) return res.status(401).json({ message: prompt });
    return verify(req, res, next);
  }
  return [authenticate, endpoint(async req => {
    const id = req.decoded?.id;
    if (typeof id !== "string" || !/^[a-f\d]{24}$/i.test(id)) throw new CheckoutError(401, prompt);
    await service.verifiedCustomer(id);
    return work(req, id);
  })];
}
router.get("/checkout/sample", endpoint(() => {
  if (process.env.STAGING_MODE !== "true") throw new CheckoutError(404, "Sample unavailable.");
  return { ...sample, payment_configured: stripe.configured() };
}));
router.post("/checkout/options", endpoint(req => service.options(req.body.items, req.body.region)));
router.post("/checkout/quote", endpoint(req => service.quote(service.normalize(req.body))));
router.post("/createOrder", ...signedIn(async (req, id) => service.receipt(await service.save(id, req.body, req.get("Idempotency-Key")))));
router.get("/checkout/:id", ...signedIn(async (req, id) => service.receipt(await service.refresh(await service.owned(id, req.params.id)))));
router.get("/checkout/:id/provider-status", ...signedIn((req, id) => service.providerStatus(id, req.params.id)));
router.post("/checkout/:id/payment", ...signedIn((req, id) => service.pay(id, req.params.id)));
const supplierPrompt = "Sign in to manage your store's orders.";
router.get("/supplier-orders", ...signedIn((req, id) => fulfillment.listOrders(id, req.query.before), supplierPrompt));
router.patch("/supplier-orders/:id", ...signedIn((req, id) => fulfillment.updateStatus(id, req.params.id, req.body?.status, req.body?.tracking), supplierPrompt));
const webhook = endpoint(async req => {
  await service.processEvent(stripe.webhookEvent(req.body, req.get("Stripe-Signature")));
  return { received: true };
});

module.exports = { router, webhook };
