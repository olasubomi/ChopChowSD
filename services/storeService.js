const {
  getAllStores,
  createStore,
  updateStore,
  getStore,
  deleteStore,
  getAllSupplierByAddress,
  getAllStoresForUser
} = require("../repository/index");
const { getAllSupplier, addUserToStoreAdmin, removeUserFromStore, allSupplier, getTopSuppliers } = require("../repository/store");

function withPhotos(payload, files) {
  const { profile_picture, background_picture, ...fields } = payload;
  for (const [name, uploads] of Object.entries(files ?? {})) {
    const location = uploads[0]?.path || uploads[0]?.location;
    if (location) fields[name] = location;
  }
  return fields;
}

class StoreService {
  static createStore(payload, files) {
    return createStore(withPhotos(payload, files));
  }

  static updateStore(filter, payload, files) {
    return updateStore(filter, withPhotos(payload, files));
  }

  static async getStores(page, filter) {
    try {
      return await getAllStores(page, filter);
    } catch (error) {
      throw error;
    }
  }

  static async getSinglStore(filter, options) {
    try {
      return await getStore(filter, options);
    } catch (error) {
      throw error;
    }
  }

  static async allSupplier(page, query) {
    try {
      return await allSupplier(page, query);
    } catch (error) {
      throw error;
    }
  }

  static async topSupplierByComment() {
    try {
      return await getTopSuppliers();
    } catch (error) {
      throw error;
    }
  }

  static async removeStore(id) {
    try {
      return await deleteStore(id);
    } catch (error) {
      throw error;
    }
  }

  static async getAllStore(filter) {
    try {
      return await getAllSupplier(filter);
    } catch (error) {
      throw error;
    }
  }

  static async allStores(filter) {
    try {
      return await getAllSupplier(filter);
    } catch (error) {
      throw error;
    }
  }

  static async getAllStoresByAddress(filter, payload) {
    try {
      return await getAllSupplierByAddress(filter, payload);
    } catch (error) {
      throw error;
    }
  }

  static async removeUserFromStore(userId, scope) {
    try {
      return await removeUserFromStore(userId, scope);
    } catch (error) {
      throw error;
    }
  }

  static async getAllUserStore(filter, payload) {
    try {
      return await getAllStoresForUser(filter, payload);
    } catch (error) {
      throw error;
    }
  }


  static async addUserToStore(email, scope) {
    try {
      return await addUserToStoreAdmin(email, scope);
    } catch (error) {
      throw error;
    }
  }
}

module.exports = StoreService;
