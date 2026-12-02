const Invitation = require("../entities/tenant/invitation");
const MembershipManager = require("../data-managers/membership-manager");
const mailService = require("../mail-service");
const crypto = require("crypto");
const InvitationManager = require("../data-managers/invitation-manager");
const ChallengeManager = require("../data-managers/challenge-manager");
const ChallengeService = require("./challenge/challenge-service");
const { normalizeUserId, userIdsMatch } = require("../utilities/user-id-utils");
const TenantManager = require("../data-managers/tenant-manager");
const { DOMAIN } = require("./authorization/reach");
const { RoleManager } = require("../data-managers/role-manager");
const createComponentLogger = require("../../middleware/logger");

const { personHash } = require("../../middleware/log-hash");

const logger = createComponentLogger("invitation-service.js");

/**
 * Writes a membership taken up by an invitation (`membership.roles`): the
 * tenant and the member as `user_hash`. The member acts, not the
 * administration, so there is no `actor_hash`; never the token.
 */
function logMembershipTakenUp(tenantId, userId, msg) {
  logger.info(
    {
      logEvent: "membership.roles",
      result: "ok",
      tenantId,
      userHash: personHash(userId),
    },
    msg,
  );
}

class InvitationService {
  static async createInvitation(
    params = {
      tenantId: null,
      type: "",
      roles: [],
      challenges: [],
      intendedUserId: null,
      maxUses: null,
      expiresAt: null,
    },
  ) {
    if (!params.tenantId) {
      throw new Error("Tenant ID is required to create an invitation");
    }

    if (params.intendedUserId) {
      params.intendedUserId = normalizeUserId(params.intendedUserId);
    }

    if (params.type === "single" && params.intendedUserId) {
      const existingInvitations =
        await InvitationManager.getInvitationsByTenantIDAndUserID(
          params.tenantId,
          params.intendedUserId,
        );
      const activeDuplicate = existingInvitations.find(
        (invitation) =>
          invitation.type === "single" &&
          invitation.status === "active" &&
          invitation.usedCount < 1,
      );
      if (activeDuplicate) {
        throw {
          message: "Active invitation already exists for this user",
          code: 409,
        };
      }
    }

    const token = crypto.randomBytes(32).toString("hex");

    const challenges = await ChallengeManager.getChallengesByTenantID(
      params.tenantId,
    );

    const activeChallenges = challenges.filter((c) => c.enabled);

    const challengeRefs = params.challenges.filter((challengeId) =>
      activeChallenges.some((c) => c.id === challengeId),
    );

    const invitation = new Invitation({
      ...params,
      token,
      challenges: challengeRefs,
    });

    try {
      return await InvitationManager.createInvitation(
        params.tenantId,
        invitation,
      );
    } catch (error) {
      if (
        params.type === "single" &&
        params.intendedUserId &&
        isDuplicateSingleInvitationError(error)
      ) {
        throw {
          message: "Active invitation already exists for this user",
          code: 409,
        };
      }

      throw error;
    }
  }

  static async sendInvitationMail(tenantID, token, recipientEmail = null) {
    const invitation = await InvitationManager.getInvitationByToken(token);

    validateInvitation(invitation, tenantID, recipientEmail);

    if (!recipientEmail && !invitation.intendedUserId) {
      throw new Error("No recipient email or intended user ID provided");
    }

    await sendInvitation(
      tenantID,
      recipientEmail ? recipientEmail : invitation.intendedUserId,
      token,
    );

    return true;
  }

  static async resendInvitationMail(tenantID, userID) {
    const invitation =
      await InvitationManager.getInvitationsByTenantIDAndUserID(
        tenantID,
        userID,
      );

    if (!invitation) {
      throw new Error("Invitation not found");
    }

    await InvitationManager.updateInvitation(tenantID, invitation[0].token, {
      status: "active",
    });

    await sendInvitation(
      tenantID,
      invitation[0].intendedUserId,
      invitation[0].token,
    );

    await MembershipManager.updateMembership(tenantID, userID, {
      status: "pending",
    });

    return true;
  }

  static async verifyInvitation(tenantID, token, userID = null) {
    const invitation = await InvitationManager.getInvitationByToken(token);

    validateInvitation(invitation, tenantID, userID);

    return invitation;
  }

  /**
   * Claim an invitation for a user without accepting it yet.
   *
   * Persists the invitation context (tenant + token) on a pending membership so
   * it can be reliably recovered later via {@link getPendingInvitationsForUser},
   * independent of any email-verification redirect or device. Does NOT consume a
   * use of the invitation - that only happens on {@link acceptInvitation}.
   *
   * @param {string} tenantID
   * @param {string} token
   * @param {string} userID
   * @returns {Promise<Object>} the validated invitation entity
   */
  static async claimInvitationForUser(tenantID, token, userID) {
    const invitation = await InvitationManager.getInvitationByToken(token);

    validateInvitation(invitation, tenantID, userID);

    await this._ensureMembershipInvite(tenantID, userID, token);

    return invitation;
  }

  static async acceptInvitation(tenantID, token, userID) {
    const invitationEntity =
      await InvitationManager.getInvitationByToken(token);

    validateInvitation(invitationEntity, tenantID, userID);

    let { membership } = await this._ensureMembershipInvite(
      tenantID,
      userID,
      token,
    );

    membership = await this._syncChallengeStatesWithInvitation(
      tenantID,
      token,
      membership,
    );

    let membershipInvite = membership.invitations.find(
      (i) => i.token === token,
    );

    // Early exit if already completed
    if (membershipInvite && membershipInvite.status === "completed") {
      const roles = await InvitationService.getInvitationRoles(tenantID, token);
      return {
        success: true,
        message: "Invitation already completed",
        roles,
      };
    }

    membershipInvite = membership.invitations.find((i) => i.token === token);

    if (membershipInvite && membershipInvite.status === "rejected") {
      throw { message: "Invitation has been rejected previously", code: 410 };
    }

    let challengeResults = [];
    let pendingManualApproval = false;

    if (invitationEntity.challenges && invitationEntity.challenges.length > 0) {
      for (const challengeID of invitationEntity.challenges) {
        try {
          const result = await ChallengeService.performChallenge(
            challengeID,
            userID,
            tenantID,
          );

          challengeResults.push({
            challengeID,
            success: result.success,
            message: result.message,
            pendingApproval: result.pendingApproval || false,
          });

          const mem = await MembershipManager.getMembershipByTenantAndUserID(
            tenantID,
            userID,
          );
          const inv = mem.invitations.find((i) => i.token === token);
          if (inv) {
            this._upsertChallengeStateInMemory(inv, challengeID, {
              status: result.pendingApproval
                ? "pending_approval"
                : result.success
                  ? "passed"
                  : "failed",
              message: result.message,
            });
            await MembershipManager.updateMembership(tenantID, userID, {
              invitations: mem.invitations,
            });
          }

          // Check if this is a manual approval challenge that's pending
          if (result.pendingApproval) {
            pendingManualApproval = true;
          }
        } catch (error) {
          challengeResults.push({
            challengeID,
            success: false,
            message: error.message || "Unknown error occurred",
          });

          const mem = await MembershipManager.getMembershipByTenantAndUserID(
            tenantID,
            userID,
          );
          const inv = mem.invitations.find((i) => i.token === token);
          if (inv) {
            this._upsertChallengeStateInMemory(inv, challengeID, {
              status: "failed",
              message: error.message || "Unknown error occurred",
            });
            await MembershipManager.updateMembership(tenantID, userID, {
              invitations: mem.invitations,
            });
          }
        }
      }
    }

    const allChallengesPassed = challengeResults.every((cr) => cr.success);

    if (pendingManualApproval) {
      const mem = await MembershipManager.getMembershipByTenantAndUserID(
        tenantID,
        userID,
      );
      const inv = mem.invitations.find((i) => i.token === token);

      if (inv) {
        inv.status = "pending_approval";
      }

      await MembershipManager.updateMembership(tenantID, userID, {
        invitations: mem.invitations,
      });

      const consumed = await InvitationManager.consumeUse(tenantID, token);
      if (consumed && consumed.type === "single") {
        const exhausted =
          consumed.type === "single" ||
          (consumed.maxUses != null && consumed.usedCount >= consumed.maxUses);
        if (exhausted) {
          await InvitationManager.updateInvitation(tenantID, token, {
            status: "exhausted",
          });
        }
      }

      return {
        success: false,
        message: "Your membership is pending manual approval",
        pendingApproval: true,
        challengeResults,
      };
    } else if (allChallengesPassed) {
      const roles = await InvitationService.getInvitationRoles(tenantID, token);

      const mem = await MembershipManager.getMembershipByTenantAndUserID(
        tenantID,
        userID,
      );

      const inv = mem.invitations.find((i) => i.token === token);
      if (inv) {
        inv.status = "completed";
      }

      const memberRoles = Array.from(new Set([...(mem.roles || []), ...roles]));
      await MembershipManager.updateMembership(tenantID, userID, {
        status: "active",
        roles: memberRoles,
        invitations: mem.invitations,
      });

      const consumed = await InvitationManager.consumeUse(tenantID, token);
      if (consumed) {
        const exhausted =
          consumed.type === "single" ||
          (consumed.maxUses != null && consumed.usedCount >= consumed.maxUses);
        if (exhausted) {
          await InvitationManager.updateInvitation(tenantID, token, {
            status: "exhausted",
          });
        }
      }

      logMembershipTakenUp(tenantID, userID, "Invitation accepted");

      if (mem.status !== "active") {
        await notifyOwnersOfNewMember(tenantID, userID, memberRoles);
      }

      return {
        success: true,
        message: "Invitation accepted successfully",
        roles,
      };
    } else {
      const mem = await MembershipManager.getMembershipByTenantAndUserID(
        tenantID,
        userID,
      );
      const inv = mem.invitations.find((i) => i.token === token);

      if (inv) {
        inv.status = "failed";
        inv.reason = challengeResults
          .filter((cr) => !cr.success)
          .map((fc) => fc.message)
          .join("; ");
      }

      const failedChallenges = challengeResults.filter((cr) => !cr.success);

      if (membershipInvite) {
        membershipInvite.reason = failedChallenges
          .map((fc) => fc.message)
          .join("; ");
      }

      await MembershipManager.updateMembership(tenantID, userID, {
        invitations: mem.invitations,
      });

      return {
        success: false,
        message: "Some challenges failed",
        challengeResults,
      };
    }
  }

  static async tryFinalizePendingInvitationsForUser(tenantID, userID) {
    let membership = await MembershipManager.getMembershipByTenantAndUserID(
      tenantID,
      userID,
    );
    if (!membership) return [];

    const results = [];
    const wasActive = membership.status === "active";

    for (const inv of membership.invitations || []) {
      membership = await this._syncChallengeStatesWithInvitation(
        tenantID,
        inv.token,
        membership,
      );
      const refreshed = membership.invitations.find(
        (i) => i.token === inv.token,
      );
      if (!refreshed) continue;

      const prev = refreshed.status;
      const next = InvitationService.computeInvitationStatus(refreshed);
      if (prev !== next) {
        refreshed.status = next;
      }
      if (next === "failed") {
        refreshed.reason = (refreshed.challengeStates || [])
          .filter((c) => c.status === "failed")
          .map((c) => c.message)
          .join("; ");
      }
      if (next === "completed" && prev !== "completed") {
        const roles = await InvitationService.getInvitationRoles(
          tenantID,
          refreshed.token,
        );
        membership.roles = Array.from(
          new Set([...(membership.roles || []), ...roles]),
        );
        membership.status = "active";
      }
    }

    await MembershipManager.updateMembership(tenantID, userID, {
      invitations: membership.invitations,
      status: membership.status,
      roles: membership.roles,
    });

    if (!wasActive && membership.status === "active") {
      logMembershipTakenUp(
        tenantID,
        userID,
        "Invitation completed after approval",
      );
      await notifyOwnersOfNewMember(tenantID, userID, membership.roles);
    }

    for (const inv of membership.invitations || []) {
      results.push({
        token: inv.token,
        status: inv.status,
      });
    }

    return results;
  }

  static async deleteUserInvitations(tenantID, userID) {
    const invitations =
      await InvitationManager.getInvitationsByTenantIDAndUserID(
        tenantID,
        userID,
      );
    if (!invitations) {
      return true;
    }
    for (const invitation of invitations) {
      await InvitationManager.deleteInvitation(tenantID, invitation.token);
    }
    return true;
  }

  static async deleteUserInvitation(tenantID, userID, token) {
    const membership = await MembershipManager.getMembershipByTenantAndUserID(
      tenantID,
      userID,
    );

    if (!membership) {
      throw new Error("Membership not found");
    }

    const invite = (membership.invitations || []).find(
      (i) => i.token === token,
    );

    if (!invite) {
      throw new Error("Invitation not found in membership");
    }

    const invitation = await InvitationManager.getInvitationByToken(token);

    if (
      invitation &&
      userIdsMatch(invitation.intendedUserId, userID) &&
      invitation.type === "single"
    ) {
      await InvitationManager.deleteInvitation(tenantID, token);
    }

    await MembershipManager.updateMembership(tenantID, userID, {
      invitations: (
        await MembershipManager.getMembershipByTenantAndUserID(tenantID, userID)
      ).invitations.filter((inv) => inv.token !== token),
    });

    return true;
  }

  static async deleteInvitation(tenantID, token) {
    const invitation = await InvitationManager.getInvitationByToken(token);
    if (!invitation) {
      throw new Error("Invitation not found");
    }
    if (invitation.tenantId !== tenantID) {
      throw new Error("Invitation does not belong to this tenant");
    }
    await InvitationManager.deleteInvitation(tenantID, token);
    return true;
  }

  static async getMultiUseInvitations(tenantID) {
    const invitations =
      await InvitationManager.getInvitationsByTenantID(tenantID);
    return invitations.filter((invitation) => invitation.type === "multi");
  }

  static async getPendingInvitationsForUser(userID) {
    // 1) Invitations directly intended for this user (single invites).
    const directInvitations =
      await InvitationManager.getInvitationByUserID(userID);

    // 2) Invitations referenced via the user's memberships. This covers
    //    multi-use / public-link invites which have no intendedUserId but were
    //    claimed for the user (e.g. on registration).
    const memberships = await MembershipManager.getMembershipsByUserID(userID);
    const membershipTokens = new Set();
    for (const membership of memberships) {
      for (const invite of membership.invitations || []) {
        if (
          invite.status === "pending" ||
          invite.status === "pending_approval"
        ) {
          membershipTokens.add(invite.token);
        }
      }
    }

    const membershipInvitations = [];
    for (const token of membershipTokens) {
      const invitation = await InvitationManager.getInvitationByToken(token);
      if (invitation) {
        membershipInvitations.push(invitation);
      }
    }

    // Merge unique by token (direct invitations take precedence).
    const byToken = new Map();
    for (const invitation of [...membershipInvitations, ...directInvitations]) {
      byToken.set(invitation.token, invitation);
    }

    return Array.from(byToken.values()).filter(
      (invitation) =>
        invitation.status === "active" &&
        (!invitation.expiresAt || Date.now() <= invitation.expiresAt) &&
        (invitation.type === "multi"
          ? invitation.maxUses == null ||
            invitation.usedCount < invitation.maxUses
          : invitation.usedCount < 1),
    );
  }

  /**
   * The pending invitations of a user as their own list answers them
   * (`invitation.readMine`): token, tenant and the tenant's name. The
   * tenants are read by the domain whatever their level - the invitation
   * vouches for its tenant's name.
   *
   * @param {string} userID
   * @returns {Promise<{token: string, tenantId: string, tenantName: string}[]>}
   */
  static async getMyInvitations(userID) {
    const invitations =
      await InvitationService.getPendingInvitationsForUser(userID);
    const tenants = await TenantManager.getTenantsByIds(
      invitations.map((invitation) => invitation.tenantId),
      DOMAIN,
    );
    return invitations.map((invitation) => ({
      token: invitation.token,
      tenantId: invitation.tenantId,
      tenantName: tenants.find((t) => t.id === invitation.tenantId)?.name || "",
    }));
  }

  static async rejectInvitation(tenantID, token, userID) {
    const invitation = await InvitationManager.getInvitationByToken(token);

    validateInvitation(invitation, tenantID, userID);

    if (!userIdsMatch(invitation.intendedUserId, userID)) {
      throw new Error("This invitation is not intended for you");
    }

    await MembershipManager.updateMembership(tenantID, userID, {
      status: "rejected",
    });

    await InvitationManager.updateInvitation(tenantID, token, {
      status: "rejected",
    });

    return true;
  }

  static async getInvitationRoles(tenantID, token) {
    const invitation = await InvitationManager.getInvitationByToken(token);

    if (!invitation) {
      throw { message: "Invalid invitation token", code: 404 };
    }
    if (invitation.tenantId !== tenantID) {
      throw { message: "Invitation does not belong to this tenant", code: 400 };
    }

    const roles = [...invitation.roles];

    for (const challenge of invitation.challenges) {
      const challengeEntity = await ChallengeManager.getChallengeByID(
        tenantID,
        challenge,
      );
      if (challengeEntity && challengeEntity.enabled) {
        for (const role of challengeEntity.rolesToAssign) {
          if (!roles.includes(role)) {
            roles.push(role);
          }
        }
      }
    }
    return roles;
  }

  static async _ensureMembershipInvite(tenantID, userID, token) {
    let membership = await MembershipManager.getMembershipByTenantAndUserID(
      tenantID,
      userID,
    );

    if (!membership) {
      await MembershipManager.addMembership(tenantID, {
        userId: userID,
        status: "pending",
        source: "invite",
        invitations: [{ token, status: "pending", challengeStates: [] }],
      });
      membership = await MembershipManager.getMembershipByTenantAndUserID(
        tenantID,
        userID,
      );
    }
    let invite = (membership.invitations || []).find((i) => i.token === token);
    if (!invite) {
      membership.invitations.push({
        token,
        status: "pending",
        challengeStates: [],
      });
      await MembershipManager.updateMembership(tenantID, userID, {
        invitations: membership.invitations,
      });
      membership = await MembershipManager.getMembershipByTenantAndUserID(
        tenantID,
        userID,
      );
      invite = membership.invitations.find((i) => i.token === token);
    }
    return { membership, invite };
  }

  static async _syncChallengeStatesWithInvitation(tenantID, token, membership) {
    const invitationEntity =
      await InvitationManager.getInvitationByToken(token);
    if (!invitationEntity) return membership;

    const invite = membership.invitations.find((i) => i.token === token);
    if (!invite) return membership;

    const currentIds = new Set(invitationEntity.challenges || []);
    const states = invite.challengeStates || [];

    const filtered = states.filter((cs) => currentIds.has(cs.challengeId));

    for (const cid of currentIds) {
      if (!filtered.find((cs) => cs.challengeId === cid)) {
        filtered.push({
          challengeId: cid,
          status: "pending",
          message: "",
          updatedAt: new Date(),
          approvedBy: null,
        });
      }
    }

    invite.challengeStates = filtered;
    await MembershipManager.updateMembership(tenantID, membership.userId, {
      invitations: membership.invitations,
    });
    return await MembershipManager.getMembershipByTenantAndUserID(
      tenantID,
      membership.userId,
    );
  }

  static _upsertChallengeStateInMemory(invite, challengeID, next) {
    const idx = (invite.challengeStates || []).findIndex(
      (cs) => cs.challengeId === challengeID,
    );
    const entry = {
      challengeId: challengeID,
      status: next.status,
      message: next.message || "",
      updatedAt: new Date(),
      approvedBy: next.approvedBy || null,
    };
    if (idx >= 0) invite.challengeStates[idx] = entry;
    else {
      invite.challengeStates = invite.challengeStates || [];
      invite.challengeStates.push(entry);
    }
  }

  static computeInvitationStatus(invite, { lockCompleted = true } = {}) {
    if (lockCompleted && invite.status === "completed") return "completed";
    const states = invite.challengeStates || [];
    if (states.some((s) => s.status === "failed")) return "failed";
    if (states.some((s) => s.status === "rejected")) return "rejected";
    if (states.some((s) => s.status === "pending_approval"))
      return "pending_approval";
    if (states.length === 0 || states.every((s) => s.status === "passed"))
      return "completed";
    return "pending";
  }

  /**
   * Approval auf Membership-Ebene setzen (nicht in der Challenge-Config).
   * Optional kann token übergeben werden, sonst werden alle passenden Invites des Users aktualisiert.
   */
  static async approveManualChallenge(
    tenantID,
    { userId, challengeId, adminId, token = null },
  ) {
    const membership = await MembershipManager.getMembershipByTenantAndUserID(
      tenantID,
      userId,
    );
    if (!membership) {
      throw { message: "Membership not found", code: 404 };
    }
    const targets = (membership.invitations || []).filter((inv) => {
      if (token && inv.token !== token) return false;
      return (inv.challengeStates || []).some(
        (cs) =>
          cs.challengeId === challengeId &&
          (cs.status === "pending_approval" ||
            cs.status === "pending" ||
            cs.status === "rejected"),
      );
    });
    const now = new Date();
    for (const inv of targets) {
      const cs = inv.challengeStates.find((c) => c.challengeId === challengeId);
      cs.status = "passed";
      cs.approvedBy = adminId || null;
      cs.message = "APPROVED_BY_ADMIN";
      cs.updatedAt = now;
    }
    await MembershipManager.updateMembership(tenantID, userId, {
      invitations: membership.invitations,
    });
    return { updatedInvitations: targets.map((t) => t.token) };
  }

  static async rejectManualChallenge(
    tenantID,
    { challengeId, userId, adminId, reason, token = null },
  ) {
    const membership = await MembershipManager.getMembershipByTenantAndUserID(
      tenantID,
      userId,
    );
    if (!membership) {
      throw { message: "Membership not found", code: 404 };
    }
    const targets = (membership.invitations || []).filter((inv) => {
      if (token && inv.token !== token) return false;
      return (inv.challengeStates || []).some(
        (cs) =>
          cs.challengeId === challengeId &&
          (cs.status === "pending_approval" || cs.status === "pending"),
      );
    });
    const now = new Date();
    for (const inv of targets) {
      const cs = inv.challengeStates.find((c) => c.challengeId === challengeId);
      cs.status = "rejected";
      cs.approvedBy = adminId || null;
      cs.message = reason || "REJECTED_BY_ADMIN";
      cs.updatedAt = now;
    }
    await MembershipManager.updateMembership(tenantID, userId, {
      invitations: membership.invitations,
    });
    return { updatedInvitations: targets.map((t) => t.token) };
  }
}

module.exports = InvitationService;

/** The invitation, a tenant notice to the address named. */
function sendInvitation(tenantId, to, token) {
  return mailService.notify("INVITATION", { tenantId, to, token });
}

/**
 * Tells the owners that somebody became an active member by an invitation
 * (ECCdigital/tickets#36), naming the member's roles. A notice that cannot
 * be composed or sent is logged; the membership stands.
 */
async function notifyOwnersOfNewMember(tenantId, userId, roleIds = []) {
  try {
    const roles = await RoleManager.getRolesByIds(roleIds, tenantId);
    const roleNames = roleIds
      .map((id) => roles.find((role) => role.id === id)?.name)
      .filter(Boolean);
    await mailService.notify("INVITATION_ACCEPTED", {
      tenantId,
      userId,
      roleNames,
    });
  } catch (error) {
    logger.error({ tenantId, err: error }, "Owners not told of a new member");
  }
}

function isDuplicateSingleInvitationError(error) {
  return error && error.code === 11000;
}

function validateInvitation(invitation, tenantID, userID = null) {
  if (!invitation) {
    throw { message: "Invalid invitation token", code: 404 };
  }

  if (invitation.tenantId !== tenantID) {
    throw { message: "Invitation does not belong to this tenant", code: 400 };
  }

  if (invitation.status === "revoked") {
    throw { message: "Invitation has been revoked", code: 410 };
  }

  if (invitation.expiresAt && Date.now() > invitation.expiresAt) {
    throw { message: "Invitation has expired", code: 410 };
  }

  if (invitation.type === "single" && invitation.usedCount >= 1) {
    throw { message: "Invitation has already been used", code: 410 };
  }

  if (
    invitation.maxUses &&
    invitation.usedCount &&
    invitation.usedCount >= invitation.maxUses
  ) {
    throw { message: "Invitation has reached its maximum uses", code: 410 };
  }

  if (
    userID &&
    invitation.intendedUserId &&
    !userIdsMatch(invitation.intendedUserId, userID)
  ) {
    throw { message: "This invitation is not intended for you", code: 403 };
  }

  return true;
}
