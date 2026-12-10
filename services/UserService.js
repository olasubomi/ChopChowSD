const { requirePasswordCredentials } = require("./credentialLogin");
const {
  getCustomerGroceryList,
  findUser,
  findUsers,
  createUser,
  generateAccessTokens,
  validatePassWord,
  generatePasswordResetToken,
  updateUser,
  deleteUser,
  validateToken,
} = require("../repository");
const { signUpSchema, resetPasswordSchema } = require("../utils/validators");
const { requestNumber, } = require("../utils/authentication/vonage/requestNumber");
const { verifyNumber, } = require("../utils/authentication/vonage/verifyNumber");
const { cancelNumberVerification, } = require("../utils/authentication/vonage/cancelNumberVerification");
const { forgotPasswordEmail, signUpEmail, passwordResetEmail, sendNewLetterSubscriptionEmail, sendUserNewsLetterSubscription } = require("../utils/mailer/nodemailer");
const { generateRefreshTokens } = require("../repository/user");
const { User, notifications, blog } = require("../db/dbMongo/config/db_buildSchema");
// const { nofication } = require("../controllers/UserController/userController");
const bcrypt = require('bcryptjs');
const { newsLetterSchema } = require("../utils/validators/userInputValidator");
require('dotenv').config();

class UserService {
  static async userSignup(payload) {
    try {
      // validate input data with joi

      const validate = signUpSchema.validate(payload);

      if (validate.error) {
        throw {
          message: validate.error.details[0].message,

          path: validate.error.details[0].path[0],
        };
      }
      payload.email = payload.email.toLowerCase();

      const userExist = await findUser({ email: payload.email });


      if (userExist) {
        throw {
          message: "User already exist",
        };
      }

      const newUser = await createUser({
        ...payload,
        newsletter_subscription: payload?.isSubscribed
      });
      const generatedToken = await generateAccessTokens({
        id: newUser._id,
        username: newUser.username,
        email: newUser.email,
      });

      // if (!Object.is(payload?.email_notifications, false)) {
      //   await signUpEmail(generatedToken, newUser);
      // }
      if (payload?.isSubscribed) {
        const blogs = await blog.find().sort({ createdAt: -1 }).limit(3).populate("author")
        await sendNewLetterSubscriptionEmail({
          name: `${newUser.first_name} ${newUser.last_name}`,
          email: newUser.email,
          blogs
        })
      }


      return {
        user: newUser,
        message: "User sucessfully registered"
      };
    } catch (error) {
      console.log("caught");
      throw error;
    }
  }

  static async deleteUserNotification(req) {
    console.log('ppp', req.decoded)
    try {
      await User.findByIdAndUpdate({ _id: req.decoded.id }, {
        $pull: { notifications: { $in: [req.params.id] } }
      })
      return await notifications.findByIdAndDelete({ _id: req.params.id })

    } catch (error) {
      throw error
    }
  }

  static async getUserNotification(req) {
    try {
      const user = await User.findById({ _id: req.decoded.id })
        .populate({
          path: "notifications",
          populate: {
            path: 'notifiable',

          }
        })
      return user.notifications
    } catch (error) {
      throw error
    }
  }

  static async updateUserNotification(req) {
    try {
      const user = await notifications.findByIdAndUpdate({
        _id: req.params.id
      }, {
        read: true
      })
      return user
    } catch (error) {
      throw error
    }
  }

  static async refreshToken(req) {
    try {
      const user = req.user;
      console.log(user, 'userrrrr=rr=')
      const generatedToken = await generateAccessTokens({
        id: user.id,
        username: user.username,
        email: user.email,
      });

      const generatedRefreshToken = await generateRefreshTokens({
        id: user.id,
        username: user.username,
        email: user.email,
      });

      return {
        success: true,
        message: "User refreshed successfully",
        token: generatedToken,
        refreshToken: generatedRefreshToken,
      };
    } catch (e) {
      console.log('Refresh token error', e)
    }
  }

  static async login(payload) {
    // The public /signin route is strictly password-based. Never accept
    // withAuth=false or an email-only login, even for social accounts.
    const { email, password } = requirePasswordCredentials(payload);
    const user = await findUser({ email });
    if (!user || typeof user.password !== "string" || !(await validatePassWord(email, password))) {
      const error = new Error("Invalid email or password");
      error.code = 401;
      throw error;
    }
    const tokenPayload = {
      id: user._id,
      username: user.username,
      email: user.email
    };
    const token = await generateAccessTokens(tokenPayload);
    const refreshToken = await generateRefreshTokens(tokenPayload);
    return {
      success: true,
      message: "Authentication successful!",
      token,
      refreshToken,
      user,
      isVerified: user.isVerified
    };
  }
  static async forgotPassword(payload) {
    try {
      const { email } = payload;
      // Check username as well when testing forgot password
      const userExists = await findUser({ email });
      if (!userExists) {
        return { msg: "If an account exists for this email, a reset link will be sent.", done: true };
      }
      const generatePasswordToken = await generatePasswordResetToken({
        email: userExists.email,
        id: userExists._id,
      });
      //let resetLink = `https://${process.env.APP_HOST}/resetpass?token=${generatePasswordToken}&email=${userExists.email}`;
      const appUrl = process.env.APP_URL;
      if (!appUrl) {
        throw { code: 500, message: "Password reset frontend URL is not configured" };
      }
      const resetLinkUrl = new URL("/resetpassword", appUrl);
      if (resetLinkUrl.protocol !== "https:") {
        throw { code: 500, message: "Password reset frontend URL must use HTTPS" };
      }
      resetLinkUrl.searchParams.set("token", generatePasswordToken);
      resetLinkUrl.searchParams.set("email", userExists.email);
      const resetLink = resetLinkUrl.toString();
      await forgotPasswordEmail(userExists.email, resetLink);
      return {
        msg: "If an account exists for this email, a reset link will be sent.",
        done: true,
      };
    } catch (error) {
      throw error;
    }
  }

  static async subscribeToNewsletter(payload) {
    try {

      const validate = newsLetterSchema.validate(payload);

      if (validate.error) {
        throw {
          message: validate.error.details[0].message,

          path: validate.error.details[0].path[0],
        };
      }
      const user = await findUser(payload);
      if (user) {
        if (user.newsletter_subscription) {
          return "You are already subscribed to our newsletter"
        } else {
          return await updateUser(
            { _id: user._id },
            {
              newsletter_subscription: true,
            }
          );
        }
      } else {
        const password = Math.floor(Math.random() * 10000000000);
        const newUser = await createUser({
          email: payload.email,
          first_name: "Unnamed",
          last_name: "User",
          user_type: "customer",
          newsletter_subscription: true,
          email_verified: false,
          username: payload.email.split("@")[0],
          password
        });
        const blogs = await blog.find().sort({ createdAt: -1 }).limit(3).populate("author")
        await sendUserNewsLetterSubscription({
          name: `${newUser.first_name} ${newUser.last_name}`,
          email: newUser.email,
          blogs,
          password
        })
        return "Succcessfully subscribed to our newsletter"
      }
    } catch (error) {
      console.log("Error: ", error)
      throw error
    }
  }

  static async resetPassword(payload) {
    try {

      // The current CCNext client sends { token, password }.
      // Also accept the legacy { token, password1, password2 } contract.
      const password = typeof payload.password === "string"
        ? payload.password
        : payload.password1;
      const validation = resetPasswordSchema.validate(
        typeof payload.password === "string"
          ? { token: payload.token, password1: password, password2: password }
          : payload
      );
      if (validation.error) {
        throw { message: "Invalid password reset request", code: 400 };
      }
      const tokenExist = await findUser({
        "tokens.passwordResetToken": payload.token,
      });


      if (!tokenExist) {
        throw {
          message: "Token does not exist",
          code: 400,
        };
      }
      const decodeToken = await validateToken(payload.token);

      if (!decodeToken) {
        throw {
          message: "Token expired",
          code: 400,
        };
      }
      // Consume the reset token atomically so a link cannot be reused,
      // including by two concurrent reset requests.
      if (String(decodeToken.id) !== String(tokenExist._id)) {
        throw { message: "Invalid reset token", code: 400 };
      }
      const newPassword = await tokenExist.hashPassword(password);
      const resetResult = await User.updateOne(
        { _id: tokenExist._id, "tokens.passwordResetToken": payload.token },
        {
          $set: { password: newPassword },
          $unset: { "tokens.passwordResetToken": "" },
        }
      );
      if (resetResult.matchedCount !== 1) {
        throw { message: "Reset link has already been used", code: 400 };
      }
      await passwordResetEmail(tokenExist.email)
      return { message: "password reset successful" };
    } catch (error) {
      console.log(error);
      throw error;
    }
  }

  static async findSingleUser(id) {
    try {
      return await findUser({ _id: id });
    } catch (error) {
      throw error;
    }
  }

  static async findMultipleUser(filter, page) {
    try {
      const users = await findUsers(filter, page);
      return {
        users,
        page,
      };
    } catch (error) {
      throw error;
    }
  }

  static async changePassword(userId, payload) {
    const currentPassword = payload?.currentPassword;
    const newPassword = payload?.newPassword;
    if (!userId) throw { code: 401, message: "Authentication required" };
    if (typeof currentPassword !== "string" || !currentPassword || typeof newPassword !== "string" || newPassword.length < 8 || newPassword.length > 128) {
      throw { code: 400, message: "Enter your current password and a new password of 8–128 characters" };
    }
    const user = await User.findById(userId);
    if (!user || !(await user.comparePassword(currentPassword))) {
      throw { code: 401, message: "Current password is incorrect" };
    }
    if (await user.comparePassword(newPassword)) {
      throw { code: 400, message: "New password must be different from current password" };
    }
    user.password = newPassword;
    if (user.tokens) user.tokens.passwordResetToken = undefined;
    await user.save(); // user schema pre-save hook hashes modified passwords
    return true;
  }

  static async updateUserProfile(userId, payload) {
    try {
      return await updateUser(userId, payload);
    } catch (error) {
      throw error;
    }
  }

  static async deleteUserProfile(userId) {
    try {
      return await deleteUser(userId);
    } catch (error) {
      throw error;
    }
  }

  static async getGroceryList(userId) {
    try {
      const getGroceryList = await getCustomerGroceryList(userId);
      return getGroceryList;
    } catch (error) {
      throw error;
    }
  }

  static async emailVerification(payload) {
    try {
      const mess = "";
      console.log("verifyemailservice", payload)
      const validUser = await findUser({ _id: payload.userid });
      console.log("verifyemailservice", validUser)
      const validToken = validUser.tokens.emailValidationToken;

      const compareToken = bcrypt.compare(payload.token, validToken)
      console.log("verifyemailservicecomparetoken", compareToken)
      if (compareToken) {
        if (validUser._id) {
          if (!validUser.is_verified) {
            const { expiresAt } = validUser
            if (expiresAt < Date.now() || validToken) {
              updateUser({ _id: validUser._id }, { is_verified: true })

            } else {
              mess = "Link has expired, please signup again";
              await deleteUser({ _id: validUser._id })
              throw {
                message: mess
              }

            }
          } else {
            throw {
              message: "User has been verified. Please Login"
            };
          }
        } else {
          await deleteUser({ _id: validUser._id })
          throw {
            message: "User Account record doesn't exist "
          };
        }

      } else {
        await deleteUser({ _id: validUser._id })
        throw {

          message: "Invalid access token, Sign up"
        };
      }

      const confirmedUser = await findUser({ _id: validUser._id });
      console.log("verify confirmedUser", confirmedUser)
      const generatedToken = await generateAccessTokens({
        id: confirmedUser._id,
        username: confirmedUser.username,
        email: confirmedUser.email,
      });


      return {
        user: confirmedUser,
        token: generatedToken,
        message: confirmedUser.is_verified ? "User sucessfully registered" : "Verification link sent",
      };
    } catch (error) {
      console.log("caught");
      throw error;
    }
  }

  static async requestNumber(req, res) {
    try {
      // confirm request edge cases,
      return await requestNumber(req, res);
    } catch (e) {
      console.log('Failed to send phone verification text', e)
    }
  }

  static async verifyNumber(req, res, next) {
    try {
      // confirm verification edge cases,
      const result = await verifyNumber(req, res, next);
      console.log('result', result)

      if (result) {

        const user = await findUser({ email: req.body.email });
        if (!user) throw { message: "User not found" };

        await updateUser(
          { _id: user.id },

          {
            $set: {
              phone_number_verified: true,
              isVerified: true
            }


          }
        );
        const generatedToken = await generateAccessTokens({
          id: user._id,
          username: user.username,
          email: user.email,
        });

        const generatedRefreshToken = await generateRefreshTokens({
          id: user._id,
          username: user.username,
          email: user.email,
        });
        return {
          success: true,
          message: "Authentication successful!",
          token: generatedToken,
          refreshToken: generatedRefreshToken,
          request: result,
          user: user,
        };
      }

      throw { message: "user verification failed" };
    } catch (e) {
      throw e;
    }
  }

  static async sendEmailOTP(email) {
    try {
      // confirm verification edge cases,
      const otp = require("node:crypto").randomInt(100000, 1000000);
      const user = await findUser({ email });

      if (!user) throw {code:400,message:"Unable to request verification code"};
      const email_token = await bcrypt.hash(otp.toString(), 10);
      const now = new Date();
      const updated = await User.findOneAndUpdate({_id:user.id,$or:[{email_token_sent_at:{$exists:false}},{email_token_sent_at:null},{email_token_sent_at:{$lte:new Date(now.getTime()-60000)}}]},{$set:{email_token,email_token_sent_at:now,email_token_attempts:0,email_token_expires_at:new Date(now.getTime()+600000)}},{new:true});
      if (!updated) throw {code:429,message:"Please wait before requesting another code"};
      await signUpEmail(otp.toString(), user);
      return;
    } catch (e) {
      throw e;
    }
  }
  static async verifyEmailOTP(email, otp) {
    try {
      // confirm verification edge cases, 
      const user = await findUser({ email });

      if (!user) throw { message: "User not found" };

      if (typeof otp !== "string" || !/^\d{6}$/.test(otp) || !user.email_token || !user.email_token_expires_at || user.email_token_expires_at <= new Date()) throw {code:400,message:"Incorrect or expired OTP"};
      const attempt = await User.findOneAndUpdate({_id:user.id,email_token:user.email_token,email_token_expires_at:{$gt:new Date()},email_token_attempts:{$lt:5}},{$inc:{email_token_attempts:1}},{new:true});
      if (!attempt) throw {code:400,message:"Incorrect or expired OTP; request a new code"};
      const compareToken = await bcrypt.compare(otp, user.email_token)
      if (compareToken) {
        const consumed = await User.findOneAndUpdate({_id:user.id,email_token:user.email_token,email_token_expires_at:{$gt:new Date()}},{$set:{email_verified:true,isVerified:true},$unset:{email_token:1,email_token_expires_at:1,email_token_attempts:1}},{new:true});
        if (!consumed) throw {code:400,message:"Incorrect or expired OTP"};
        const generatedToken = await generateAccessTokens({
          id: user._id,
          username: user.username,
          email: user.email,
        });

        const generatedRefreshToken = await generateRefreshTokens({
          id: user._id,
          username: user.username,
          email: user.email,
        });
        return {
          success: true,
          message: "Authentication successful!",
          token: generatedToken,
          refreshToken: generatedRefreshToken,
          user: consumed,
        };
      }
      throw { code:400,message: "Incorrect OTP" };

    } catch (e) {
      throw e
    }
  }


  static async cancelNumberVerification(req, res) {
    try {
      // confirm cancellation edge cases,
      return await cancelNumberVerification(req, res);
    } catch (e) {
      console.log('Failed to cancel phone verification', e)
    }
  }


  static async confirmAccount(payload) {
    try {
      console.log("confirmAccount", payload)
      const user = await findUser({ email: payload.email });
      console.log("confirmAccount", user)
      if (user && user.isVerified) {
        console.log(user.isVerified)
        return {
          user: user,
          message: "user has been verified successfully"
        }
      } else {
        return {
          message: "user not verified"
        }
      }


    } catch (e) {
      console.log('Failed to cancel phone verification', e)
    }
  }


}




module.exports = UserService;













// static async forgotPassword(payload) {
//   try {
//     const { email } = payload;
//     // Check username as well when testing forgot password
//     const userExists = await findUser({ email });
//     if (!userExists) {
//       throw { code: 401, message: "user does not exist" };
//     }
//     const generatePasswordToken = await generatePasswordResetToken({
//       email: userExists.email,
//       id: userExists._id,
//     });
//     let resetLink = `https://${process.env.APP_HOST}/resetpass?token=${generatePasswordToken}`;
//     forgotPasswordEmail(userExists.email, resetLink);
//     return {
//       msg: "Email with reset link has been sent to you.",
//       done: true,
//     };
//   } catch (error) {
//     throw error;
//   }
// }