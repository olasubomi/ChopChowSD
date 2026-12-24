"use strict";
const mongoose = require("mongoose");

module.exports = function connect(config) {
  mongoose.set("debug", config.staging && process.env.NODE_ENV !== "production" && process.env.MONGOOSE_DEBUG === "true");
  mongoose.set("strictQuery", false);
  mongoose.Promise = require("bluebird");
  mongoose.connection.on("error", () => console.error("MongoDB connection error"));
  return mongoose.connect(config.uri, config.options).then(() => {
    console.log("Connected to MongoDB");
  }).catch(() => {
    console.error("MongoDB startup failed");
    process.exit(1);
  });
};
