"use strict";
const express = require("express");
const cors = require("cors");
const cookie = require("cookie-parser"); // cookies required for login authentication
require("dotenv").config();
const Crypto = require("crypto");
const path = require("path");
const bodyParser = require("body-parser");

exports.randomString = function (size = 15) {
  return Crypto.randomBytes(size).toString("base64").slice(0, size);
};

const config = require("./db/dbMongo/config/deployment").deployment(process.env);

// Log only configuration presence, never credential values.
console.log("Gmail API configuration:", [
  "GMAIL_OAUTH_CLIENT_ID",
  "GMAIL_OAUTH_CLIENT_SECRET",
  "GMAIL_OAUTH_REFRESH_TOKEN",
  "GMAIL_SENDER_EMAIL",
].every((key) => Boolean(process.env[key])) ? "present" : "incomplete");

const connected = require("./db/dbMongo/config/db_connection")(config);

const app = express();
const port = process.env.PORT || 5000;

const facebook = require("./routes/facebook");
const userRoutes = require("./routes/user");
const mealRoutes = require("./routes/meal");
const productRoutes = require("./routes/product");
const groceryRoutes = require("./routes/groceries");
const measurementRoutes = require("./routes/measurement");
const descriptionRoutes = require("./routes/descriptions");
const itemRoutes = require("./routes/item");
const categoryRoutes = require("./routes/category");
const storeRoutes = require("./routes/store");
const analyticsRoutes = require("./routes/analytics");
const inventoryRoutes = require("./routes/inventory");
const blogRoutes = require("./routes/blog");
const commentRoutes = require("./routes/comment");
const cartRoutes = require("./routes/cart");
const orderRoutes = require("./routes/order");
const { getDescription } = require("./repository/description");

//----------------------------------------------------------------------------------
app.set("view engine", "ejs");
if (config.staging) app.post("/api/order/stripe/webhook", express.raw({ type: "application/json", limit: "256kb" }), require("./routes/checkout").webhook);
app.use(express.json({ limit: "50mb" }));
app.use(cookie());

const corsOptions = {
  origin: function (origin, callback) {
    if (!origin || config.allowsOrigin(origin)) {
      callback(null, true);
    } else {
      callback(new Error("Not allowed by CORS"));
    }
  },
  methods: "GET,PUT,POST,DELETE,OPTIONS,PATCH",
  credentials: true,
};
app.use(cors(corsOptions));

app.use(bodyParser.urlencoded({ extended: true }));
app.use(bodyParser.json());

// Test route to throw an error
app.get("/error-test", (req, res, next) => {
  const err = new Error("Test error!");
  next(err);
});

//***********************************************************************************
if (config.staging) app.use("/api/order", require("./routes/checkout").router);
app.use("/api/order", orderRoutes);
app.use("/facebook", facebook);
app.use("/api/user", userRoutes);
app.use("/api/meals", mealRoutes);
app.use("/api/products", productRoutes);
app.use("/api/groceries", groceryRoutes);
app.use("/api/measurement", measurementRoutes);
app.use("/api/description", descriptionRoutes);
app.use("/api/categories", categoryRoutes);
app.use("/api/stores", storeRoutes);
app.use("/api/analytics", analyticsRoutes);
app.use("/api/inventory", inventoryRoutes);
app.use("/api/items", itemRoutes);
app.use("/api/comment", commentRoutes);
app.use("/api/cart", cartRoutes);
app.use("/api/blog", blogRoutes);

// Test multer logging
app.use((error, req, res, next) => {
  console.log("This is the rejected field ->", error.field);
  console.log(error);
  next(error); // Pass the error to the error handler
});

// Error handler middleware
const errorHandler = function (err, req, res, next) {
  console.error("Your error:");
  console.error(err);
  if (err.response?.data != null) {
    res.status(500).send(err.response.data);
  } else {
    res.status(500).send({
      error_code: "OTHER_ERROR",
      error_message: "I got some other message on the server.",
    });
  }
};
app.use(errorHandler);

connected.then(() => app.listen(port, () => console.log(`Listening on port ${port}`)));

// Recover paid or expired reservations even if the browser closes or a callback is missed.
let checkingPayments = false;
if (config.staging) setInterval(async () => {
  if (checkingPayments) return;
  checkingPayments = true;
  try { await require("./services/checkout").reconcile(); }
  catch { console.warn("Staging payment reconciliation will retry"); }
  finally { checkingPayments = false; }
}, 60000).unref();
