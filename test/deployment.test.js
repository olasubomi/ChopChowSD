"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {deployment} = require("../db/dbMongo/config/deployment");

const stage = {
  NODE_ENV:"production", STAGING_MODE:"true", APP_URL:"https://staging.chopchow.app/",
  MONGO_URI_DEV:"mongodb+srv://chopchow_staging_mailer:fixture@cluster.example.mongodb.net/chopchow_staging?retryWrites=true"
};
const prod = {
  NODE_ENV:"production", DEPLOYMENT_ENV:"production", STAGING_MODE:"false",
  APP_URL:"https://www.chopchow.app", PRODUCTION_DB_HOST:"cluster.example.mongodb.net",
  PRODUCTION_DB_NAME:"catalog", PRODUCTION_DB_USER:"service",
  MONGO_URI_PROD:"mongodb+srv://service:fixture@cluster.example.mongodb.net/catalog"
};
function blocked(env) {
  assert.throws(() => deployment(env), error =>
    error.message.startsWith("Deployment blocked:") && !error.message.includes("fixture"));
}

test("legacy staging and explicit production select isolated databases and browser origins", () => {
  const s = deployment(stage), p = deployment(prod);
  assert.equal(s.uri,stage.MONGO_URI_DEV);
  assert.equal(p.uri,prod.MONGO_URI_PROD);
  assert.equal(s.staging,true);
  assert.equal(p.staging,false);
  assert.deepEqual(p.options,{autoCreate:false,autoIndex:false});
  for (const origin of ["https://staging.chopchow.app","http://localhost:3000",
    "https://cc-next-7hwfm3jk5-olasubomis-projects-078efd3e.vercel.app"]) {
    assert.ok(s.allowsOrigin(origin));
    assert.ok(!p.allowsOrigin(origin));
  }
  assert.ok(!s.allowsOrigin(prod.APP_URL));
  assert.ok(p.allowsOrigin(prod.APP_URL));
  assert.ok(!s.allowsOrigin("https://other.vercel.app"));
});

test("ambiguous modes, staging credentials and mixed origins fail before connecting", () => {
  blocked({});
  for (const patch of [{DEPLOYMENT_ENV:"production"},{STAGING_MODE:"false"},{APP_URL:prod.APP_URL},
    {APP_URL:"https://other.vercel.app"},{MONGO_URI_DEV:prod.MONGO_URI_PROD},{MONGO_URI_PROD:prod.MONGO_URI_PROD},
    {MONGO_URI_DEV:"fixture"},{STRIPE_SECRET_KEY:"sk_live_fixture"}]) blocked({...stage,...patch});
  for (const patch of [{DEPLOYMENT_ENV:undefined},{STAGING_MODE:undefined},{NODE_ENV:"test"},
    {APP_URL:stage.APP_URL},{APP_URL:prod.APP_URL+".example.com"},{PRODUCTION_DB_NAME:undefined},
    {PRODUCTION_DB_USER:"different"},{PRODUCTION_DB_HOST:"other.mongodb.net"},
    {MONGO_URI_DEV:stage.MONGO_URI_DEV},{MONGO_URI_PROD:stage.MONGO_URI_DEV,
      PRODUCTION_DB_NAME:"chopchow_staging",PRODUCTION_DB_USER:"chopchow_staging_mailer"},
    {STRIPE_TEST_SECRET_KEY:"sk_test_fixture"},{STRIPE_SECRET_KEY:"sk_live_fixture"},
    {STAGING_PICKUP_REFUNDS:"true"}]) blocked({...prod,...patch});
});

test("malformed, ambiguous and insecure database targets are rejected without printing secrets", () => {
  for (const uri of ["fixture",prod.MONGO_URI_PROD+"?tls=false",prod.MONGO_URI_PROD+"?ssl=false",
    prod.MONGO_URI_PROD+"?tlsAllowInvalidHostnames=true",prod.MONGO_URI_PROD+"?dbName=other",
    prod.MONGO_URI_PROD.replace("/catalog","/wrong/../catalog"),
    prod.MONGO_URI_PROD.replace("fixture","%zz@fixture")]) blocked({...prod,MONGO_URI_PROD:uri});
});
