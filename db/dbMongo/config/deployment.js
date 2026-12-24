"use strict";

const productionOrigins = ["https://chopchow.app", "https://www.chopchow.app"];
const stagingOrigins = [
  "https://staging.chopchow.app",
  "https://cc-next-dev.vercel.app",
  "https://chopchow-beeox2y92-chop-chow.vercel.app",
  "https://cc-next-oty3f0zz0-chop-chow.vercel.app",
];
const preview = /^https:\/\/(?:chopchow|cc-next)-(?:git-[a-z0-9-]+|[a-z0-9]+)-olasubomis-projects-078efd3e\.vercel\.app$/;
const local = ["http://localhost:3000", "http://localhost:3001", "http://localhost:5000"];
function check(valid, field) {
  if (!valid) throw new Error("Deployment blocked: check " + field);
}

function deployment(env) {
  // Existing staging runs optimized builds too. NODE_ENV alone never selects a database.
  const staging = env.STAGING_MODE === "true";
  check(staging ? (!env.DEPLOYMENT_ENV || env.DEPLOYMENT_ENV === "staging") :
    env.STAGING_MODE === "false" && env.DEPLOYMENT_ENV === "production" && env.NODE_ENV === "production",
    "deployment mode");
  const allowsFrontend = origin => staging ?
    stagingOrigins.includes(origin) || preview.test(origin) : productionOrigins.includes(origin);
  const origin = (env.APP_URL || "").replace(/\/$/, "");
  check(allowsFrontend(origin), "APP_URL");
  const uri = staging ? env.MONGO_URI_DEV : env.MONGO_URI_PROD;
  check(staging ? !env.MONGO_URI_PROD : !env.MONGO_URI_DEV, "conflicting database settings");
  let url, user, database;
  try {
    url = new URL(uri);
    user = decodeURIComponent(url.username);
    database = decodeURIComponent(url.pathname.slice(1));
  } catch {
    check(false, "database URI");
  }
  check(["mongodb:", "mongodb+srv:"].includes(url.protocol) && url.password && !url.hash &&
    !/[\s\\]/.test(uri) && uri.split("?")[0].split("@").length === 2 &&
    uri.split("?")[0].endsWith("@" + url.host + url.pathname), "database URI");
  for (const [key, value] of url.searchParams) {
    check(!/^(tls|ssl)$/i.test(key) || value === "true", "database TLS");
    check(!/^(tlsInsecure|tlsAllowInvalidCertificates|tlsAllowInvalidHostnames|dbName)$/i.test(key), "database options");
  }
  if (staging) {
    check(database === "chopchow_staging" && user === "chopchow_staging_mailer", "staging database identity");
    check(![env.STRIPE_TEST_SECRET_KEY, env.STRIPE_SECRET_KEY].some(k => k && !k.startsWith("sk_test_")), "staging Stripe");
  } else {
    check(url.protocol === "mongodb+srv:" && /^[a-z0-9.-]+\.mongodb\.net$/.test(url.host) &&
      url.host === env.PRODUCTION_DB_HOST && database === env.PRODUCTION_DB_NAME &&
      user === env.PRODUCTION_DB_USER && /^[a-zA-Z0-9_-]+$/.test(database) &&
      user && !/staging/i.test(user + " " + database), "production database identity");
    check(!env.STRIPE_TEST_SECRET_KEY && !env.STRIPE_SECRET_KEY &&
      env.STAGING_PICKUP_REFUNDS !== "true", "payments disabled for production");
  }
  return {
    staging, uri,
    options: staging ? {} : {autoIndex:false, autoCreate:false},
    allowsOrigin: value => allowsFrontend(value) || (staging && local.includes(value))
  };
}

module.exports = {deployment};
