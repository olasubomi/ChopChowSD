const OrderController = require("../controllers/OrderController/order.controller");

const router = require("express").Router();


router.get(
    "/order", OrderController.getMyOrder
);

router.delete(
    "/deletemyorderbyid/:id", OrderController.removeFromMyOrderList
);

router.delete(
    "/deleteorder", OrderController.deleteMyOrders
);

module.exports = router;