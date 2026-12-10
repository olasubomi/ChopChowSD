const editable = new Set(["first_name","last_name","username","profile_picture","date_of_birth","newsletter_subscription","email_notifications","driver_hours","driver_vehicle_registration_jurisdiction","driver_insurance_jurisdiction","driver_car_type","driver_car_color","driver_car_plate_number","driver_car_picture","driver_car_make","driver_car_model","driver_car_year","driver_order_regions","driver_address","address","delivery_addresses"]);
function profileUpdate(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw Object.assign(new Error("Invalid profile update"), {code:400});
  const keys = Object.keys(payload);
  if (!keys.length || keys.some(key => !editable.has(key))) throw Object.assign(new Error("Unsupported profile field"), {code:400});
  return {$set: Object.fromEntries(keys.map(key => [key,payload[key]]))};
}
module.exports = {profileUpdate};
