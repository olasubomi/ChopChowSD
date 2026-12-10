const { User } = require("../db/dbMongo/config/db_buildSchema");
const requiredText = ["driver_car_model","driver_car_color","driver_car_plate_number","driver_vehicle_registration_jurisdiction","driver_insurance_jurisdiction"];
function missingFields(user) {
  return [...requiredText.filter(key => typeof user[key] !== "string" || !user[key].trim()),
    ...(!Array.isArray(user.driver_hours) || !user.driver_hours.length ? ["driver_hours"] : []),
    ...(!Array.isArray(user.driver_order_regions) || !user.driver_order_regions.some(x => typeof x === "string" && x.trim()) ? ["driver_order_regions"] : [])];
}
async function submitApplication(req,res,next) {
  try {
    if (Object.keys(req.body || {}).length) return res.status(400).json({message:"Save driver profile details before submitting."});
    const user = await User.findById(req.storeActor).select("driver_status driver_vehicle_registration_jurisdiction driver_insurance_jurisdiction driver_car_model driver_car_color driver_car_plate_number driver_hours driver_order_regions").lean();
    if (!user) return res.status(404).json({message:"Account not found."});
    if (user.driver_status === "PENDING") return res.json({driver_status:"PENDING"});
    if (user.driver_status && !["NOT_REGISTERED","REJECTED"].includes(user.driver_status)) return res.status(409).json({message:"Application cannot be submitted in its current status."});
    const missing = missingFields(user);
    if (missing.length) return res.status(400).json({message:"Complete driver profile details.",missing});
    const updated = await User.findOneAndUpdate({_id:req.storeActor,$or:[{driver_status:{$exists:false}},{driver_status:{$in:["NOT_REGISTERED","REJECTED"]}}]},{$set:{driver_status:"PENDING",driver_application_submitted_at:new Date()}},{new:true}).select("driver_status");
    if (!updated) return res.status(409).json({message:"Application status changed. Refresh and try again."});
    return res.json({driver_status:updated.driver_status});
  } catch(error) {next(error);}
}
module.exports = {missingFields,submitApplication};
