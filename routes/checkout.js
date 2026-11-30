"use strict";

const express = require("express");
const service = require("../services/checkout");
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
function signIn(req, res, next) {
  if (!req.headers.authorization && !req.headers["x-access-token"]) return res.status(401).json({ message: "Sign in to save your checkout." });
  return verify(req, res, next);
}
function customer(work) {
  return [signIn, endpoint(async req => {
    const id = req.decoded?.id;
    if (typeof id !== "string" || !/^[a-f\d]{24}$/i.test(id)) throw new CheckoutError(401, "Sign in to save your checkout.");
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
router.post("/createOrder", ...customer(async (req, id) => service.receipt(await service.save(id, req.body, req.get("Idempotency-Key")))));
router.get("/checkout/:id", ...customer(async (req, id) => service.receipt(await service.refresh(await service.owned(id, req.params.id)))));
router.post("/checkout/:id/payment", ...customer((req, id) => service.pay(id, req.params.id)));
const webhook = endpoint(async req => {
  await service.processEvent(stripe.webhookEvent(req.body, req.get("Stripe-Signature")));
  return { received: true };
});

module.exports = { router, webhook };
