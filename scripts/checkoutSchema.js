"use strict";

// Standalone CLI. Never import the server, use application credentials by
// default, or connect Mongoose (which may create collections and indexes).
const mongoose = require("mongoose");
const { isDeepStrictEqual } = require("node:util");
const { StoreInventoryV2 } = require("../model/storeInventoryV2");
const { SupplierOrder, StoreCheckoutPolicy } = require("../model/supplierOrder");
const { CheckoutGroup } = require("../model/checkoutGroup");
const models = [StoreInventoryV2, StoreCheckoutPolicy, CheckoutGroup, SupplierOrder];
const references = {
  store_inventories_v2: {store:"suppliers", item:"items"},
  store_checkout_policies: {store:"suppliers"},
  supplier_orders: {store:"suppliers", checkout:"checkoutgroups"}
};

function indexSpecs(model) {
  return model.schema.indexes().map(([key, options]) => {
    const {background, ...settings} = options;
    return {key, name:Object.entries(key).flat().join("_"), ...settings};
  });
}

function sameKey(left, right) {
  return isDeepStrictEqual(Object.entries(left), Object.entries(right));
}

function compatible(existing, expected) {
  return sameKey(existing.key,expected.key) &&
    !!existing.unique === !!expected.unique && !!existing.sparse === !!expected.sparse &&
    isDeepStrictEqual(existing.partialFilterExpression,expected.partialFilterExpression) &&
    !existing.hidden && !existing.prepareUnique && !existing.collation &&
    existing.expireAfterSeconds === undefined;
}

function invalidFields(model) {
  const types = {String:"string", ObjectID:"objectId", ObjectId:"objectId", Number:"number", Embedded:"object"};
  const problems = model.schema.requiredPaths().map(name => {
    const path = model.schema.path(name);
    const type = types[path.instance];
    if (!type) throw new Error("Unsupported schema type");
    const failures = [{[name]:{$not:{$type:type}}}, {[name]:{$type:"array"}}];
    if (type === "string") failures.push({[name]:""});
    if (path.enumValues?.length) failures.push({[name]:{$nin:path.enumValues}});
    if (type === "number") failures.push({[name]:{$lt:0}}, {[name]:{$gt:Number.MAX_SAFE_INTEGER}});
    return {$or:failures};
  });
  if (model === StoreInventoryV2) {
    problems.push({stock_policy:"TRACKED",quantity_in_stock:{$not:{$type:"number"}}},
      {stock_policy:"TRACKED",quantity_in_stock:{$lt:0}},
      {stock_policy:{$ne:"TRACKED"},quantity_in_stock:{$ne:null}});
  }
  if (model === SupplierOrder) problems.push({$expr:{$ne:["$store","$quote.store"]}});
  return {$or:problems};
}

// Use the existing model validators for nested quotes, amounts, region names
// and publication rules. Raw checks above catch missing fields hidden by defaults.
async function schemaFailures(collection, model) {
  const failures = new Map();
  const cursor = collection.find({}, {
    projection: {"fulfillment.address":0, "fulfillment.recipient":0, shipping_draft:0,
      shipping_draft_history:0, access_history:0, vendor_assignment:0},
    batchSize:100, maxTimeMS:60000
  });
  for await (const row of cursor) {
    try {
      await model.hydrate(row).validate({validateModifiedOnly:false});
    } catch (error) {
      if (error.name !== "ValidationError" && error.name !== "CastError") throw error;
      const paths = Object.keys(error.errors || {}).map(path => path.replace(/\.\d+\./g,"[]."));
      // Only emit schema path names, never values, exception text or data keys.
      for (const path of new Set(paths.length ? paths : ["unknown"])) {
        const field = model.schema.path(path.replaceAll("[]","")) ? path : "unknown";
        failures.set(field,(failures.get(field) || 0)+1);
      }
    }
  }
  return failures;
}

async function countGroups(collection, stages) {
  const [result] = await collection.aggregate([...stages, {$count:"total"}],
    {allowDiskUse:false, maxTimeMS:60000}).toArray();
  return result?.total || 0;
}

async function inspect(db) {
  const metadata = await db.listCollections().toArray();
  const names = new Map(metadata.map(row => [row.name,row]));
  const blockers = [], create = [], indexes = [], counts = {};
  const hello = await db.command({hello:1});
  if (!(hello.setName || hello.msg === "isdbgrid") || !hello.logicalSessionTimeoutMinutes) {
    blockers.push("Checkout requires a replica set or sharded cluster with sessions");
  }
  for (const base of ["suppliers","items"]) {
    if (names.get(base)?.type !== "collection") blockers.push("Missing catalog collection " + base);
    else counts[base] = await db.collection(base).countDocuments({}, {maxTimeMS:60000});
  }
  for (const model of models) {
    const name = model.collection.name;
    const meta = names.get(name);
    const specs = indexSpecs(model);
    if (!meta) {
      create.push(name);
      indexes.push(...specs.map(spec => ({collection:name,spec})));
      continue;
    }
    if (meta.type !== "collection" || meta.options?.capped || meta.options?.collation || meta.options?.timeseries) {
      blockers.push(name + " has incompatible collection options");
      continue;
    }
    const collection = db.collection(name);
    const current = await collection.listIndexes().toArray();
    if (current.some(idx => idx.expireAfterSeconds !== undefined)) {
      blockers.push(name + " unexpected automatic document expiry");
    }
    counts[name] = await collection.countDocuments({}, {maxTimeMS:60000});
    const invalid = await collection.countDocuments(invalidFields(model),{maxTimeMS:60000});
    if (invalid) blockers.push(name + " invalid required fields or stock rules: " + invalid);
    const failures = await schemaFailures(collection,model);
    for (const [field,count] of failures) blockers.push(name + " model validation failures: " + field + " (" + count + ")");
    for (const [field,from] of Object.entries(references[name] || {})) {
      const missing = await countGroups(collection,[
        {$lookup:{from,localField:field,foreignField:"_id",as:"match",pipeline:[{$project:{_id:1}}]}},
        {$match:{"match.0":{$exists:false}}}
      ]);
      if (missing) blockers.push(name + " missing " + field + " references: " + missing);
    }
    for (const spec of specs) {
      const matches = current.filter(row => row.name === spec.name || sameKey(row.key,spec.key));
      if (matches.length && (matches.length !== 1 || !compatible(matches[0],spec))) {
        blockers.push(name + " conflicting index " + spec.name);
      } else if (!matches.length) {
        indexes.push({collection:name,spec});
      }
      if (!spec.unique) continue;
      const key = Object.fromEntries(Object.keys(spec.key).map(k => [k,"$"+k]));
      const duplicates = await countGroups(collection,[
        ...(spec.partialFilterExpression ? [{$match:spec.partialFilterExpression}] : []),
        {$group:{_id:key,n:{$sum:1}}}, {$match:{n:{$gt:1}}}
      ]);
      if (duplicates) blockers.push(name + " duplicate groups for " + spec.name + ": " + duplicates);
    }
  }
  const state = blockers.length ? "blocked" : create.length || indexes.length ? "changes_required" : "verified";
  return {database:db.databaseName,state,counts,blockers,create,indexes};
}

async function run(db, mode, log) {
  const plan = await inspect(db);
  log(plan);
  if (plan.state === "blocked") return 2;
  if (mode === "verify" && plan.state !== "verified") return 3;
  if (mode !== "apply" || plan.state === "verified") return 0;
  // Additive DDL only. A failed run can leave a subset of the planned changes.
  for (const name of plan.create) {
    await db.createCollection(name);
    log({created:name});
  }
  for (const {collection,spec} of plan.indexes) {
    const {key,...options} = spec;
    await db.collection(collection).createIndex(key,options);
    log({collection,index:spec.name});
  }
  const result = await inspect(db);
  log(result);
  return result.state === "verified" ? 0 : 2;
}

function target(uri,args) {
  const [mode,expected,confirmation] = args.length === 1 ? ["plan",args[0]] : args;
  if (!["plan","verify","apply"].includes(mode) || (args.length !== 1 && args.length !== (mode === "apply" ? 3 : 2))) {
    throw new Error("Invalid arguments");
  }
  const url = new URL(uri);
  const database = url.pathname.slice(1);
  const identity = url.host + "/" + database;
  if (!["mongodb:","mongodb+srv:"].includes(url.protocol) || !/^[a-zA-Z0-9_-]+$/.test(database) ||
      ["admin","local","config","test"].includes(database) || !url.host || url.hash || expected !== identity ||
      (mode === "apply" && confirmation !== "--create-only="+identity)) throw new Error("Target mismatch");
  return {mode,database};
}

async function main() {
  const uri = process.env.CHECKOUT_SCHEMA_URI;
  const {mode,database} = target(uri,process.argv.slice(2));
  const client = new mongoose.mongo.MongoClient(uri,{serverSelectionTimeoutMS:10000,readPreference:"primary"});
  try {
    await client.connect();
    process.exitCode = await run(client.db(database),mode,row => console.log(JSON.stringify(row)));
  } finally { await client.close(); }
}

if (require.main === module) main().catch(error => {
  // Driver messages may include credentials, document IDs or duplicate key values.
  console.error("Schema check failed. Check target, arguments, permissions and server status.",
    Number.isInteger(error.code) ? error.code : "");
  process.exitCode = 1;
});

module.exports = {run,target,inspect};
