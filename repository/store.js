const { Supplier, StoreClaim, User } = require("../db/dbMongo/config/db_buildSchema");
const { Item } = require("../model/item");
const moment = require('moment');
const { Comment } = require("../model/comment");


const listingFields = "store_name phone_number profile_picture background_picture total_rating average_rating currency supplier_address description email hours status";
const managementFields = listingFields + " store_owner";
const staffFields = "_id first_name last_name username profile_picture";

function publicStore(record) {
  const { store_owner, ...listing } = record;
  return { ...listing, has_owner: Boolean(store_owner) };
}

function storeError(status, message) {
  return Object.assign(new Error(message), { status });
}

const createStore = async (payload) => {
  if (!payload.store_owner) return Supplier.create(payload);

  const session = await Supplier.startSession();
  let created;
  try {
    await session.withTransaction(async () => {
      const owner = await User.findOne({ _id: payload.store_owner, isVerified: true })
        .select("user_type").session(session).lean();
      if (!owner) throw storeError(403, "Verified account required.");
      const roles = Array.isArray(owner.user_type) ? owner.user_type : typeof owner.user_type === "string" ? [owner.user_type] : [];
      [created] = await Supplier.create([{ ...payload, store_admins: [owner._id] }], { session });
      await User.updateOne({ _id: owner._id }, { $set: { user_type: [...new Set([...roles, "supplier"])] } }, { session });
    });
    return created;
  } finally {
    await session.endSession();
  }
};

const addressFields = ["phone_number", "username", "street", "city", "zip_code", "country", "lat", "lng", "place_id", "address", "state"];
const updateStore = (filter, { supplier_address, currency, ...updates }) => {
  // Older forms submit only the edited address field. Keep the rest of the
  // address (including the store's map location) intact.
  for (const field of addressFields) {
    if (Object.hasOwn(supplier_address ?? {}, field)) updates["supplier_address." + field] = supplier_address[field];
  }
  for (const field of ["name", "symbol"]) {
    if (Object.hasOwn(currency ?? {}, field)) updates["currency." + field] = currency[field];
  }
  if (!Object.keys(updates).length) throw storeError(400, "Provide a store change.");
  return Supplier.findOneAndUpdate(filter, { $set: updates },
    { new: true, runValidators: true }).select(managementFields).lean();
};

const newStoreClaim = async (payload) => {
  const newClaim = new StoreClaim({ ...payload, status: "PENDING" })
  return await newClaim.save()
}

const getAllStoreClaims = async () => {
  return await StoreClaim.find();
}

const updateStoreClaimStatus = (status) => {
  switch (status) {
    case "APPROVED":

  }
}

const checkStoreAvailability = async (filter) => {
  try {
    const store = await StoreClaim.findOne({
      user: filter.user,
      store: filter.store
    })

    let message = '';
    const store_ = await getStore({
      _id: filter.store
    })

    if (store) {
      switch (store.status) {
        case "PENDING":
          if (filter.user?.toString() === store.user?._id?.toString()) {
            message = 'The admin is yes to approve your ownship of this store'
            return null;
          } else {
            return store_
          }
        case 'APPROVED':
          message = 'Store has been approved'
          return null
        case "REJECTED":
          if (filter.user?.toString() === store.user?._id?.toString()) {
            message = 'The admin has already rejected to claim for this store'
            return null
          } else {
            return store_
          }

        case "UNAPPROVED":
          return store_;
        default: return null;
      }
    } else {
      throw new Error('Store cannot be found')
    }
  } catch (e) {
    console.log(e)
  }
}

const getAllStores = async (page, filter) => {
  try {

    let query = {}

    let sort = {}

    if (filter?.store_key) {
      query.store_name = { $regex: filter.store_key, $options: "i" }
    }

    if (filter?.createdAt) {
      sort.createdAt = Number(filter.createdAt)
    }

    if (filter?.store_name) {
      sort.store_name = Number(filter.store_name)
    }

    if (filter.status !== 'all' && Boolean(filter.status)) {
      query.status = filter.status.toUpperCase()
    }

    if (filter?.store_owner) {
      query.store_owner = filter?.store_owner
    }



    if (filter?.withPaginate) {
      delete filter.withPaginate
      let getPaginate = await paginate(page, query);
      let allProducts = await Supplier.find(query || {})
        .sort(sort)
        .limit(getPaginate.limit)
        .skip(getPaginate.skip)
        .populate("store_account_users"); //sugggested_meals_and_products

      if (filter?.startsWith) {
        const arr_1 = [];
        const arr_2 = [];
        allProducts = allProducts.map((entry) => {
          if (entry?.store_name.toLowerCase().startsWith(filter?.startsWith.toLowerCase())) {
            arr_1.push(entry)
          } else {
            arr_2.push(entry)
          }
        });
        allProducts = [...arr_1, ...arr_2]
      }
      return {
        products: allProducts,
        count: getPaginate.docCount,
      };
    } else {
      return await Supplier.find()
    }
  } catch (error) {
    console.log({ error });
    throw {
      error: error,
      messsage: error.message || "Get all stores operation failed",
      code: error.code || 500,
    };
  }
};

const getTopSuppliers = async () => {
  try {
    let allComments = await Comment.aggregate([
      { $sort: { createdAt: 1, up_votes: 1 } },
      // { $limit: 10 },
      { $group: { _id: "$item" } },
      { $project: { item: "$_id", _id: 0 } }
    ]);


    allComments = allComments.map((entry) => entry.item);
    let supplier = await Item.distinct("user", {
      _id: { $in: allComments },
    })
    supplier = supplier.map((entry) => entry._id);
    console.log(supplier, 'top suppliers')
    const data = await User.find({
      _id: { $in: supplier },
    }).limit(10)
    return data

  } catch (error) {
    throw {
      error: error,
      messsage: error.message || "Get all stores operation failed",
      code: error.code || 500,
    };
  }
}

const allSupplier = async (page, query) => {
  try {
    const limit = parseInt(query.limit) || 10;
    let skip = parseInt(page) === 1 ? 0 : limit * page;
    delete query.limit;
    let docCount = await Item.distinct("user", { ...query, user: { $ne: null } });
    docCount = docCount.filter((entry) => entry !== null); if (docCount < skip) {
      skip = (page - 1) * limit;
    }
    let allSupplier = await Item.aggregate([
      { $match: { ...query, user: { $ne: null } } },
      { $group: { _id: "$user" } },
      { $skip: skip },
      { $limit: limit },
      {
        $lookup: {
          from: "users",
          localField: "_id",
          foreignField: "_id",
          as: "user",
          pipeline: [{ $project: {
            password: 0, token: 0, tokens: 0, email_token: 0,
            email_token_expires_at: 0, email_token_attempts: 0, email_token_sent_at: 0
          } }]
        }
      },
      { $unwind: "$user" },
      { $project: { user: 1 } }
    ]);
    allSupplier = allSupplier.filter((entry) => !Object.is(entry.user, null))
    return allSupplier
  } catch (error) {
    throw {
      error: error,
      messsage: error.message || "Get all stores operation failed",
      code: error.code || 500,
    };
  }
}

const getAllStoresForUser = filter => Supplier.find(filter).select(managementFields).lean();

async function updateStaff(scope, update) {
  const store = await Supplier.findOneAndUpdate(scope, update, { new: true })
    .select("_id store_sub_admins").lean();
  if (!store) throw storeError(403, "Store owner access required.");
  return store;
}

const removeUserFromStore = (userId, scope) => updateStaff(scope, { $pull: { store_sub_admins: userId } });

const addUserToStoreAdmin = async (email, scope) => {
  const user = await User.findOne({ email, isVerified: true }).select("_id").lean();
  if (!user) throw storeError(422, "Ask the person to register and verify their account before assigning access.");
  return updateStaff(scope, { $addToSet: { store_sub_admins: user._id } });
};

const getStore = async (filter, { management = false, staff = false, includeItems = false } = {}) => {
  const query = Supplier.findOne(filter).select(managementFields + (staff ? " store_sub_admins" : ""));
  if (staff) query.populate({ path: "store_sub_admins", select: staffFields });
  const record = await query.lean();
  if (!record) return null;
  const supplier = management ? { ...record, store_sub_admins: record.store_sub_admins ?? [] } :
    publicStore(record);
  if (!includeItems) return { supplier };
  const items = record.store_owner
    ? (await Item.find({ user: record.store_owner, "item_status.status": /^public$/i }).lean())
        .filter(item => String(item.item_status?.at(-1)?.status).toLowerCase() === "public")
    : [];
  return { supplier, items };
};

const moderateStore = async (storeId, status) => {
  const store = await Supplier.findOneAndUpdate({ _id: storeId }, { $set: { status } },
    { new: true, runValidators: true }).select(managementFields).lean();
  return store && { supplier: publicStore(store) };
};

function storeNameSearch(name) {
  return { $regex: name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
}

const listStoresForModeration = async (page, filters) => {
  const query = {};
  if (typeof filters.store_key === "string" && filters.store_key.trim()) {
    query.store_name = storeNameSearch(filters.store_key.trim().slice(0, 120));
  }
  const status = typeof filters.status === "string" ? filters.status.toUpperCase() : "";
  if (["PUBLIC", "PENDING", "REJECTED", "DRAFT"].includes(status)) query.status = status;
  const sort = {};
  for (const [field, direction] of Object.entries({
    store_name: filters.store_name, "supplier_address.country": filters.country, createdAt: filters.createdAt,
  })) {
    if (direction === "1" || direction === "-1") sort[field] = Number(direction);
  }
  sort._id = -1;
  const pageSize = 10;
  const [stores, count] = await Promise.all([
    Supplier.find(query).select(managementFields).sort(sort).skip((page - 1) * pageSize).limit(pageSize).lean(),
    Supplier.countDocuments(query),
  ]);
  return { products: stores.map(publicStore), count };
};

const getAllSupplier = async (name) => {
  const stores = await Supplier.find({
    status: "PUBLIC",
    store_name: storeNameSearch(name),
  }).select(managementFields).lean();
  return { supplier: stores.map(publicStore) };
};

const getAllSupplierByAddress = async (filter, payload) => {
  try {

    const supplier = await Supplier.find({
      status: "PUBLIC",
      "supplier_address.address": { $regex: filter, $options: "i" }
    }).select("store_name supplier_address hours").lean();
    if (supplier) {
      const mappedResp = supplier?.map((element) => {
        const { lat = '', lng = '', address } = element.supplier_address ?? {};
        if (lat && lng) {
          const currentMoment = moment()
          const distance = calculateDistanceInMiles(lat, lng, payload.lat, payload.lng);
          const currentDay = currentMoment.format('dddd')?.toLowerCase();
          const currentHourStr = element.hours?.[currentDay];

          const isOpened = moment(currentHourStr?.from, 'HH:mm:ss').isBefore(currentMoment);
          const isClosed = moment(currentHourStr?.to, 'HH:mm:ss').isBefore(currentMoment);
          return {
            miles_away: distance.toFixed(2),
            address,
            store_name: element?.store_name,
            is_open:
              currentHourStr?.open ? true : (
                isOpened && !isClosed ? true : false
              ),
            opening_time: `${(moment(currentHourStr?.from, 'HH:mm:ss')).format('h:mm:ss A')} - ${(moment(currentHourStr?.to, 'HH:mm:ss')).format('h:mm:ss A')}`,
            _id: element?._id
          }
        }
      })

      // console.log(supplier, 'supplier')
      return {
        supplier: mappedResp,
      }
    } else {
      return {}
    }

    // "sugggested_meals_and_products store_account_users"

  } catch (error) {
    console.log({ error });
    throw {
      error: error,
      messsage: error.message || "Get single store operation failed",
      code: error.code || 500,
    };
  }
};

const deleteStore = async (id) => {
  try {
    const deleteStore = await Supplier.deleteOne({ _id: id });
    console.log(deleteStore, 'delete')
    if (deleteStore) {
      return { message: "store sucessfully removed" };
    }
  } catch (error) {
    console.log({ error });
    throw {
      error: error,
      messsage: error.message || "Delete store failed",
      code: error.code || 500,
    };
  }
};

const paginate = async (page, filter) => {
  const limit = parseInt(filter.limit) || 10;
  let skip = parseInt(page) === 1 ? 0 : limit * page;
  delete filter.limit;
  const docCount = await Supplier.countDocuments(filter);
  if (docCount < skip) {
    skip = (page - 1) * limit;
  }
  return { skip, limit, docCount };
};

const calculateDistanceInMiles = (lat1, lon1, lat2, lon2) => {
  const R = 3958.8;

  const lat1Rad = toRadians(lat1);
  const lon1Rad = toRadians(lon1);
  const lat2Rad = toRadians(lat2);
  const lon2Rad = toRadians(lon2);

  const dLat = lat2Rad - lat1Rad;
  const dLon = lon2Rad - lon1Rad;

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1Rad) * Math.cos(lat2Rad) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  const distance = R * c;

  return distance;
}

const toRadians = (degrees) => {
  return degrees * (Math.PI / 180);
}

module.exports = {
  getAllStores,
  createStore,
  updateStore,
  listStoresForModeration,
  moderateStore,
  getStore,
  deleteStore,
  getAllSupplier,
  getAllSupplierByAddress,
  calculateDistanceInMiles,
  getAllStoresForUser,
  checkStoreAvailability,
  addUserToStoreAdmin,
  removeUserFromStore,
  allSupplier,
  getTopSuppliers
};
