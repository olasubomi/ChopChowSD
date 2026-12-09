const test = require("node:test");
const assert = require("node:assert/strict");
const {profileUpdate} = require("../utils/profileFields");
test("allows existing profile and driver registration fields", () => {
  const payload = {newsletter_subscription:false,driver_car_model:"Example",driver_hours:[]};
  assert.deepEqual(profileUpdate(payload), {$set:payload});
});
test("rejects privilege changes and update operators", () => {
  for (const key of ["user_type","driver_status","super_app_admin","sub_app_admin","sub_store_admin","isVerified","email_verified","driver_store_affiliations","password","tokens","$set","user_type.0","email","phone_number_verified"]) {
    assert.throws(() => profileUpdate({[key]:true}), {code:400});
  }
});
