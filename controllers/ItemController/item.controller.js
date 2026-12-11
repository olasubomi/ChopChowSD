const { Response } = require("http-status-codez");
const ItemService = require("../../services/itemServices");
const { isCatalogAdmin, itemReadScope, ITEM_STATUSES } = require("../../utils/itemLifecycle");

function detailScope(actor) {
  if (isCatalogAdmin(actor)) return {};
  return actor ? { $or: [{ "item_status.0.status": "Public" }, { user: actor._id }] }
    : { "item_status.0.status": "Public" };
}

function listFilters(req) {
  const query = {};
  for (const key of ["user", "name", "type", "status", "limit", "createdAt", "average_rating", "item_name", "item_price", "startsWith", "withPaginate"]) {
    if (typeof req.query[key] === "string") query[key] = req.query[key];
  }
  const scope = itemReadScope(req.itemActor, query.user);
  if (scope["item_status.0.status"]) query.status = "Public";
  if (query.status && query.status !== "all" && !ITEM_STATUSES.includes(query.status)) query.status = "Public";
  return query;
}
const { ErrorResponse, SuccessResponse } = require("../../lib/appResponse");

module.exports = {
  createItem: async (req, res) => {
    try {
      req.body.user = String(req.itemActor._id);
      const item = await ItemService.createItem(req.body, req.files, res, { ...req.query, editFilter: req.itemEditFilter });
      if (res.headersSent) return;
      if (!item) return res.status(409).json({ message: "Item could not be saved" });
      if (item) {
        res.status(Response.HTTP_ACCEPTED).json(new SuccessResponse(item));
      } else {
        throw item;
      }
    } catch (error) {
      return res
        .status(error?.code || Response.HTTP_INTERNAL_SERVER_ERROR)
        .json(new ErrorResponse(error));
    }
  },

  videoTranscription: async (req, res) => {
    try {
      const item = await ItemService.processVideo(req, res);
      if (item) {
        res.status(Response.HTTP_ACCEPTED).json(new SuccessResponse(item));
      } else {
        throw item;
      }
    } catch (error) {
      return res
        .status(error?.code || Response.HTTP_INTERNAL_SERVER_ERROR)
        .json(new ErrorResponse(error));
    }
  },

  productImage: async (req, res) => {
    try {
      const item = await ItemService.extractProductImageContent(req, res);
      if (item) {
        res.status(Response.HTTP_ACCEPTED).json(new SuccessResponse(item));
      } else {
        throw item;
      }
    } catch (error) {
      return res
        .status(error?.code || Response.HTTP_INTERNAL_SERVER_ERROR)
        .json(new ErrorResponse(error));
    }
  },

  getAllItems: async (req, res) => {
    try {
      const items = await ItemService.getAllItems(
        req.params.page,
        listFilters(req));
      if (items) {
        res.status(Response.HTTP_ACCEPTED).json(new SuccessResponse(items));
      } else {
        throw items;
      }
    } catch (error) {
      res
        .status(error?.code || Response.HTTP_INTERNAL_SERVER_ERROR)
        .json(new ErrorResponse(error));
    }
  },

  getOneUserItem: async (req, res) => {
    try {
      const items = await ItemService.getItemForOneUser(
        req.params.userId, itemReadScope(req.itemActor, req.params.userId));
      if (items) {
        res.status(Response.HTTP_ACCEPTED).json(new SuccessResponse(items));
      } else {
        throw items;
      }
    } catch (error) {
      res
        .status(error?.code || Response.HTTP_INTERNAL_SERVER_ERROR)
        .json(new ErrorResponse(error));
    }
  },

  getStoreItems: async (req, res) => {
    try {
      const storeItems = await ItemService.getAllStoreItems(
        {
          store_available: req.params.storeId,
          "item_status.0.status": "Public",
        },
        res
      );
      if (storeItems) {
        res
          .status(Response.HTTP_ACCEPTED)
          .json(new SuccessResponse(storeItems));
      } else {
        throw storeItems;
      }
    } catch (error) {
      res
        .status(error?.code || Response.HTTP_INTERNAL_SERVER_ERROR)
        .json(new ErrorResponse(error));
    }
  },
  filterUserItemByName: async (req, res) => {
    try {
      const storeItems = await ItemService.getStoresByUsername(
        req.params.name || ""
      );
      if (storeItems) {
        res
          .status(Response.HTTP_ACCEPTED)
          .json(new SuccessResponse(storeItems));
      } else {
        throw storeItems;
      }
    } catch (error) {
      res
        .status(error?.code || Response.HTTP_INTERNAL_SERVER_ERROR)
        .json(new ErrorResponse(error));
    }
  },

  getUserItems: async (req, res) => {
    try {
      let query = {
        user: typeof req.query.userId === 'string' ? req.query.userId : null,
        type: req.query.type || '',
        page: req.params.page,
        limit: req.query.limit || {},
        filterBy: itemReadScope(req.itemActor, req.query.userId),

      }
      if (req.query.item_name) {
        query.filterBy = {
          ...query.filterBy,
          item_name: { $regex: req.query.item_name, $options: "i" },

        }
      }
      const userItems = await ItemService.getAllUserItems(
        query,
        res
      );
      if (userItems) {
        res.status(Response.HTTP_ACCEPTED).json(new SuccessResponse(userItems));
      } else {
        throw userItems;
      }
    } catch (error) {
      console.log(error);
    }
  },

  getCategoryItems: async (req, res) => {
    try {
      const categoryItems = await ItemService.getAllCategoryItems(
        {
          item_categories: req.params.categoryId,
          "item_status.0.status": "Public",
        },
        res
      );
      if (categoryItems) {
        res
          .status(Response.HTTP_ACCEPTED)
          .json(new SuccessResponse(categoryItems));
      } else {
        throw categoryItems;
      }
    } catch (error) {
      console.log(error);
    }
  },

  getOneItem: async (req, res) => {
    try {
      console.log('id', req.params.id)
      const categoryItems = await ItemService.getOneItem(
        {
          item_name: req.params.name,
          ...(typeof req.query._id === 'string' ? { _id: req.query._id } : {}),
          ...detailScope(req.itemActor)
        },
        res
      );
      if (categoryItems) {
        res
          .status(Response.HTTP_ACCEPTED)
          .json(new SuccessResponse(categoryItems));
      } else {
        throw categoryItems;
      }
    } catch (error) {
      console.log(error);
    }
  },
  getOneItemById: async (req, res) => {
    try {
      console.log('id', req.params.id)
      const categoryItems = await ItemService.getOneItem(
        {
          _id: req.params.id,
          ...detailScope(req.itemActor),
        },
        res
      );
      if (categoryItems) {
        res
          .status(Response.HTTP_ACCEPTED)
          .json(new SuccessResponse(categoryItems));
      } else {
        throw categoryItems;
      }
    } catch (error) {
      console.log(error);
    }
  },
  filterItem: async (req, res) => {
    try {
      console.log('id', req.query)
      const categoryItems = await ItemService.filterUserItem(
        req.params.name,
        req.query
      );
      if (categoryItems) {
        res
          .status(Response.HTTP_ACCEPTED)
          .json(new SuccessResponse(categoryItems));
      } else {
        throw categoryItems;
      }
    } catch (error) {
      console.log(error);
    }
  },

  approveItems: async (req, res) => {
    try {
      const itemControl = await ItemService.updateAvailability(req.body, res);
      if (itemControl) {
        res
          .status(Response.HTTP_ACCEPTED)
          .json(new SuccessResponse(itemControl));
      } else {
        throw itemControl;
      }
    } catch (error) {
      console.log(error);
    }
  },

  deleteItem: async (req, res) => {
    try {
      const body = { itemId: req.params.itemId, scope: req.itemDeleteScope }
      const itemDelete = await ItemService.deleteItem(body, res);
      if (itemDelete?.deletedCount === 1) {
        res
          .status(Response.HTTP_ACCEPTED)
          .json(new SuccessResponse("Item deleted Successfully!"));
      } else {
        return res.status(404).json({ message: 'Item not found or deletion not permitted' });
      }
    } catch (error) {
      console.log(error);
    }
  },

  updateComment: async (req, res) => {
    try {
      const comment = await ItemService.updateComment(req.body, res);
      if (comment) {
        res.status(Response.HTTP_ACCEPTED).json(new SuccessResponse(comment));
      } else {
        throw comment;
      }
    } catch (error) {
      console.log(error);
    }
  },
};
