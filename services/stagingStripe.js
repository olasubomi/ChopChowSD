"use strict";

const { createHmac, timingSafeEqual } = require("node:crypto");
const { reject } = require("./checkoutQuote");

function key() { return process.env.STRIPE_TEST_SECRET_KEY || process.env.STRIPE_SECRET_KEY || ""; }
function configured() { return process.env.STAGING_MODE === "true" && /^sk_test_/.test(key()); }
async function stripe(path, params, idempotencyKey) {
  if (!configured()) reject(503, "Stripe test payments are not configured on staging. Your checkout can still be saved.");
  const headers = { Authorization: "Bearer " + key() };
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  let response;
  try {
    response = await fetch("https://api.stripe.com/v1/" + path, {
      method: params ? "POST" : "GET", headers, body: params, signal: AbortSignal.timeout(12000)
    });
  } catch {
    reject(503, "Stripe could not be reached. Reopen this checkout to check the same payment.");
  }
  if (!response.ok) reject(503, "The payment provider could not confirm this request. Retry this checkout.");
  return response.json();
}
function createSession(group) {
  const id = String(group._id);
  const returnUrl = new URL("/checkout", process.env.APP_URL);
  returnUrl.searchParams.set("purchase", id);
  const params = new URLSearchParams({
    mode: "payment", "payment_method_types[0]": "card", client_reference_id: id,
    success_url: returnUrl.href, cancel_url: returnUrl.href, "metadata[checkout]": id,
    "payment_intent_data[metadata][checkout]": id
  });
  group.supplier_quotes.filter(supplier => supplier.total_cents > 0).forEach((supplier, index) => {
    const prefix = "line_items[" + index + "]";
    params.set(prefix + "[quantity]", "1");
    params.set(prefix + "[price_data][currency]", group.currency.toLowerCase());
    params.set(prefix + "[price_data][unit_amount]", String(supplier.total_cents));
    params.set(prefix + "[price_data][product_data][name]", supplier.store_name);
  });
  return stripe("checkout/sessions", params, "chopchow-staging-" + id);
}
function retrieve(id) {
  if (!/^cs_test_[a-zA-Z0-9]+$/.test(id)) reject(502, "The provider reference needs review.");
  return stripe("checkout/sessions/" + id + "?expand%5B%5D=payment_intent.latest_charge");
}
function assertSession(group, session) {
  if (!session || session.object !== "checkout.session" || session.livemode !== false || session.mode !== "payment" ||
      !/^cs_test_[a-zA-Z0-9]+$/.test(session.id) || session.client_reference_id !== String(group._id) ||
      session.currency !== group.currency.toLowerCase() || session.amount_total !== group.total_cents ||
      (group.payment_reference && session.id !== group.payment_reference)) {
    reject(502, "The payment does not match the saved checkout. Contact support with the checkout ID.");
  }
}
function webhookEvent(raw, signature) {
  const secret = process.env.STRIPE_TEST_WEBHOOK_SECRET;
  if (!secret || !configured()) reject(503, "The staging webhook is not configured.");
  if (!Buffer.isBuffer(raw) || typeof signature !== "string") reject(400, "Invalid event signature.");
  const parts = signature.split(",").map(part => part.trim().split("="));
  const stamp = parts.find(([kind]) => kind === "t")?.[1];
  if (!/^\d+$/.test(stamp || "") || Math.abs(Date.now() / 1000 - Number(stamp)) > 300) reject(400, "Invalid event timestamp.");
  const expected = createHmac("sha256", secret).update(stamp + ".").update(raw).digest();
  if (!parts.some(([k, v]) => k === "v1" && /^[a-f\d]{64}$/i.test(v) && timingSafeEqual(expected, Buffer.from(v, "hex")))) {
    reject(400, "Invalid event signature.");
  }
  try { return JSON.parse(raw.toString("utf8")); } catch { reject(400, "Invalid event."); }
}
function refundsEnabled() {
  return configured() && process.env.STAGING_PICKUP_REFUNDS === "true";
}
function createRefund(orderId, paymentIntent, amount) {
  if (!refundsEnabled()) reject(403, "Sandbox refund approval is disabled.");
  return stripe("refunds", new URLSearchParams({
    payment_intent: paymentIntent, amount: String(amount), "metadata[supplier_order]": orderId
  }), "pickup-refund-" + orderId);
}
function retrieveRefund(reference) {
  if (!/^re_[a-zA-Z0-9]+$/.test(reference)) reject(400, "Invalid refund reference.");
  return stripe("refunds/" + reference).then(async refund => {
    // Stripe Refund responses can omit livemode. Bind that response to
    // a test charge retrieved independently with the staging test key.
    if (refund.livemode !== undefined) return refund;
    if (refund.object !== "refund" || !/^ch_[a-zA-Z0-9]+$/.test(refund.charge || "")) {
      reject(409, "No verifiable refund charge.");
    }
    const charge = await stripe("charges/" + refund.charge);
    if (charge.object !== "charge" || charge.id !== refund.charge || charge.livemode !== false ||
        !charge.paid || !refund.payment_intent || charge.payment_intent !== refund.payment_intent ||
        charge.currency !== refund.currency || (refund.status === "succeeded" &&
        (!Number.isSafeInteger(charge.amount_refunded) || charge.amount_refunded < refund.amount))) {
      reject(409, "The refund charge needs review.");
    }
    return {...refund, livemode:charge.livemode};
  });
}
async function findRefund(intent, orderId) {
  if (!/^pi_[a-zA-Z0-9]+$/.test(intent)) reject(409, "Unknown payment.");
  const list = await stripe("refunds?payment_intent=" + intent + "&limit=100");
  const matches = list.data?.filter(r => r.payment_intent === intent && r.metadata?.supplier_order === orderId);
  if (list.has_more !== false || matches?.length !== 1) reject(409, "Review the original refund in Stripe.");
  return matches[0].id;
}
module.exports = { findRefund, refundsEnabled, createRefund, retrieveRefund, configured, createSession, retrieve, assertSession, webhookEvent };
