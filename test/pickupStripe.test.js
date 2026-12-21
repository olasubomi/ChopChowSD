"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const stripe = require("../services/stagingStripe");

test("sandbox pickup refunds require explicit enablement and reuse one order key", async t => {
  const env = {STAGING_MODE:"true", STRIPE_TEST_SECRET_KEY:"sk_test_fixture", STAGING_PICKUP_REFUNDS:"false"};
  const original = {...process.env};
  Object.assign(process.env,env);
  t.after(() => {
    for (const key of Object.keys(env)) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  });
  const calls = [];
  t.mock.method(global, "fetch", async (url, request) => {
    calls.push({url, request});
    return {ok:true, json:async () => ({id:"re_fixture",livemode:false})};
  });
  const order = "a".repeat(24);
  const create = () => stripe.createRefund(order,"pi_fixture",525);
  assert.throws(create, {status:403});
  process.env.STAGING_PICKUP_REFUNDS = "true";
  process.env.STAGING_MODE = "false";
  assert.throws(create, {status:403});
  process.env.STAGING_MODE = "true";
  process.env.STRIPE_TEST_SECRET_KEY = "sk_live_fixture";
  assert.throws(create, {status:403});
  process.env.STRIPE_TEST_SECRET_KEY = env.STRIPE_TEST_SECRET_KEY;
  assert.equal(calls.length,0);
  await create();
  await create();
  assert.equal(calls[0].url,"https://api.stripe.com/v1/refunds");
  assert.equal(calls[0].request.headers["Idempotency-Key"],"pickup-refund-"+order);
  assert.equal(calls[1].request.headers["Idempotency-Key"],calls[0].request.headers["Idempotency-Key"]);
  assert.deepEqual(Object.fromEntries(calls[0].request.body), {
    payment_intent:"pi_fixture", amount:"525", "metadata[supplier_order]":order
  });
  assert.throws(() => stripe.retrieveRefund("invalid"),{status:400});
  await stripe.retrieveRefund("re_fixture");
  assert.equal(calls[2].request.method,"GET");
  assert.equal(calls[2].url,"https://api.stripe.com/v1/refunds/re_fixture");
});

test("recover an existing refund with no mode field through a matching test charge using GET only",async t => {
  const env = {...process.env};
  process.env.STAGING_MODE = "true";
  process.env.STRIPE_TEST_SECRET_KEY = "sk_test_fixture";
  t.after(() => {
    for (const key of ["STAGING_MODE","STRIPE_TEST_SECRET_KEY"]) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
  });
  const refund = {object:"refund", id:"re_a", charge:"ch_a", payment_intent:"pi_a", currency:"usd",
    amount:700, status:"succeeded", metadata:{supplier_order:"order"}};
  const charge = {object:"charge", id:"ch_a", payment_intent:"pi_a", paid:true, currency:"usd",
    amount_refunded:700, livemode:false};
  const calls = [];
  t.mock.method(global, "fetch", async (url,request) => {
    calls.push(request.method);
    return {ok:true, json:async()=>url.includes("refunds?") ? {data:[refund],has_more:false} :
      url.endsWith("/charges/ch_a") ? charge : refund};
  });
  const id = await stripe.findRefund("pi_a","order");
  assert.equal((await stripe.retrieveRefund(id)).livemode,false);
  await assert.rejects(stripe.findRefund("pi_a","another"),{status:409});
  charge.livemode = true;
  await assert.rejects(stripe.retrieveRefund(id),{status:409});
  charge.livemode = false;
  charge.amount_refunded = 0;
  await assert.rejects(stripe.retrieveRefund(id),{status:409});
  assert.deepEqual([...new Set(calls)],["GET"]);
});
