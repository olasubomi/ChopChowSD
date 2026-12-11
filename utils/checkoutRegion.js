"use strict";

function isCheckoutRegion(value) {
  return typeof value === "string" && value.length <= 64 && /^[A-Z0-9]+(?:_[A-Z0-9]+)*$/.test(value);
}

module.exports = { isCheckoutRegion };
