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

const { cartOffers } = require("./checkout");
const { objectId, reject } = require("./checkoutQuote");
const { ObjectId } = mongoose.Types;

function normalizeStore(value) {
    const id = value?._id || value;
    if (!id || (Array.isArray(id) && !id.length)) return null;
    if (Array.isArray(id) && id.length === 1) return normalizeStore(id[0]);
    if (!/^[a-f\d]{24}$/i.test(String(id))) reject(400, "Invalid supplier");
    return new ObjectId(String(id));
}

class CartService {
    static async addToCart(payload) {
        await this.addLines(payload.user, [payload]);
        return { message: "Added to cart successfully" };
    }

    static async addMultipleItemsToCart(payload) {
        await this.addLines(payload.user, payload.items);
        return { message: "Items processed successfully" };
    }

    static async addLines(customer, items) {
        const userId = new ObjectId(customer?._id || customer);
        const user = await findUser({ _id: userId });
        if (!user?.isVerified) reject(403, "A verified customer is required");
        if (!Array.isArray(items) || !items.length || items.length > 100) reject(400, "Choose 1 to 100 cart lines");
        const lines = new Map();
        const selected = new Set();
        for (const input of items) {
            const item = objectId(input?.item);
            const storeId = normalizeStore(input.storeId);
            const key = item + ":" + storeId;
            const count = Number(input.quantity ?? 1);
            if (!Number.isSafeInteger(count) || count < 1 || count > 999) reject(400, "Invalid quantity");
            const quantity = (lines.get(key)?.quantity || 0) + count;
            if (storeId) selected.add(item);
            lines.set(key, { ...input, user: userId, item, storeId, quantity });
        }
        const offers = selected.size ? await cartOffers([...selected]) : new Map();
        const links = await findCartUser({ user: userId });
        const owned = { $in: links.map(link => link.cart_items) };

        // Validate the entire request before changing any saved lines. Storeless drafts
        // remain separate until the customer chooses a supplier.
        const changes = [];
        for (const [key, line] of lines) {
            const offer = offers.get(key);
            if (line.storeId && !offer) reject(409, "This supplier offer is unavailable");
            const existing = await findOrderList({ _id: owned, item: new ObjectId(line.item),
                store: line.storeId ? [line.storeId] : { $size: 0 } });
            const limit = offer?.limit ?? 999;
            if ((existing?.quantity_of_item || 0) + line.quantity > limit) reject(409, "Requested quantity unavailable");
            changes.push({ line, existing, offer, limit });
        }
        for (const { line, existing, offer, limit } of changes) {
            if (!existing) {
                await addToCartList({ ...line, ...offer?.fields });
                continue;
            }
            const update = { $inc: { quantity_of_item: line.quantity } };
            if (offer) update.$set = offer.fields;
            const saved = await updateItem({ _id: existing._id, quantity_of_item: { $lte: limit - line.quantity } }, update);
            if (!saved) reject(409, "Cart changed. Review your cart and try again");
        }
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
