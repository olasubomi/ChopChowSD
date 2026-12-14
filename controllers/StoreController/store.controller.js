const { Response } = require("http-status-codez");
const StoreService = require("../../services/storeService");
const { ErrorResponse, SuccessResponse } = require("../../lib/appResponse");
const { validId, verifiedActor, managedBy, profileScope, storeAccess } = require("../../utils/middleware/storeAuthorization");
const { listStoresForModeration, moderateStore } = require("../../repository/store");

const { shippingOverview } = require("../../services/shippingOverview");
const { storageEnabled } = require("../../services/supplierLeads");

const moderationStatuses = new Set(["PUBLIC", "PENDING", "REJECTED"]);

function managementError(res, error) {
  if (error.status) return res.status(error.status).json({ message: error.message });
  if (["CastError", "ValidationError"].includes(error.name)) return res.status(400).json({ message: "Invalid store details." });
  console.error("Store management failed", error.name, error.code || "");
  return res.status(500).json({ message: "Store management could not be completed." });
}

function storeResponse(res, store) {
  if (!store) return res.status(404).json({ message: "Store not found." });
  return res.status(Response.HTTP_ACCEPTED).json(new SuccessResponse(store));
}

function managementAccess({ canEditProfile, canManageStaff, canEditCurrency }) {
  return { canEditProfile, canManageStaff, canEditCurrency };
}

module.exports = {
  createStore: async (req, res) => {
    try {
      return storeResponse(res, await StoreService.createStore(req.body, req.files));
    } catch (error) {
      return managementError(res, error);
    }
  },

  updateStore: async (req, res) => {
    try {
      const scope = profileScope(req.params.storeId, req.storeActor, Object.hasOwn(req.body, "currency"));
      return storeResponse(res, await StoreService.updateStore(scope, req.body, req.files));
    } catch (error) {
      return managementError(res, error);
    }
  },

  claimStore: (req, res) => {
    if (!validId(req.params.id)) return res.status(400).json({ message: "Invalid store." });
    return res.status(409).json({ message: "Store claims are paused until private ownership proof submission is available." });
  },

  removeUserFromStore: async (req, res) => {
    if (!validId(req.params.userId)) return res.status(400).json({ message: "Invalid account." });
    try {
      const scope = profileScope(req.params.storeId, req.storeActor, true);
      return storeResponse(res, await StoreService.removeUserFromStore(req.params.userId, scope));
    } catch (error) {
      return managementError(res, error);
    }
  },

  getStores: async (req, res) => {
    try {
      const _req = {
        ...req.query,
        withPaginate: req.query?.hasOwnProperty('withPaginate') ? req.query.withPaginate === 'false' ? false : true : true,
        store_owner: {
          $ne: null
        }
      }
      const store = await StoreService.getStores(req.params.page, _req);
      if (store) {
        res.status(Response.HTTP_ACCEPTED).json(new SuccessResponse(store));
      } else {
        throw store;
      }
    } catch (error) {
      return res
        .status(error.code || Response.HTTP_INTERNAL_SERVER_ERROR)
        .json(new ErrorResponse(error));
    }
  },

  getManagedStore: async (req, res) => {
    try {
      const access = managementAccess(req.storeAccess);
      const scope = profileScope(req.params.storeId, req.storeActor, access.canManageStaff);
      const store = await StoreService.getSinglStore(scope, { management: true, staff: access.canManageStaff });
      if (store && access.canManageStaff && process.env.SHIPPING_OVERVIEW_STORE_ID) {
        const overview = await shippingOverview({
          store: req.params.storeId.toLowerCase(), actor: req.storeActor,
          owner: req.storeAccess.owner, pilot: process.env.SHIPPING_OVERVIEW_STORE_ID
        });
        if (overview) access.shippingOverview = { ...overview, leadStorage: storageEnabled() };
      }
      return storeResponse(res, store && { ...store, access });
    } catch (error) {
      return managementError(res, error);
    }
  },

  getStoreForModeration: async (req, res) => {
    if (!validId(req.params.storeId)) return res.status(400).json({ message: "Invalid store." });
    try {
      return storeResponse(res, await StoreService.getSinglStore({ _id: req.params.storeId }, { includeItems: true }));
    } catch (error) {
      return managementError(res, error);
    }
  },

  listStoresForModeration: async (req, res) => {
    const page = Number(req.params.page);
    if (!Number.isSafeInteger(page) || page < 1 || page > 10000) {
      return res.status(400).json({ message: "Invalid store page." });
    }
    try {
      return storeResponse(res, await listStoresForModeration(page, req.query));
    } catch (error) {
      return managementError(res, error);
    }
  },

  updateStoreModerationStatus: async (req, res) => {
    if (!validId(req.params.storeId)) return res.status(400).json({ message: "Invalid store." });
    const body = req.body ?? {};
    if (Object.keys(req.query ?? {}).length || Object.keys(body).length !== 1 || !moderationStatuses.has(body.status)) {
      return res.status(400).json({ message: "Choose Public, Pending or Rejected." });
    }
    try {
      return storeResponse(res, await moderateStore(req.params.storeId, body.status));
    } catch (error) {
      return managementError(res, error);
    }
  },

  getStore: async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const { storeId } = req.params;
      const actor = await verifiedActor(req);
      if (storeId === "user" && req.query.userId) {
        if (!validId(req.query.userId) || req.query.userId.toLowerCase() !== actor) {
          return res.status(403).json({ message: "Account access required." });
        }
        return storeResponse(res, await StoreService.getSinglStore({ store_owner: actor }, { management: true }));
      }
      if (!validId(storeId)) return res.status(400).json({ message: "Invalid store." });
      if (actor) {
        const access = await storeAccess(storeId, actor);
        if (access) {
          const scope = profileScope(storeId, actor, access.canManageStaff);
          const store = await StoreService.getSinglStore(scope, { management: true, staff: access.canManageStaff, includeItems: true });
          if (store) return storeResponse(res, { ...store, access: managementAccess(access) });
        }
      }
      return storeResponse(res, await StoreService.getSinglStore({ _id: storeId, status: "PUBLIC" }, { includeItems: true }));
    } catch (error) {
      return managementError(res, error);
    }
  },

  allSupplier: async (req, res) => {
    try {

      const store = await StoreService.allSupplier(req.params?.page || 1, req.query || {});
      if (store) {
        res.status(Response.HTTP_ACCEPTED).json(new SuccessResponse(store));
      } else {
        throw store;
      }
    } catch (error) {
      res
        .status(error?.code || Response.HTTP_INTERNAL_SERVER_ERROR)
        .json(new ErrorResponse(error));
    }
  },

  topSupplier: async (req, res) => {
    try {

      const store = await StoreService.topSupplierByComment();
      if (store) {
        res.status(Response.HTTP_ACCEPTED).json(new SuccessResponse(store));
      } else {
        throw store;
      }
    } catch (error) {
      res
        .status(error?.code || Response.HTTP_INTERNAL_SERVER_ERROR)
        .json(new ErrorResponse(error));
    }
  },

  queryStore: async (req, res) => {
    try {

      const store = await StoreService.getAllStore(req.params.name, req);
      if (store) {
        res.status(Response.HTTP_ACCEPTED).json(new SuccessResponse(store));
      } else {
        throw store;
      }
    } catch (error) {
      res
        .status(error?.code || Response.HTTP_INTERNAL_SERVER_ERROR)
        .json(new ErrorResponse(error));
    }
  },

  queryStoreByAddress: async (req, res) => {
    try {
      const store = await StoreService.getAllStoresByAddress(req.params.address, req.body);
      if (store) {
        res.status(Response.HTTP_ACCEPTED).json(new SuccessResponse(store));
      } else {
        throw store;
      }
    } catch (error) {
      res
        .status(error?.code || Response.HTTP_INTERNAL_SERVER_ERROR)
        .json(new ErrorResponse(error));
    }
  },

  addUserToStore: async (req, res) => {
    const { email } = req.body ?? {};
    const allowed = ["email", "first_name", "last_name", "number"];
    if (typeof email !== "string" || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) ||
        Object.keys(req.body).some(key => !allowed.includes(key))) {
      return res.status(400).json({ message: "Enter a valid existing account email." });
    }
    try {
      const scope = profileScope(req.params.storeId, req.storeActor, true);
      return storeResponse(res, await StoreService.addUserToStore(email.trim().toLowerCase(), scope));
    } catch (error) {
      return managementError(res, error);
    }
  },

  getAllStoresForAuser: async (req, res) => {
    try {
      return storeResponse(res, await StoreService.getAllUserStore(managedBy(req.storeActor)));
    } catch (error) {
      return managementError(res, error);
    }
  },

  deleteStore: (req, res) => res.status(409).json({ message: "Store deletion requires a dependency review." })
};
