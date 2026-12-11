"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const mongoose = require("mongoose");
const { sign, verify } = require("jsonwebtoken");
const { User } = require("../db/dbMongo/config/db_buildSchema");
const transporter = require("../utils/mailer/gmailApiTransport");

test("email verification over HTTP with a disposable database and captured mail", async t => {
  const uri = process.env.CHECKOUT_TEST_MONGO_URI;
  assert.ok(/^mongodb:\/\/127\.0\.0\.1:\d+\/checkout_ci\?replicaSet=rs0$/.test(uri || ""), "A disposable local replica set is required");
  await mongoose.connect(uri, { dbName: "email_verification_ci" });
  t.after(() => mongoose.disconnect());
  process.env.SECRET = "disposable-account-verification-test";
  const messages = [];
  let failingAddress;
  t.mock.method(transporter, "sendMail", async message => {
    messages.push({ to: message.to, code: message.text.match(/\b\d{6}\b/)?.[0] });
    if (message.to === failingAddress) throw new Error("Fixture mail failure");
    return { messageId: "captured-disposable-mail" };
  });

  const app = express().use(express.json())
    .use("/user", require("../routes/user")).use("/stores", require("../routes/store"));
  const server = await new Promise(resolve => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const db = mongoose.connection.db;

  async function request(method, path, body, token) {
    const headers = { ...(body === undefined ? {} : { "Content-Type": "application/json" }) };
    if (token) headers.Authorization = "Bearer " + token;
    const response = await fetch("http://127.0.0.1:" + server.address().port + path, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5000)
    });
    return { status: response.status, headers: response.headers, body: await response.json() };
  }
  const send = (email, token) => request("POST", "/user/sendemailotp", { email }, token);
  const submit = (email, otp, token) => request("POST", "/user/verifyEmailOTP", { email, otp }, token);
  const confirm = (email, token) => request("POST", "/user/confirmaccount", { email }, token);
  function lastCode(email) {
    const code = messages.findLast(message => message.to === email)?.code;
    assert.equal(typeof code, "string");
    return code;
  }
  async function signup(email) {
    const password = "disposable-only-password";
    const response = await request("POST", "/user/signup", {
      email, password, isSubscribed: false, username: email.split("@")[0], first_name: "Email", last_name: "Fixture"
    });
    assert.equal(response.status, 202);
    return { id: response.body.data.user._id, email, password };
  }
  function noEmbeddedSecrets(user) {
    for (const key of ["password", "token", "tokens", "email_token", "email_token_expires_at", "email_token_attempts", "email_token_sent_at"]) {
      assert.equal(Object.hasOwn(user, key), false, key);
    }
  }

  await t.test("signup issues once across concurrent sends and consumes the challenge once", async () => {
    const { id, email } = await signup("signup@example.com");
    assert.equal(messages.length, 0);
    const unknown = await send("unknown@example.com");
    assert.equal(unknown.status, 200);
    assert.equal(messages.length, 0);
    const requests = await Promise.all([send(" SIGNUP@example.com "), send(email), send(email)]);
    for (const response of requests) {
      assert.equal(response.status, 200);
      assert.deepEqual(response.body, unknown.body);
      assert.equal(response.headers.get("retry-after"), null);
    }
    assert.equal(messages.length, 1);
    const code = lastCode(email);
    const pending = await db.collection("users").findOne({ email });
    assert.equal(pending.email_verified, false);
    assert.equal(pending.email_token_attempts, 0);
    assert.ok(/^v1:[a-f\d]{32}:[a-f\d]{64}$/.test(pending.email_token));
    assert.ok(!pending.email_token.endsWith(":" + code));
    assert.equal(pending.email_token_expires_at.getTime() - pending.email_token_sent_at.getTime(), 10 * 60 * 1000);
    noEmbeddedSecrets((await request("GET", "/user/findUser/" + id)).body.data);

    const results = await Promise.all([submit(email, code), submit(email, code)]);
    assert.deepEqual(results.map(response => response.status).sort(), [202, 400]);
    const session = results.find(response => response.status === 202).body.data;
    assert.equal(session.success, true);
    assert.equal(session.user._id, id);
    assert.equal(session.isVerified, true);
    assert.equal(session.user.isVerified, true);
    assert.equal(session.user.email_verified, true);
    noEmbeddedSecrets(session.user);
    assert.equal(verify(session.token, process.env.SECRET).id, id);
    assert.equal(verify(session.refreshToken, process.env.SECRET).id, id);
    assert.equal((await submit(email, code)).status, 400);
    assert.deepEqual((await send(email)).body, unknown.body);
    assert.equal(messages.length, 1);
    const stored = await db.collection("users").findOne({ email });
    assert.equal(stored.email_verified, true);
    assert.equal(stored.email_token, undefined);
    assert.equal(stored.email_token_attempts, undefined);
    assert.equal(stored.tokens?.emailValidationToken, undefined);
    assert.deepEqual((await confirm(email)).body.data, { isVerified: false });
    assert.deepEqual((await confirm(email, session.token)).body.data, {
      isVerified: true, user: { _id: id, isVerified: true, email_verified: true }
    });
  });

  await t.test("profile verification binds the session and replaces expired or exhausted codes", async () => {
    const { id, email, password } = await signup("profile@example.com");
    const other = await signup("other@example.com");
    const profileLogin = await request("POST", "/user/signin", { email, password });
    assert.equal(profileLogin.status, 200);
    const profileToken = profileLogin.body.data.token;
    const otherToken = sign({ id: other.id }, process.env.SECRET);
    const resetToken = sign({ id, jti: "disposable-password-reset" }, process.env.SECRET);
    assert.equal((await send(other.email, profileToken)).status, 403);
    assert.equal((await send(email, resetToken)).status, 401);
    assert.equal((await send(email, "invalid-session")).status, 401);
    assert.equal((await send(email, profileToken)).status, 200);
    const cooldown = await send(email, profileToken);
    assert.equal(cooldown.status, 429);
    assert.ok(Number(cooldown.headers.get("retry-after")) > 0 && Number(cooldown.headers.get("retry-after")) <= 60);
    assert.equal(cooldown.headers.get("access-control-expose-headers"), "Retry-After");

    const first = lastCode(email);
    assert.equal((await submit(email, first, otherToken)).status, 403);
    assert.equal((await submit(email, "12", profileToken)).status, 400);
    const incorrect = first === "111111" ? "222222" : "111111";
    const attempts = await Promise.all(Array.from({ length: 7 }, () => submit(email, incorrect, profileToken)));
    assert.ok(attempts.every(result => result.status === 400));
    assert.equal((await db.collection("users").findOne({ email })).email_token_attempts, 5);
    assert.equal((await submit(email, first, profileToken)).status, 400);

    await db.collection("users").updateOne({ email }, { $set: { email_token_sent_at: new Date(Date.now() - 61_000) } });
    assert.equal((await send(email, profileToken)).status, 200);
    const second = lastCode(email);
    assert.ok(first !== second);
    assert.equal((await submit(email, first, profileToken)).status, 400);
    assert.equal((await db.collection("users").findOne({ email })).email_token_attempts, 1);

    await db.collection("users").updateOne({ email }, { $set: { email_token_expires_at: new Date(0), email_token_sent_at: new Date(0) } });
    assert.equal((await submit(email, second, profileToken)).status, 400);
    assert.equal((await send(email, profileToken)).status, 200);
    const verified = await submit(email, lastCode(email), profileToken);
    assert.equal(verified.status, 202);
    assert.equal(verified.body.data.user._id, id);
    const login = await request("POST", "/user/signin", { email, password });
    assert.equal(login.status, 200);
    assert.equal(login.body.data.isVerified, true);
    noEmbeddedSecrets(login.body.data.user);
  });

  await t.test("mail failure, old code, public output, and retired link requests fail safely", async () => {
    const { id, email } = await signup("delivery@example.com");
    const legacy = {
      email_token: "obsolete-fixture-hash",
      tokens: { passwordResetToken: "fixture-reset", emailValidationToken: "fixture-access" }
    };
    await db.collection("users").updateOne({ email }, { $set: legacy });
    await db.collection("items").insertOne({
      user: new mongoose.Types.ObjectId(id), item_name: "Fixture item", item_type: "Product"
    });
    const listing = await request("GET", "/stores/all-supplier/1");
    assert.equal(listing.status, 202);
    const seller = listing.body.data.find(entry => entry.user._id === id);
    assert.ok(seller);
    noEmbeddedSecrets(seller.user);
    assert.equal((await submit(email, "111111")).status, 400);
    for (const method of ["GET", "POST"]) {
      assert.equal((await request(method, "/user/verifyEmail")).status, 410);
    }
    assert.equal((await confirm(email)).body.data.isVerified, false);
    const unchanged = await db.collection("users").findOne({ email });
    assert.equal(unchanged.isVerified, false);
    assert.equal(unchanged.email_token, legacy.email_token);

    failingAddress = email;
    const initialMessages = messages.length;
    const publicFailure = await send(email);
    const unknown = await send("unknown@example.com");
    assert.equal(publicFailure.status, 200);
    assert.deepEqual(publicFailure.body, unknown.body);
    assert.equal((await submit(email, lastCode(email))).status, 400);
    const failed = await db.collection("users").findOne({ email });
    assert.equal(failed.email_token, undefined);
    assert.equal(failed.email_token_expires_at, undefined);
    assert.ok(failed.email_token_sent_at instanceof Date);
    const publicCooldown = await send(email);
    assert.equal(publicCooldown.status, 200);
    assert.deepEqual(publicCooldown.body, unknown.body);
    assert.equal(publicCooldown.headers.get("retry-after"), null);
    assert.equal(messages.length, initialMessages + 1);
    await db.collection("users").updateOne({ email }, { $set: { email_token_sent_at: new Date(0) } });
    const signedIn = await request("POST", "/user/signin", { email, password: "disposable-only-password" });
    assert.equal((await send(email, signedIn.body.data.token)).status, 503);
    assert.equal((await db.collection("users").findOne({ email })).email_token, undefined);
    failingAddress = undefined;
    await db.collection("users").updateOne({ email }, { $set: { email_token_sent_at: new Date(0) } });
    assert.equal((await send(email)).status, 200);
    assert.equal((await submit(email, lastCode(email))).status, 202);
  });

  await t.test("an already verified account can add email only in its own session", async () => {
    const { id, email, password } = await signup("phone-verified@example.com");
    await db.collection("users").updateOne({ email }, { $set: {
      isVerified: true, phone_number_verified: true,
      tokens: { passwordResetToken: "fixture-reset", emailValidationToken: "fixture-access" },
      email_token: "obsolete-fixture-hash", email_token_expires_at: new Date(0),
      email_token_sent_at: new Date(0), email_token_attempts: 3
    } });
    const before = messages.length;
    assert.equal((await send(email)).status, 200);
    assert.equal(messages.length, before);
    const signedIn = await request("POST", "/user/signin", { email, password });
    assert.equal(signedIn.status, 200);
    assert.equal(signedIn.body.data.isVerified, true);
    assert.equal(signedIn.body.data.user.email_verified, false);
    noEmbeddedSecrets(signedIn.body.data.user);
    const token = signedIn.body.data.token;
    assert.equal((await send(email, token)).status, 200);
    const code = lastCode(email);
    assert.equal((await submit(email, code)).status, 400);
    const verified = await submit(email, code, token);
    assert.equal(verified.status, 202);
    assert.equal(verified.body.data.user._id, id);
    assert.equal(verified.body.data.user.phone_number_verified, true);
    assert.equal(verified.body.data.user.email_verified, true);
  });
});
