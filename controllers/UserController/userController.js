const UserService = require("../../services/UserService");
const { profileUpdate } = require("../../utils/profileFields");
const { Response } = require("http-status-codez");
const { ErrorResponse, SuccessResponse } = require("../../lib/appResponse");
const { EmailVerificationError, requestEmailCode, verifyEmailCode, confirmationStatus } = require("../../services/accountEmailVerification");

function authHeader(req) {
  return req.get("x-access-token") || req.get("authorization");
}

function emailVerificationFailure(res, error) {
  if (!(error instanceof EmailVerificationError)) {
    console.error("Email verification failed");
    return res.status(503).json({ success: false, message: "Email verification is temporarily unavailable." });
  }
  if (error.retryAfter) {
    res.set("Retry-After", String(error.retryAfter));
    res.set("Access-Control-Expose-Headers", "Retry-After");
  }
  return res.status(error.status).json({ success: false, message: error.message });
}



module.exports = {
  signUp: async (req, res) => {
    try {
      const user = await UserService.userSignup(req.body);
      //console.log("verified email", user.user.isVerified)

      return res
        .status(Response.HTTP_ACCEPTED)
        .json(new SuccessResponse(user).recordCreated());

    } catch (error) {
      console.log(error);
      return res
        .status(Response.HTTP_INTERNAL_SERVER_ERROR)
        .json(new ErrorResponse(error));
    }
  },

  signIn: async (req, res) => {
    try {
      const authenticated = await UserService.login(req.body);
      return res.status(200).json(new SuccessResponse(authenticated));
    } catch (error) {
      if (error.code === 401) {
        return res.status(401).json({ success: false, message: "Invalid email or password" });
      }
      console.error("Sign-in failed");
      return res.status(500).json({ success: false, message: "Sign-in temporarily unavailable" });
    }
  },

  manageNotification: async (req, res) => {
    try {
      console.log(req.params);
      const notification = await UserService.deleteUserNotification(req);
      if (notification) {
        res
          .status(notification.code || Response.HTTP_ACCEPTED)
          .json(new SuccessResponse(notification));
      } else {
        throw notification;
      }
    } catch (error) {
      console.log({ error });
      return res
        .status(Response.HTTP_INTERNAL_SERVER_ERROR)
        .json(new ErrorResponse(error));
    }
  },

  userNotification: async (req, res) => {
    try {
      console.log(req.params);
      const notification = await UserService.getUserNotification(req);
      if (notification) {
        res
          .status(notification.code || Response.HTTP_ACCEPTED)
          .json(new SuccessResponse(notification));
      } else {
        throw notification;
      }
    } catch (error) {
      console.log({ error });
      return res
        .status(Response.HTTP_INTERNAL_SERVER_ERROR)
        .json(new ErrorResponse(error));
    }
  },

  updateNotification: async (req, res) => {
    try {
      console.log(req.params);
      const notification = await UserService.updateUserNotification(req);
      if (notification) {
        res
          .status(notification.code || Response.HTTP_ACCEPTED)
          .json(new SuccessResponse(notification));
      } else {
        throw notification;
      }
    } catch (error) {
      console.log({ error });
      return res
        .status(Response.HTTP_INTERNAL_SERVER_ERROR)
        .json(new ErrorResponse(error));
    }
  },

  refreshToken: async (req, res) => {
    try {
      const authenticateUser = await UserService.refreshToken(req);
      if (authenticateUser) {
        res
          .status(authenticateUser.code || Response.HTTP_ACCEPTED)
          .json(new SuccessResponse(authenticateUser));
      } else {
        throw authenticateUser;
      }
    } catch (error) {
      return res
        .status(Response.HTTP_INTERNAL_SERVER_ERROR)
        .json(new ErrorResponse(error));
    }
  },

  forgotPassword: async (req, res) => {
    try {
      const response = await UserService.forgotPassword(req.body);
      if (response) {
        res.status(Response.HTTP_ACCEPTED).json(new SuccessResponse(response));
      } else {
        throw response;
      }
    } catch (error) {
      // Do not expose whether a registered address exists or email delivery failed.
      console.error("Password reset request failed", { status: error.code || 500 });
      return res.status(Response.HTTP_ACCEPTED).json(new SuccessResponse({
        msg: "If an account exists for this email, a reset link will be sent.", done: true
      }));
    }
  },

  resetPassword: async (req, res) => {
    try {
      const response = await UserService.resetPassword(req.body);
      if (response) {
        res.status(Response.HTTP_ACCEPTED).json(new SuccessResponse(response));
      } else {
        throw response;
      }
    } catch (error) {
      return res
        .status(error.code || Response.HTTP_INTERNAL_SERVER_ERROR)
        .json(new ErrorResponse(error));
    }
  },

  newsletter: async (req, res) => {
    try {
      const response = await UserService.subscribeToNewsletter(req.body);
      if (response) {
        res.status(Response.HTTP_ACCEPTED).json(new SuccessResponse(response));
      } else {
        throw response;
      }
    } catch (error) {
      return res
        .status(error?.code || Response.HTTP_INTERNAL_SERVER_ERROR)
        .json(new ErrorResponse(error));
    }
  },

  inviteUser: async (req, res) => {
    return res.status(200);
  },

  addNotification: async (req, res) => {
    return res.status(200);
  },

  findUser: async (req, res) => {
    try {
      const user = await UserService.findSingleUser(req.params.id);
      if (user) {
        res.status(Response.HTTP_ACCEPTED).json(new SuccessResponse(user));
      } else {
        throw user;
      }
    } catch (error) {
      return res
        .status(error?.code || Response?.HTTP_INTERNAL_SERVER_ERROR)
        .json(new ErrorResponse(error));
    }
  },

  findUsers: async (req, res) => {
    try {
      const user = await UserService.findMultipleUser(
        req.query || {},
        req.params.page
      );
      if (user) {
        res.status(Response.HTTP_ACCEPTED).json(new SuccessResponse(user));
      } else {
        throw user;
      }
    } catch (error) {
      return res
        .status(error.code || Response.HTTP_INTERNAL_SERVER_ERROR)
        .json(new ErrorResponse(error));
    }
  },

  changePassword: async (req, res) => {
    try {
      await UserService.changePassword(req.decoded?.id, req.body);
      return res.status(200).json({ success: true, message: "Password changed successfully" });
    } catch (error) {
      return res.status(error.code || 500).json({ success: false, message: error.code === 401 ? "Current password is incorrect" : error.code === 400 ? error.message : "Unable to change password" });
    }
  },

  updateUserProfile: async (req, res) => {
    try {
      // Never allow a signed-in user to modify another account's profile.
      if (!req.decoded?.id || String(req.decoded.id) !== String(req.params.userId)) {
        return res.status(403).json({ success: false, message: "Not authorized to update this profile" });
      }
      // Password changes must go through the current-password verification endpoint.
      if (req.body && (Object.prototype.hasOwnProperty.call(req.body, "password") || Object.prototype.hasOwnProperty.call(req.body, "tokens"))) {
        return res.status(400).json({ success: false, message: "Use the dedicated password change flow" });
      }
      const updatedProfile = await UserService.updateUserProfile(
        { _id: req.params.userId },
        profileUpdate(req.body)
      );
      if (updatedProfile) {
        res
          .status(Response.HTTP_ACCEPTED)
          .json(new SuccessResponse(updatedProfile));
      } else {
        throw updatedProfile;
      }
    } catch (error) {
      console.log(error);
      return res
        .status(error?.code || Response.HTTP_INTERNAL_SERVER_ERROR)
        .json(new ErrorResponse(error));
    }
  },

  deleteUserProfile: async (req, res) => {
    try {
      console.log("comes in here");
      const user = await UserService.deleteUserProfile(req.params.id);
      if (user) {
        res.status(Response.HTTP_ACCEPTED).json(new SuccessResponse(user));
        console.log("passes");

      } else {
        console.log("fails");

        throw user;
      }
    } catch (error) {
      return res
        .status(error?.code || Response?.HTTP_INTERNAL_SERVER_ERROR)
        .json(new ErrorResponse(error));
    }
  },

  getGroceryList: async (req, res) => {
    const { userId } = req.params;
    try {
      const groceryList = await UserService.getGroceryList(userId);
      if (groceryList) {
        res
          .status(Response.HTTP_ACCEPTED)
          .json(new SuccessResponse(groceryList));
      } else {
        throw groceryList;
      }
    } catch (error) {
      return res
        .status(Response.HTTP_INTERNAL_SERVER_ERROR)
        .json(new ErrorResponse(error));
    }
  },

  verifyToken: async (req, res) => {
    try {
      const user = req.decoded;
      if (user) {
        res.status(Response.HTTP_ACCEPTED).json(new SuccessResponse(user));
      } else {
        throw user;
      }
    } catch (error) {
      return res
        .status(error.code || Response.HTTP_INTERNAL_SERVER_ERROR)
        .json(new ErrorResponse(error));
    }
  },

  getCartList: async (req, res) => {
    return res.status(200);
  },

  findStoreAdmins: async (req, res) => {
    return res.status(200);
  },

  getAppAdmins: async (req, res) => {
    return res.status(200);
  },

  updateNotificiations: async (req, res) => {
    return res.status(200);
  },

  updateCartList: async (req, res) => {
    return res.status(200);
  },

  updateGrocerySuggestionsList: async (req, res) => {
    return res.status(200);
  },
  verifyEmail: (req, res) => {
    res.set("Cache-Control", "no-store");
    return res.status(410).json({ success: false, message: "This verification link is no longer supported. Request an email verification code." });
  },

  sendEmailOTP: async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      await requestEmailCode(req.body?.email, authHeader(req));
      return res.status(200).json({ success: true, message: "If the address needs verification, a code will be sent." });
    } catch (error) {
      return emailVerificationFailure(res, error);
    }
  },

  verifyEmailOTP: async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const result = await verifyEmailCode(req.body?.email, req.body?.otp, authHeader(req));
      return res.status(Response.HTTP_ACCEPTED).json(new SuccessResponse(result));
    } catch (error) {
      return emailVerificationFailure(res, error);
    }
  },

  requestNumber: async (req, res) => {
    try {
      await UserService.requestNumber(req, res);
      return res.status(200);
    } catch (error) {
      return res
        .status(Response.HTTP_INTERNAL_SERVER_ERROR)
        .json(new ErrorResponse(error));
    }
  },

  //
  verifyNumber: async (req, res, next) => {
    try {
      console.log("verify req body", req.body)
      const data = await UserService.verifyNumber(req, res, next);
      return res
        .status(Response.HTTP_ACCEPTED)
        .json(new SuccessResponse(data));
    }
    catch (error) {
      console.log(error);
      return res
        .status(Response.HTTP_INTERNAL_SERVER_ERROR)
        .json(new ErrorResponse(error));
    }
  },


  //
  cancelNumberVerification: async (req, res) => {
    try {
      console.log("verify req body", req.body)
      return await UserService.cancelNumberVerification(req, res);
      // if (cancelled) {
      //   return res
      //     .status(Response.HTTP_ACCEPTED)
      //     .json(new SuccessResponse(cancelled).recordCreated());
      // } else {
      //   throw cancelled;
      // }
    } catch (error) {
      console.log(error);
      return res
        .status(Response.HTTP_INTERNAL_SERVER_ERROR)
        .json(new ErrorResponse(error));
    }
  },


  confirmAccount: async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const result = await confirmationStatus(req.body?.email, authHeader(req));
      return res.status(Response.HTTP_ACCEPTED).json(new SuccessResponse(result));
    } catch (error) {
      return emailVerificationFailure(res, error);
    }
  }
};
