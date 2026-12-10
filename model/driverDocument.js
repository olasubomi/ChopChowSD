const mongoose = require("mongoose");
const schema = new mongoose.Schema({
  user: {type: mongoose.Schema.Types.ObjectId, ref:"User", required:true, immutable:true},
  document_type: {type:String, enum:["DRIVERS_LICENSE","VEHICLE_REGISTRATION","VEHICLE_INSURANCE"], required:true, immutable:true},
  storage_id: {type:String, required:true, select:false, immutable:true},
  jurisdiction: {type:String, required:true, trim:true, maxlength:200},
  expiry_date: {type:Date, required:true},
  verification_status: {type:String, enum:["PENDING","VERIFIED","REJECTED"], default:"PENDING"},
  verified_by: {type:mongoose.Schema.Types.ObjectId, ref:"User"},
  verified_at: Date
}, {timestamps:true, collection:"driver_documents"});
schema.index({user:1,document_type:1});
module.exports = mongoose.models.DriverDocument || mongoose.model("DriverDocument",schema);
