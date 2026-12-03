const { User } = require("../entities/user/user");
const { RoleManager } = require("./role-manager");
const InstanceManager = require("./instance-manager");
const UserModel = require("./models/userModel");
const MembershipManager = require("./membership-manager");
const TenantManager = require("./tenant-manager");
const { escapeRegex } = require("../utilities/regex-utils");
const { userIdsMatch } = require("../utilities/user-id-utils");
const { NotFoundError } = require("../../errors/BaseError");
const { DOMAIN } = require("../services/authorization/reach");
const {
  supervisionOf,
} = require("../services/supervision/supervision-constants");
const { ROLE_GROUPS, ROLE_LEVELS } = require("../entities/role/role-catalogue");
const { SSO_ACCOUNT_CODES } = require("../services/sso/sso-account-codes");

class UserManager {
  static async getUser(id, withSensitive = false) {
    const rawUser = await UserManager._findRawById(id);
    if (!rawUser) {
      return null;
    }

    let user = rawUser.toEntity();
    if (!withSensitive) {
      user = user.exportPublic();
    }
    return user;
  }

  /**
   * The user as the instance owner's user routes show them: public, with
   * the record of the suspension (`User.exportForInstance`).
   *
   * @param {string} id
   * @returns {Promise<Object|null>}
   */
  static async getUserForInstance(id) {
    const rawUser = await UserManager._findRawById(id);
    return rawUser ? rawUser.toEntity().exportForInstance() : null;
  }

  /**
   * The account of an address (the account id), found exactly: without
   * blanks around it and without regard to case, never as a pattern
   * (ECCdigital/tickets#259) - `^own` or `.*` find nothing. Every lookup of an
   * account by its id goes through here.
   *
   * One query for every address, known or not, so the time of a lookup
   * tells no account. Ids are stored in lower case; an older one stored in
   * another case or with blanks around it is found as well, and of two that
   * differ only so the one in lower case wins.
   *
   * @param {*} id The address as given
   * @returns {Promise<Object|null>} The raw document
   */
  static async _findRawById(id) {
    const normalizedId = String(id ?? "")
      .trim()
      .toLowerCase();
    if (!normalizedId) {
      return null;
    }

    const candidates = await UserModel.find({
      id: { $regex: `^\\s*${escapeRegex(normalizedId)}\\s*$`, $options: "i" },
    });
    return (
      candidates.find((candidate) => candidate.id === normalizedId) ??
      candidates[0] ??
      null
    );
  }

  static async getRawUser(id) {
    return await UserManager._findRawById(id);
  }

  static async signupUser(user) {
    try {
      const userEntity = user instanceof User ? user : new User(user);

      userEntity.validate();

      const rawUser = await UserModel.create(userEntity);
      return rawUser.toEntity();
    } catch (err) {
      throw err;
    }
  }

  static async createUser(user) {
    try {
      const userEntity = user instanceof User ? user : new User(user);

      userEntity.validate();

      const rawUser = await UserModel.create(userEntity);
      return rawUser.toEntity();
    } catch (err) {
      throw err;
    }
  }

  /**
   * Writes the given fields to the account the lookup finds by `user.id`
   * (`_findRawById`), never to a second one (ECCdigital/tickets#322). The
   * stored spelling of the account id stays as it is; only the signup and
   * `createUser` make an account.
   *
   * @param {Object} user The account id and the fields to write
   * @returns {Promise<User>} The account as it was before the write
   * @throws {NotFoundError} When no account has this id
   */
  static async updateUser(user) {
    const rawUser = await UserManager._findRawById(user.id);
    if (!rawUser) {
      throw new NotFoundError("user_not_found", { userId: user.id });
    }

    // eslint-disable-next-line no-unused-vars
    const { id, ...fields } = user;
    const userEntity = await UserModel.findOneAndUpdate(
      { _id: rawUser._id },
      { $set: fields },
    );
    return userEntity.toEntity();
  }

  /**
   * @param {boolean} [withSensitive=false]
   * @param {Object} [filter]
   * @param {boolean} [filter.suspended] Only the suspended users
   */
  static async getUsers(withSensitive = false, { suspended = false } = {}) {
    try {
      const rawUsers = await UserModel.find(
        suspended ? { isSuspended: true } : {},
      );
      return rawUsers.map((doc) => {
        let user = doc.toEntity();
        if (!withSensitive) {
          user = user.exportPublic();
        }
        return user;
      });
    } catch (err) {
      throw err;
    }
  }

  /**
   * The accounts whose id is an address of exactly this domain, without
   * its subdomains (a blacklist entry of a domain).
   * Found as `_findRawById` finds an id: blanks around it and case aside.
   *
   * @param {string} domain The domain without `@`, normalized
   * @returns {Promise<Object[]>} The users as `getUser` shows them
   */
  static async getUsersOfDomain(domain) {
    const rawUsers = await UserModel.find({
      id: {
        $regex: `^\\s*[^@\\s]+@${escapeRegex(domain)}\\s*$`,
        $options: "i",
      },
    });
    return rawUsers.map((doc) => doc.toEntity().exportPublic());
  }

  static async getUsersById(ids, withSensitive = false) {
    try {
      const rawUsers = await UserModel.find({ id: { $in: ids } });
      return rawUsers.map((doc) => {
        let user = doc.toEntity();
        if (!withSensitive) {
          user = user.exportPublic();
        }
        return user;
      });
    } catch (err) {
      throw err;
    }
  }

  static async getUserBy(filter, withSensitive = false) {
    const rawUser = await UserModel.findOne(filter);
    if (!rawUser) {
      return null;
    }

    let user = rawUser.toEntity();
    if (!withSensitive) {
      user = user.exportPublic();
    }
    return user;
  }

  static async findRawUserByIdOrKeycloak(userId, keycloakId = null) {
    const normalizedKeycloakId = String(keycloakId || "").trim();

    let rawUser = await UserManager._findRawById(userId);

    if (!rawUser && normalizedKeycloakId) {
      rawUser = await UserModel.findOne({ keycloakId: normalizedKeycloakId });
    }

    return rawUser;
  }

  /**
   * The account of a Keycloak token's claims, the one place that finds and
   * binds it (ECCdigital/tickets#1478), in this order:
   *
   * 1. the account bound to `sub` (`keycloakId`), whatever `email_verified`
   *    says;
   * 2. else the account of the claim `email`, bound to `sub` (written as
   *    its `keycloakId`) only when the token carries `email_verified: true`;
   * 3. else none.
   *
   * `preferred_username` is no address: without `email` only `sub` finds
   * an account.
   *
   * @param {Object} claims The token's claims (or Keycloak's introspection)
   * @param {Object} [options]
   * @param {boolean} [options.withSensitive=false]
   * @param {boolean} [options.syncKeycloakId=true] Whether to bind the
   *   account of a confirmed e-mail to `sub`; the signup only asks
   * @returns {Promise<Object>} The account
   * @throws {{status: 409}} `sub` and `email` name two different accounts
   * @throws {{status: 403, code: "EMAIL_NOT_VERIFIED"}} An account has the
   *   e-mail, but the token does not confirm it
   * @throws {{status: 404, code: "NO_LOCAL_ACCOUNT", keycloakEmail}} No
   *   account
   */
  static async resolveKeycloakUser(
    claims,
    { withSensitive = false, syncKeycloakId = true } = {},
  ) {
    const keycloakId = String(claims?.sub || "").trim();
    const email = String(claims?.email || "")
      .trim()
      .toLowerCase();

    const keycloakUser = keycloakId
      ? await UserManager.getUserBy({ keycloakId }, withSensitive)
      : null;
    const emailUser = email
      ? await UserManager.getUser(email, withSensitive)
      : null;

    if (
      keycloakUser &&
      emailUser &&
      keycloakUser.id.toLowerCase() !== emailUser.id.toLowerCase()
    ) {
      throw {
        message: "Identity conflict: email already bound to another account",
        status: 409,
      };
    }

    if (keycloakUser) {
      return keycloakUser;
    }

    if (!emailUser) {
      throw {
        message: "User not found",
        status: 404,
        code: SSO_ACCOUNT_CODES.NO_LOCAL_ACCOUNT,
        keycloakEmail: email || null,
      };
    }

    if (claims.email_verified !== true) {
      throw {
        message: "Email address not verified by the identity provider",
        status: 403,
        code: SSO_ACCOUNT_CODES.EMAIL_NOT_VERIFIED,
      };
    }

    if (syncKeycloakId && keycloakId) {
      await UserManager.updateUser({ id: emailUser.id, keycloakId });
      emailUser.keycloakId = keycloakId;
    }

    return emailUser;
  }

  static async updateUserByMongoId(mongoId, userSet, session = null) {
    const options = session ? { session } : {};
    await UserModel.updateOne({ _id: mongoId }, { $set: userSet }, options);
  }

  static async updateUserNamesByMongoId(
    mongoId,
    firstName,
    lastName,
    keycloakId = null,
  ) {
    const updateSet = {
      firstName,
      lastName,
    };

    if (keycloakId) {
      updateSet.keycloakId = keycloakId;
    }

    return await UserModel.findOneAndUpdate(
      { _id: mongoId },
      { $set: updateSet },
      { new: true },
    );
  }

  static async getUserByCard(appId, publicId) {
    return await UserModel.findOne({
      "cardAuth.appId": appId,
      "cardAuth.publicId": publicId,
    }).lean();
  }

  /**
   * Removes the account the lookup finds by `id` (`_findRawById`), in
   * whatever spelling it is stored (ECCdigital/tickets#322).
   */
  static async deleteUser(id) {
    const rawUser = await UserManager._findRawById(id);
    if (!rawUser) {
      return { deletedCount: 0 };
    }
    return await UserModel.deleteOne({ _id: rawUser._id });
  }

  static async getUserByHookID(hookID) {
    const rawUser = await UserModel.findOne({ "hooks.id": hookID });

    if (!rawUser) {
      return null;
    }

    return rawUser.toEntity();
  }

  /**
   * The membership picture of a user (glossary "Mitgliedschaftsbild", ADR
   * 0004): loaded once per user, what the principal of the authorization
   * and the sign-in answer are built from. The instance flags, and per
   * active membership the tenant, the owner flag, the supervision of the
   * tenant (a tenant whose document is gone reads as one without a stored
   * level), the role levels merged over the role catalogue and the two
   * extras of the roles. Two memberships in one tenant merge into one
   * entry. The instance, the memberships, the roles of a tenant and the
   * tenants are read once each; roles are configuration (ticket 22/4).
   *
   * @param {string} userId
   * @returns {Promise<{instanceOwner: boolean, mayCreateTenant: boolean, memberships: Array<{tenantId: string, isOwner: boolean, supervision: {supervisionLevel: string, supervisionChangedAt: Date|null, supervisionReason: string|null}, grants: Object<string, Object<string, boolean>>, adminInterfaces: string[], freeBookings: boolean}>}>}
   */
  static async getMembershipPicture(userId) {
    const instance = await InstanceManager.getInstance(false);
    const memberships = (
      await MembershipManager.getMembershipsByUserID(userId)
    ).filter((m) => m.status === "active");

    const entries = [];
    for (const membership of memberships) {
      let entry = entries.find((e) => e.tenantId === membership.tenantId);
      if (!entry) {
        entry = {
          tenantId: membership.tenantId,
          isOwner: membership.owner,
          supervision: null,
          grants: Object.fromEntries(ROLE_GROUPS.map((group) => [group, {}])),
          adminInterfaces: [],
          freeBookings: false,
        };
        entries.push(entry);
      }
      const roles = await RoleManager.getRolesByIds(
        membership.roles,
        membership.tenantId,
      );
      for (const role of roles) {
        mergeRoleInto(entry, role);
      }
    }

    const tenants = await TenantManager.getTenantsByIds(
      entries.map((entry) => entry.tenantId),
      DOMAIN,
    );
    for (const entry of entries) {
      entry.supervision = supervisionOf(
        tenants.find((t) => t.id === entry.tenantId),
      );
    }

    const isInstanceOwner = instance.ownerUserIds.some((id) =>
      userIdsMatch(id, userId),
    );
    return {
      instanceOwner: isInstanceOwner,
      mayCreateTenant:
        isInstanceOwner ||
        instance.allowAllUsersToCreateTenant === true ||
        instance.allowedUsersToCreateTenant.some((id) =>
          userIdsMatch(id, userId),
        ),
      memberships: entries,
    };
  }

  /**
   * The sign-in answer (`/auth/signin`, `/auth/me`, the SSO and the card
   * sign-in): a projection of the membership picture, never its source
   * (ADR 0004). Per tenant the owner flag, the admin interfaces (an owner
   * gets every one), `freeBookings`, the role levels written out by group
   * and the supervision of the tenant (tenant supervision spec §6.1). A
   * declined tenant shows every flag here; only the principal lets the
   * membership rest.
   *
   * @param {string} userId
   * @returns {Promise<Object>}
   */
  static async getUserPermissions(userId) {
    return signInPermissionsOf(await UserManager.getMembershipPicture(userId));
  }
}

/** The admin interfaces every tenant owner sees, whatever the roles say. */
const OWNER_INTERFACES = Object.freeze([
  "tenants",
  "users",
  "locations",
  "roles",
  "bookings",
  "coupons",
  "rooms",
  "resources",
  "tickets",
  "events",
  "media",
]);

/**
 * The sign-in answer from the membership picture: see `getUserPermissions`.
 *
 * @param {Object} picture - The answer of `getMembershipPicture`.
 * @returns {Object}
 */
function signInPermissionsOf(picture) {
  return {
    tenants: picture.memberships.map((membership) => ({
      tenantId: membership.tenantId,
      isOwner: membership.isOwner,
      adminInterfaces: membership.isOwner
        ? [...new Set([...membership.adminInterfaces, ...OWNER_INTERFACES])]
        : [...membership.adminInterfaces],
      freeBookings: membership.freeBookings,
      ...Object.fromEntries(
        ROLE_GROUPS.map((group) => [group, { ...membership.grants[group] }]),
      ),
      ...membership.supervision,
    })),
    allowCreateTenant: picture.mayCreateTenant,
    instanceOwner: picture.instanceOwner,
  };
}

/**
 * Merges a role into an entry of the membership picture: a level a role
 * grants stays granted, the extras union (`adminInterfaces`) and or
 * (`freeBookings`).
 */
function mergeRoleInto(entry, role) {
  entry.adminInterfaces = [
    ...new Set([...entry.adminInterfaces, ...role.adminInterfaces]),
  ];
  entry.freeBookings ||= role.freeBookings;

  for (const group of ROLE_GROUPS) {
    if (!role[group]) {
      continue;
    }
    for (const level of ROLE_LEVELS) {
      entry.grants[group][level] ||= role[group][level];
    }
  }
}

module.exports = UserManager;
