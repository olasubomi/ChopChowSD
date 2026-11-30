const CartController = require("../controllers/CartController/cart.controller");
const verifyAuthentication = require("../utils/authentication/2.verifyTokenAuthenticator.js");

const router = require("express").Router();

router.use((req, res, next) => {
    if (!req.headers.authorization && !req.headers["x-access-token"]) return res.status(401).json({ message: "Sign in to use your saved cart" });
    return verifyAuthentication(req, res, next);
}, (req, res, next) => {
    if (!/^[a-f\d]{24}$/i.test(req.decoded?.id || "")) return res.status(401).json({ message: "Sign in to use your saved cart" });
    req.body = { ...req.body, user: { _id: req.decoded.id } };
    next();
});

router.post("/addtocart", CartController.addToCart);

router.post("/addMultipleItemsToCart", CartController.addMultipleToCart);

router.post("/removefromcart/", CartController.removeFromCart);

router.post("/cart", CartController.getCart);

router.post("/deletefromcart/", CartController.deleteFromCart);

router.post("/deletecart/", CartController.deleteCart);

module.exports = router;
