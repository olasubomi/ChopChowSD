const router = require("express").Router();
const StoreController = require("../controllers/StoreController/store.controller");
const { uploadToCloudinary } = require("../utils/middleware/multer-s3-middleware.js");
const {
  requireVerifiedActor, requireStoreModerator, requireStoreAccess, requireSelf, restrictStoreUpdate, restrictStoreCreate
} = require("../utils/middleware/storeAuthorization");

const { directory } = require("../services/supplierLeads");
const owner = requireStoreAccess(true);
const editor = requireStoreAccess();
const photos = uploadToCloudinary.fields([
  { name: "profile_picture", maxCount: 1 }, { name: "background_picture", maxCount: 1 }
]);

router.use(require("./storeInventory"));
router.post("/createstore", requireVerifiedActor, photos, restrictStoreCreate, StoreController.createStore);
router.get("/manage/:storeId", requireVerifiedActor, editor, StoreController.getManagedStore);
const { planner } = require("../services/shippingPlan");
router.route("/manage/:storeId/shipping-plan").get(requireVerifiedActor, owner, planner)
  .post(requireVerifiedActor, owner, planner).put(requireVerifiedActor, owner, planner);
router.get("/manage/:storeId/supplier-leads", requireVerifiedActor, owner, directory);
router.put("/manage/:storeId/supplier-leads", requireVerifiedActor, owner, directory);
const { permissions } = require("../services/supplierPermissions");
router.get("/moderation/:storeId/permissions", requireVerifiedActor, requireStoreModerator, permissions);
router.patch("/moderation/:storeId/permissions", requireVerifiedActor, requireStoreModerator, permissions);
router.get("/moderation/list/:page", requireVerifiedActor, requireStoreModerator, StoreController.listStoresForModeration);
router.get("/moderation/:storeId", requireVerifiedActor, requireStoreModerator, StoreController.getStoreForModeration);
router.patch("/moderation/:storeId/status", requireVerifiedActor, requireStoreModerator, StoreController.updateStoreModerationStatus);
router.get("/getstore/:storeId", StoreController.getStore);
router.get("/all-supplier/:page", StoreController.allSupplier);
router.get("/top-supplier", StoreController.topSupplier);
router.get("/getallstores/:page", StoreController.getStores);
router.get("/store/:name", StoreController.queryStore);
router.post("/list/:address", StoreController.queryStoreByAddress);
router.post("/add-user/:storeId", requireVerifiedActor, owner, StoreController.addUserToStore);
router.patch("/claimstore/:id", requireVerifiedActor, StoreController.claimStore);
router.delete("/removeuser/:userId/:storeId", requireVerifiedActor, owner, StoreController.removeUserFromStore);
router.get("/user/:userId", requireVerifiedActor, requireSelf, StoreController.getAllStoresForAuser);
router.put("/updatestore/:storeId", requireVerifiedActor, editor, photos, restrictStoreUpdate, StoreController.updateStore);
router.delete("/deletestore/:storeId", requireVerifiedActor, owner, StoreController.deleteStore);

module.exports = router;
