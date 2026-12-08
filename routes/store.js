const router = require("express").Router();
const StoreController = require("../controllers/StoreController/store.controller");
const verifyAuthentication = require("../utils/authentication/2.verifyTokenAuthenticator.js");
const { upload } = require("../utils/middleware");
const { protect } = require('../utils/middleware/authmiddleware')
const { uploadToCloudinary } = require('../utils/middleware/multer-s3-middleware.js');

router.use(require("./storeInventory"));
const { requireVerifiedActor, requireStoreOwner, restrictStoreUpdate, requireSelf, restrictStoreCreate, blockUnsafeDeletion } = require("../utils/middleware/storeAuthorization");

//store routes
router.post(
  "/createstore",
  protect,
  requireVerifiedActor,
  uploadToCloudinary.any(),
  restrictStoreCreate,
  StoreController.createStore
);

router.get("/getstore/:storeId", StoreController.getStore);
router.get("/all-supplier/:page", StoreController.allSupplier);
router.get("/top-supplier", StoreController.topSupplier);
router.get("/getallstores/:page", StoreController.getStores); // sort by location/rating
router.get("/store/:name", StoreController.queryStore);
router.post("/list/:address", StoreController.queryStoreByAddress);
router.post("/add-user/:storeId", requireVerifiedActor, requireStoreOwner, StoreController.addUserToStore);
router.patch('/claimstore/:id', requireVerifiedActor, StoreController.claimStore)
router.delete('/removeuser/:userId/:storeId', requireVerifiedActor, requireStoreOwner, StoreController.removeUserFromStore)


router.get('/user/:userId', requireVerifiedActor, requireSelf, StoreController.getAllStoresForAuser)

router.put(
  "/updatestore/:storeId",
  requireVerifiedActor,
  requireStoreOwner,
  uploadToCloudinary.any(),
  restrictStoreUpdate,
  StoreController.updateStore
);

router.delete(
  "/deletestore/:storeId",
  requireVerifiedActor,
  requireStoreOwner,
  blockUnsafeDeletion
);

module.exports = router;
