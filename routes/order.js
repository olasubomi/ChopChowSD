const OrderController = require("../controllers/OrderController/order.controller");
const verifyAuthentication = require("../utils/authentication/2.verifyTokenAuthenticator.js");

const router = require("express").Router();

router.post(
    "/createOrder", (req, res, next) => {
        if (!req.headers.authorization && !req.headers["x-access-token"]) {
            return res.status(401).json({ message: "Sign in to place an order" });
        }
        return verifyAuthentication(req, res, next);
    }, OrderController.addToOrderList
);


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