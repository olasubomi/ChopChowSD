const OrderController = require("../controllers/OrderController/order.controller");
const { router: checkout } = require("./checkout");

const router = require("express").Router();

router.use(checkout);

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