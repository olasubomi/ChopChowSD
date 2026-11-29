const mongoose = require("mongoose");

// Shared top-level editable fields. Ingredient operational fields are handled
// separately until legacy pricing and availability dependencies are audited.
function itemContentFields() {
  return {
    item_name: { type: String, required: true },

    item_images: [{ type: String }],

    itemImage0: { type: String },

    itemImage1: { type: String },

    itemImage2: { type: String },

    itemImage3: { type: String },

    item_intro: { type: String },

    item_categories: [{ type: mongoose.Types.ObjectId, ref: "Category" }],

    hidden_ingredients_in_product: [{ type: String }],

    item_type: {
      type: String,
      enum: ["Meal", "Product", "Utensil", "Other"],
      required: true,
    },

    formatted_ingredients: [{ type: String }],

    product_size: { type: String },

    product_description: [{ type: String }],


    meal_prep_time: { type: String },

    meal_prep_time: Joi.string().optional(),

    meal_cook_time: { type: String },

    meal_chef: { type: String },

    meal_servings: { type: String },

    meal_formatted_instructions: [{ type: Object }],

    meal_kitchen_utensils: [{ type: String }],

    meal_tips: [{ type: String }],

    meal_image_or_video_content1: { type: String },

    meal_image_or_video_content2: { type: String },

    meal_image_or_video_content3: { type: String },

    meal_image_or_video_content4: { type: String },

    meal_image_or_video_content5: { type: String },

    meal_image_or_video_content6: { type: String },

    item_description: [
      {
        type: mongoose.Types.ObjectId,
        ref: "item_description",
      },
    ],
  };
}

module.exports = { itemContentFields };
