"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {requireSelf,restrictStoreCreate,restrictStoreUpdate,blockUnsafeDeletion,requireVerifiedActor} = require("../utils/middleware/storeAuthorization");
const actor = "aaaaaaaaaaaaaaaaaaaaaaaa";
const other = "bbbbbbbbbbbbbbbbbbbbbbbb";
function invoke(fn, req) {
  const result = {status:200,passed:false};
  const res = {status(code){result.status=code;return this;},json(body){result.body=body;return this;}};
  fn(req,res,()=>{result.passed=true;});
  return result;
}
test("management reads are self scoped",()=>{
  assert.equal(invoke(requireSelf,{params:{userId:other},storeActor:actor}).status,403);
  assert.equal(invoke(requireSelf,{params:{userId:actor},storeActor:actor}).passed,true);
});
test("store creation binds owner and pending status",()=>{
  const req={body:{store_name:"Example"},storeActor:actor};
  assert.equal(invoke(restrictStoreCreate,req).passed,true);
  assert.equal(req.body.store_owner,actor);
  assert.equal(req.body.status,"PENDING");
  assert.equal(invoke(restrictStoreCreate,{body:{store_owner:other},storeActor:actor}).status,403);
  assert.equal(invoke(restrictStoreCreate,{body:{store_sub_admins:[other]},storeActor:actor}).status,400);
});
test("store update rejects role and query overrides",()=>{
  for(const body of [{store_owner:other},{store_sub_admins:[other]},{status:"PUBLIC"},{$set:{store_owner:other}}]){
    assert.equal(invoke(restrictStoreUpdate,{body,query:{}}).status,400);
  }
  assert.equal(invoke(restrictStoreUpdate,{body:{store_name:"Example"},query:{_id:other}}).status,400);
  assert.equal(invoke(restrictStoreUpdate,{body:{store_name:"Example"},query:{}}).passed,true);
});
test("missing authentication is rejected",()=>{
  assert.equal(invoke(requireVerifiedActor,{headers:{}}).status,401);
});
test("hard deletion remains blocked",()=>{
  assert.equal(invoke(blockUnsafeDeletion,{}).status,409);
});
