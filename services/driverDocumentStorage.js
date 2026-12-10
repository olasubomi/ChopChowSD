const multer = require("multer");
const { randomUUID } = require("node:crypto");
const { cloudinary } = require("../utils/middleware/multer-s3-middleware");
const DriverDocument = require("../model/driverDocument");
const upload = multer({storage:multer.memoryStorage(),limits:{fileSize:5*1024*1024,files:1,fields:3,parts:4}}).single("document");
function isPdf(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length > 5 && buffer.subarray(0,5).toString("ascii") === "%PDF-";
}
async function uploadDocument(req,res,next) {
  let storageId;
  try {
    if (process.env.PRIVATE_DRIVER_DOCUMENTS_ENABLED !== "true") return res.status(503).json({message:"Private document storage is not enabled."});
    const {document_type,jurisdiction,expiry_date} = req.body || {};
    if (!["DRIVERS_LICENSE","VEHICLE_REGISTRATION","VEHICLE_INSURANCE"].includes(document_type) || typeof jurisdiction !== "string" || !jurisdiction.trim() || jurisdiction.length > 200 || typeof expiry_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(expiry_date) || !Number.isFinite(Date.parse(expiry_date)) || new Date(expiry_date).toISOString().slice(0,10) !== expiry_date || expiry_date <= new Date().toISOString().slice(0,10)) return res.status(400).json({message:"Valid document type, jurisdiction and future expiration required."});
    if (!req.file || req.file.mimetype !== "application/pdf" || !isPdf(req.file.buffer)) return res.status(400).json({message:"Upload a PDF document up to 5 MB."});
    const id = "private_driver_documents/" + randomUUID() + ".pdf";
    const result = await new Promise((resolve,reject) => {
      cloudinary.uploader.upload_stream({resource_type:"raw",type:"authenticated",public_id:id,overwrite:false},(err,data)=>err?reject(err):resolve(data)).end(req.file.buffer);
    });
    storageId = result.public_id;
    if (result.type !== "authenticated" || result.resource_type !== "raw" || storageId !== id) throw new Error("Private storage configuration mismatch");
    const doc = await DriverDocument.create({user:req.storeActor,document_type,jurisdiction,expiry_date,storage_id:storageId});
    storageId = undefined;
    return res.status(201).json({id:doc.id,document_type:doc.document_type,jurisdiction:doc.jurisdiction,expiry_date:doc.expiry_date,verification_status:doc.verification_status});
  } catch(error) {
    if(storageId) await cloudinary.uploader.destroy(storageId,{resource_type:"raw",type:"authenticated"}).catch(()=>{});
    return res.status(500).json({message:"Document upload failed."});
  }
}
async function listOwnDocuments(req,res,next) {
  try {
    const documents = await DriverDocument.find({user:req.storeActor}).select("document_type jurisdiction expiry_date verification_status createdAt").sort({createdAt:-1}).lean();
    res.set("Cache-Control","no-store").json({documents});
  } catch(error) {next(error);}
}
const {User} = require("../db/dbMongo/config/db_buildSchema");
async function authorizedDocument(req) {
  if (!/^[a-f0-9]{24}$/i.test(req.params.documentId)) return null;
  const actor = await User.findById(req.storeActor).select("super_app_admin").lean();
  if (!actor) return null;
  const filter = {_id:req.params.documentId};
  if (actor.super_app_admin !== true) filter.user = req.storeActor;
  return DriverDocument.findOne(filter).select("+storage_id");
}
async function documentDownload(req,res,next) {
  try {
    if (process.env.PRIVATE_DRIVER_DOCUMENTS_ENABLED !== "true") return res.status(503).json({message:"Private document storage is not enabled."});
    const doc = await authorizedDocument(req);
    if (!doc) return res.status(404).json({message:"Document not found."});
    const url = cloudinary.utils.private_download_url(doc.storage_id, "", {resource_type:"raw",type:"authenticated",expires_at:Math.floor(Date.now()/1000)+60,attachment:true});
    res.set("Cache-Control","no-store").json({download_url:url,expires_in:60});
  } catch(error) {next(error);}
}
async function verifyDocument(req,res,next) {
  try {
    if (process.env.PRIVATE_DRIVER_DOCUMENTS_ENABLED !== "true") return res.status(503).json({message:"Private document storage is not enabled."});
    const admin = await User.exists({_id:req.storeActor,super_app_admin:true});
    if (!admin) return res.status(403).json({message:"Administrator access required."});
    if (!/^[a-f0-9]{24}$/i.test(req.params.documentId) || !["VERIFIED","REJECTED"].includes(req.body?.verification_status) || Object.keys(req.body).length !== 1) return res.status(400).json({message:"Invalid review."});
    const filter = {_id:req.params.documentId,user:{$ne:req.storeActor},verification_status:"PENDING"};
    if(req.body.verification_status === "VERIFIED") filter.expiry_date = {$gt:new Date()};
    const doc = await DriverDocument.findOneAndUpdate(filter,{$set:{verification_status:req.body.verification_status,verified_by:req.storeActor,verified_at:new Date()}},{new:true}).select("document_type verification_status expiry_date");
    if (!doc) return res.status(409).json({message:"Document unavailable for review."});
    res.set("Cache-Control","no-store").json({document:doc});
  } catch(error) {next(error);}
}
module.exports={upload,uploadDocument,listOwnDocuments,isPdf,documentDownload,verifyDocument};
