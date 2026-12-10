"use strict";

const editable = new Set([
  "first_name", "last_name", "username", "profile_picture", "date_of_birth",
  "newsletter_subscription", "email_notifications", "address", "delivery_addresses",
  "driver_hours", "driver_car_type", "driver_car_color", "driver_car_plate_number", "driver_car_picture",
  "driver_car_make", "driver_car_model", "driver_car_year", "driver_order_regions", "driver_address"
]);

function profileUpdate(payload) {
  const fields = payload && typeof payload === "object" && !Array.isArray(payload) ? Object.keys(payload) : [];
  if (!fields.length || fields.some(field => !editable.has(field))) {
    throw Object.assign(new Error("Unsupported profile field."), { code: 400 });
  }
  return { $set: Object.fromEntries(fields.map(field => [field, payload[field]])) };
}

module.exports = { profileUpdate };
