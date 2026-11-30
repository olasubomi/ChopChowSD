const Joi = require("joi");
const mongoose = require("mongoose");
const Schema = mongoose.Schema;

exports.Order = mongoose.model(
    "Order",
    new Schema(
        {
            total_order_price: { type: String },

            order_items: [
                {
                    type: mongoose.Types.ObjectId,
                    ref: "Order_items",
                },
            ],

            user: {
                type: mongoose.Types.ObjectId,
                ref: "User",
            },

            payment_transaction_id: { type: String }, //yet to validate

            customer_id: { type: String }, //yet to validate

            pickup_details: { type: String }, //yet to validate

            intermediaries_details: { type: String }, //need more clarifiaction on these

            delivery_details: { type: {} }, //yet to validate

            payment_details: { type: {} }, //yet to validate

            drivers_id: {
                type: mongoose.Types.ObjectId,
                ref: "User",
            },

            total: {
                type: Number,
                required: true,
                min: [0, 'Total must be a positive value'],
            },

            order_group: {
                type: mongoose.Types.ObjectId,
                ref: "OrderGroup",
            },

            pickup_or_delivery: {
                type: String, //Need More Clarity
            },

            Notification_status: {
                type: mongoose.Types.ObjectId,
                ref: "Notification_status", ///need more clarity
            },
            status: {
                type: String,
                required: true,
                default: "PENDING",
                enum: ["DELIVERED", "PENDING", "PROCESSED", "PICKEDUP"],
            },

            frequency_to_deliver: { type: String },

            supplier_confirmation_picture: { type: String },

            driver_confirmation_picture: { type: String },

            customer_confirmation_picture: { type: String },

            subtotal: {
                type: Number,
                required: true,
                min: [0, "Subtotal must be a positive value"],
            },
        },

        { timestamps: true }
    )
);

function validateOrder(order) {
    return Joi.object({
        user: Joi.string().hex().length(24),
        userId: Joi.string().hex().length(24),
        order_items: Joi.array().items(Joi.string().hex().length(24)),
        total: Joi.number().min(0).required(),
        subtotal: Joi.number().min(0).required(),
        status: Joi.string().valid("DELIVERED", "PENDING", "PROCESSED", "PICKEDUP"),
        checkout_group: Joi.string().hex().length(24),
        store: Joi.string().hex().length(24),
        currency: Joi.string().length(3)
    }).unknown(true).validate(order);
}
exports.validateOrder = validateOrder;
