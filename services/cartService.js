const {
    findCartUser,
    addToCartList,
    updateItem,
    deleteCartItem,
    deleteCart,
    GetAllCartItems,
    findOrderList,
} = require("../repository/cart");
const { findUser } = require("../repository/user");
const mongoose = require("mongoose");

const { ObjectId } = mongoose.Types;

function normalizeStore(value) {
    const id = value?._id || value;
    if (!id || (Array.isArray(id) && !id.length)) return null;
    if (Array.isArray(id) && id.length === 1) return normalizeStore(id[0]);
    if (!/^[a-f\d]{24}$/i.test(String(id))) throw new Error("Invalid supplier");
    return new ObjectId(String(id));
}

class CartService {
    static async addToCart(payload) {
        const userId = new ObjectId(payload.user?._id || payload.user);
        const user = await findUser({ _id: userId });
        if (!user?.isVerified) throw new Error("A verified customer is required");
        const quantity = Number(payload.quantity || 1);
        if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 999) throw new Error("Invalid quantity");
        const store = normalizeStore(payload.storeId);
        const links = await findCartUser({ user: userId });
        const line = await findOrderList({ _id: { $in: links.map(link => link.cart_items) },
            item: new ObjectId(payload.item), store: store || { $size: 0 } });
        if (line) {
            await updateItem({ _id: line._id }, { $inc: { quantity_of_item: quantity } });
        } else {
            await addToCartList({ ...payload, user: userId, quantity, storeId: store });
        }
        return { message: "Added to cart successfully" };
    }

    static async addMultipleItemsToCart(payload) {
        for (const item of payload.items) await this.addToCart({ ...item, user: payload.user });
        return { message: "Items processed successfully" };
    }

    static async changeLine(payload, removeEntireLine) {
        const user = await findUser({ _id: new ObjectId(payload.user?._id || payload.user) });
        if (!user?.isVerified) throw new Error("A verified customer is required");
        const links = await findCartUser({ user: user._id });
        const owned = { $in: links.map(link => link.cart_items) };
        const store = normalizeStore(payload.storeId);
        const match = { item: new ObjectId(payload.item) };
        if (Object.hasOwn(payload, "storeId")) match.store = store || { $size: 0 };
        const line = await findOrderList({ _id: owned, $or: [{ _id: new ObjectId(payload.item) }, match] });
        if (line) {
            if (removeEntireLine || line.quantity_of_item <= 1) await deleteCartItem(line._id);
            else await updateItem({ _id: line._id, quantity_of_item: { $gt: 1 } }, { $inc: { quantity_of_item: -1 } });
        }
        return { message: "Cart updated" };
    }

    static removeFromCart(payload) { return this.changeLine(payload, false); }
    static DeleteFromCart(payload) { return this.changeLine(payload, true); }

    static async DeleteCart(payload) {
        try {
            const userId = new ObjectId(payload.user._id);
            const userExist = await findUser({ _id: userId });

            if (userExist && userExist.isVerified) {
                const confirmUserCart = await findCartUser({ user: userExist._id });
                if (confirmUserCart.length > 0) {
                    return await deleteCart(userId);
                } else {
                    return {
                        message: "Cart is empty",
                    };
                }
            } else {
                return {
                    message: "User doesn't exist",
                };
            }
        } catch (error) {
            throw error;
        }
    }

    static async GetCart(payload) {
        try {
            const user = new ObjectId(payload.user._id);
            const userExist = await findUser({ _id: user });

            if (userExist && userExist.isVerified) {
                const confirmUserCart = await findCartUser({ user: userExist._id });
                if (confirmUserCart.length > 0) {
                    let payload = await GetAllCartItems(userExist._id);
                    return {
                        data: payload,
                        message: "Cart Successfully Fetched",
                    };
                } else {
                    return {
                        message: "Cart is empty",
                    };
                }
            } else {
                return {
                    message: "User doesn't exist",
                };
            }
        } catch (error) {
            throw error;
        }
    }
}

module.exports = CartService;
