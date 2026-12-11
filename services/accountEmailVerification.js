"use strict";

const { createHmac, randomBytes, randomInt, timingSafeEqual } = require("node:crypto");
const { User } = require("../db/dbMongo/config/db_buildSchema");
const { validateToken } = require("../repository/user");
const { signUpEmail } = require("../utils/mailer/nodemailer");

const validityMs = 10 * 60 * 1000;
const cooldownMs = 60 * 1000;
const maxAttempts = 5;
const codePattern = /^\d{6}$/;
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const invalidCode = "Incorrect or expired code. Request a new code if needed.";
const accountFields = "_id email username email_verified isVerified +email_token +email_token_expires_at +email_token_sent_at";
const clearChallenge = { email_token: "", email_token_expires_at: "", email_token_attempts: "" };

class EmailVerificationError extends Error {
  constructor(status, message, retryAfter) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

function normalizeEmail(value) {
  const email = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (email.length > 254 || !emailPattern.test(email)) {
    throw new EmailVerificationError(400, "Enter a valid email address.");
  }
  return email;
}

async function actorFromToken(header) {
  if (header === undefined) return null;
  try {
    const token = header.startsWith("Bearer ") ? header.slice(7) : header;
    const { id, jti } = await validateToken(token);
    // Existing access tokens carry the account ID. Password-reset links have a
    // distinct token ID and are not account sessions.
    if (jti === undefined && typeof id === "string" && /^[a-f\d]{24}$/i.test(id)) return id;
  } catch {
    // Give the same response for an invalid or expired session.
  }
  throw new EmailVerificationError(401, "Sign in again to verify your email.");
}

async function matchingAccount(email, token) {
  const actor = await actorFromToken(token);
  if (actor) {
    const account = await User.findById(actor).select(accountFields);
    if (!account) throw new EmailVerificationError(401, "Sign in again to verify your email.");
    if (account.email?.trim().toLowerCase() !== email) {
      throw new EmailVerificationError(403, "Verify the email address on your signed-in account.");
    }
    return account;
  }
  // Multiple historical accounts with the same email cannot be distinguished
  // by a public verification flow. Require a signed-in account in that case.
  const accounts = await User.find({ email }).select(accountFields).limit(2);
  return accounts.length === 1 ? accounts[0] : null;
}

function codeDigest(account, code, salt) {
  return createHmac("sha256", process.env.SECRET)
    .update(JSON.stringify(["chopchow-email-verification", String(account._id), account.email, salt, code]))
    .digest("hex");
}

function matchesChallenge(account, code) {
  const match = /^v1:([a-f\d]{32}):([a-f\d]{64})$/.exec(account.email_token ?? "");
  if (!match) return false;
  const [, salt, digest] = match;
  return timingSafeEqual(Buffer.from(digest, "hex"), Buffer.from(codeDigest(account, code, salt), "hex"));
}

function challengeScope(account, signedIn) {
  return {
    _id: account._id, email: account.email, email_verified: { $ne: true },
    ...(signedIn ? {} : { isVerified: { $ne: true } })
  };
}

function requireVerificationSettings() {
  if (!process.env.SECRET) throw new EmailVerificationError(503, "Email verification is temporarily unavailable.");
}

function inCooldown(sentAt, now, signedIn) {
  if (!sentAt) return false;
  const remaining = Math.ceil((sentAt.getTime() + cooldownMs - now.getTime()) / 1000);
  if (remaining <= 0) return false;
  if (signedIn) {
    throw new EmailVerificationError(429, "Please wait before requesting another code.", remaining);
  }
  return true;
}

async function requestEmailCode(value, token) {
  const email = normalizeEmail(value);
  requireVerificationSettings();
  const account = await matchingAccount(email, token);
  const signedIn = token !== undefined;
  if (!account || account.email_verified === true || (!signedIn && account.isVerified === true)) return;

  const now = new Date();
  if (inCooldown(account.email_token_sent_at, now, signedIn)) return;
  const salt = randomBytes(16).toString("hex");
  let code;
  do {
    code = String(randomInt(100000, 1000000));
  } while (matchesChallenge(account, code));

  const challenge = "v1:" + salt + ":" + codeDigest(account, code, salt);
  const scope = challengeScope(account, signedIn);
  const write = await User.updateOne({
    ...scope,
    $or: [{ email_token_sent_at: null }, { email_token_sent_at: { $lte: new Date(now.getTime() - cooldownMs) } }]
  }, { $set: {
    email_token: challenge,
    email_token_expires_at: new Date(now.getTime() + validityMs),
    email_token_sent_at: now,
    email_token_attempts: 0
  } });

  if (!write.matchedCount) {
    if (signedIn) {
      const latest = await User.findOne(scope).select("+email_token_sent_at").lean();
      inCooldown(latest?.email_token_sent_at, new Date(), true);
    }
    return;
  }
  try {
    await signUpEmail(code, { email: account.email });
  } catch {
    // Do not clear a newer code or remove the account-level send cooldown.
    await User.updateOne({ ...scope, email_token: challenge }, { $unset: clearChallenge });
    if (signedIn) throw new EmailVerificationError(503, "Unable to send the code. Please try again.");
  }
}

async function verifyEmailCode(value, code, token) {
  const email = normalizeEmail(value);
  requireVerificationSettings();
  if (typeof code !== "string" || !codePattern.test(code)) {
    throw new EmailVerificationError(400, "Enter the six-digit verification code.");
  }
  const account = await matchingAccount(email, token);
  if (!account || account.email_verified === true || !account.email_token_expires_at || !account.email_token?.startsWith("v1:")) {
    throw new EmailVerificationError(400, invalidCode);
  }

  const challenge = { ...challengeScope(account, token !== undefined), email_token: account.email_token };
  const attempt = await User.updateOne({
    ...challenge, email_token_expires_at: { $gt: new Date() }, email_token_attempts: { $lt: maxAttempts }
  }, { $inc: { email_token_attempts: 1 } });
  if (!attempt.matchedCount || !matchesChallenge(account, code)) {
    throw new EmailVerificationError(400, invalidCode);
  }

  const identity = { id: account._id, username: account.username, email: account.email };
  const accessToken = await account.generateAccessTokens(identity);
  const refreshToken = await account.generateRefreshTokens(identity);
  const verified = await User.findOneAndUpdate({
    ...challenge, email_token_expires_at: { $gt: new Date() }
  }, {
    $set: { email_verified: true, isVerified: true },
    $unset: { ...clearChallenge, email_token_sent_at: "" }
  }, { new: true });
  if (!verified) throw new EmailVerificationError(400, invalidCode);

  return {
    success: true, message: "Email verified.", isVerified: true,
    token: accessToken, refreshToken, user: verified
  };
}

async function confirmationStatus(value, token) {
  const email = normalizeEmail(value);
  if (token === undefined) return { isVerified: false };
  const account = await matchingAccount(email, token);
  if (account?.isVerified !== true) return { isVerified: false };
  return { isVerified: true, user: { _id: account._id, isVerified: true, email_verified: account.email_verified === true } };
}

module.exports = { EmailVerificationError, requestEmailCode, verifyEmailCode, confirmationStatus };
