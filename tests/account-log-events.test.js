/**
 * The account events of the log standard (ECCdigital/tickets#1453):
 * `account.signup`, `account.verify`, `account.password_reset` and
 * `account.password_change` with `result`, a `reason` where refused and the
 * person as `user_hash`; the interventions of the administration
 * (`account.suspend`, `account.delete`, `membership.roles`) with the person
 * concerned in `user_hash` and the one who acts in `actor_hash`. No line
 * names an address, a token, a hook or a password, and the answers stay as
 * they were.
 *
 * The public routes run on the real authentication router on a bare express
 * app, the user store in memory below `UserManager` at the model; the
 * administration's routes on the lifecycle harness.
 */

const { createHmac } = require("node:crypto");
const { expect } = require("chai");
const express = require("express");
const request = require("supertest");
const sinon = require("sinon");

process.env.CRYPTO_SECRET =
  process.env.CRYPTO_SECRET || "0123456789abcdef0123456789abcdef";
process.env.JWT_SECRET = process.env.JWT_SECRET || "account-log-secret";

const { requestContext } = require("../src/middleware/logger");
const { errorHandler } = require("../src/middleware/error-handler");
const authenticationRouter = require("../src/platform/authentication/authentication-router");
const UserManager = require("../src/commons/data-managers/user-manager");
const MembershipManager = require("../src/commons/data-managers/membership-manager");
const InvitationManager = require("../src/commons/data-managers/invitation-manager");
const UserModel = require("../src/commons/data-managers/models/userModel");
const BlacklistManager = require("../src/commons/data-managers/blacklist-manager");
const mailService = require("../src/commons/mail-service");
const MailerService = require("../src/commons/mail-service/mail-service");
const { whenIdle } = require("../src/commons/services/user/after-answer");
const {
  installHarness,
  ADMIN,
  OWNER: OWNER_H,
  CUSTOMER,
  TENANT,
} = require("./helpers/booking-lifecycle-harness");
const FavoriteManager = require("../src/commons/data-managers/favorite-manager");
const { RoleManager } = require("../src/commons/data-managers/role-manager");
const MembershipService = require("../src/commons/services/membership/membership-service");
const { captureLogLines, logLineProblems } = require("./helpers/log-lines");
const {
  installInMemoryRateLimitEvents,
} = require("./helpers/in-memory-rate-limit-events");
const { installMailStackStore } = require("./helpers/mail-stack-fixtures");
const {
  installBlacklistCollection,
} = require("./helpers/blacklist-collection");
const {
  account,
  installUserCollection,
} = require("./helpers/auth-user-collection");

const SECRET = "account-log-hash-secret";
const PASSWORD = "richtig-1234";

const OWNER = "owner@example.test";
const UNVERIFIED = "pending@example.test";
const UNKNOWN = "nobody@example.test";

/** The hash of an address as the spec defines it, computed here on its own. */
const hashOf = (address) =>
  createHmac("sha256", SECRET)
    .update(address.trim().toLowerCase())
    .digest("hex");

/** The mail transport: takes every mail, sends none. */
function installTransport() {
  const transport = {
    sent: [],
    async sendMail(options) {
      this.sent.push(options);
      return { messageId: `<log-${this.sent.length}@example.test>` };
    },
    close() {},
  };
  sinon.stub(MailerService, "getTransporter").returns(transport);
  return transport;
}

/**
 * Ends the capture and holds every caught line against the field schema,
 * except those of the mail service: `mail.send` and its address in
 * `mail_to` are ECCdigital/tickets#1449's.
 */
function stopAndCheck(log) {
  try {
    log.stop();
  } catch {
    // Checked below, without the mail service's lines.
  }
  const problems = log.lines
    .filter((line) => line.component !== "mail-service.js")
    .flatMap((line) =>
      logLineProblems(line).map((p) => `${p}: ${JSON.stringify(line)}`),
    );
  expect(problems).to.deep.equal([]);
}

let secretBefore;
before(function () {
  secretBefore = process.env.LOG_HASH_SECRET;
});
after(function () {
  if (secretBefore === undefined) delete process.env.LOG_HASH_SECRET;
  else process.env.LOG_HASH_SECRET = secretBefore;
});

describe("account events (ECCdigital/tickets#1453)", function () {
  let log;
  let docs;

  const linesOf = (event) => log.lines.filter((l) => l.log_event === event);

  describe("public account routes", function () {
    let app;

    before(function () {
      app = express();
      app.set("trust proxy", true);
      app.use(requestContext);
      app.use(express.json());
      app.use("/auth", authenticationRouter);
      app.use(errorHandler);
    });

    beforeEach(function () {
      process.env.LOG_HASH_SECRET = SECRET;
      installInMemoryRateLimitEvents();
      installMailStackStore();
      installBlacklistCollection();
      UserManager.getUser.restore();
      docs = installUserCollection([
        account(OWNER, PASSWORD),
        account(UNVERIFIED, PASSWORD, { isVerified: false }),
      ]);
      installTransport();
      log = captureLogLines();
    });

    afterEach(async function () {
      await whenIdle();
      sinon.restore();
      stopAndCheck(log);
    });

    const signup = (id, extra = {}) =>
      request(app)
        .post("/auth/signup")
        .send({
          id,
          password: "neu-1234",
          firstName: "Neu",
          lastName: "Nutzer",
          ...extra,
        });

    describe("POST /auth/signup", function () {
      it("refuses an address that has an account: rejected with reason and user_hash", async function () {
        const res = await signup(OWNER);
        await whenIdle();

        expect(res.status).to.equal(201);
        const [line, ...more] = linesOf("account.signup");
        expect(more).to.deep.equal([]);
        expect(line).to.include({
          level: 30,
          result: "rejected",
          reason: "account_exists",
          user_hash: hashOf(OWNER),
        });
        expect(line).to.not.have.property("tenant_id");
        expect(line.request_id).to.be.a("string");
      });

      describe("over an invitation", function () {
        const TOKEN = "invite-token-4711";
        let invitation;
        let memberships;

        beforeEach(function () {
          invitation = {
            tenantId: "tenant-1",
            token: TOKEN,
            type: "single",
            status: "active",
            intendedUserId: UNKNOWN,
            usedCount: 0,
            roles: [],
            challenges: [],
          };
          memberships = [];
          sinon
            .stub(InvitationManager, "getInvitationByToken")
            .callsFake(async (token) =>
              token === TOKEN ? { ...invitation } : null,
            );
          // Stubbed by the mail stack already.
          MembershipManager.getMembershipByTenantAndUserID.callsFake(
            async (tenantId, userId) =>
              memberships.find(
                (m) => m.tenantId === tenantId && m.userId === userId,
              ),
          );
          sinon
            .stub(MembershipManager, "addMembership")
            .callsFake(async (tenantId, membership) => {
              memberships.push({ tenantId, ...membership });
            });
        });

        it("signs up ok with the tenant of the invitation", async function () {
          const res = await signup(UNKNOWN, {
            invitationToken: TOKEN,
            invitationTenantId: "tenant-1",
          });
          await whenIdle();

          expect(res.status).to.equal(201);
          expect(memberships).to.have.length(1);
          const [line, ...more] = linesOf("account.signup");
          expect(more).to.deep.equal([]);
          expect(line).to.include({
            level: 30,
            result: "ok",
            tenant_id: "tenant-1",
            user_hash: hashOf(UNKNOWN),
          });
          expect(JSON.stringify(log.lines)).to.not.include(TOKEN);
        });

        it("names no tenant when the invitation cannot be claimed", async function () {
          const res = await signup(UNKNOWN, {
            invitationToken: "no-such-token",
            invitationTenantId: "someone@example.test",
          });
          await whenIdle();

          expect(res.status).to.equal(201);
          const [line] = linesOf("account.signup");
          expect(line).to.include({ result: "ok", user_hash: hashOf(UNKNOWN) });
          expect(line).to.not.have.property("tenant_id");
          expect(JSON.stringify(log.lines)).to.not.include("no-such-token");
        });
      });

      it("refuses an address on the blacklist with its code, the answer as before", async function () {
        BlacklistManager.getEntryByValue.callsFake(async (value) =>
          value === "@spam.example"
            ? { id: "e1", value, kind: "domain", reason: "Spam" }
            : null,
        );

        const res = await signup("someone@spam.example");

        expect(res.status).to.equal(409);
        expect(res.body.error).to.equal("checkout.address_blacklisted");
        const [line, ...more] = linesOf("account.signup");
        expect(more).to.deep.equal([]);
        expect(line).to.include({
          level: 30,
          result: "rejected",
          reason: "checkout.address_blacklisted",
          user_hash: hashOf("someone@spam.example"),
        });
      });

      it("refuses a body without a password, the answer as before", async function () {
        const res = await request(app)
          .post("/auth/signup")
          .send({ id: UNKNOWN });

        expect(res.status).to.equal(400);
        expect(res.text).to.equal("Email and password are required");
        const [line, ...more] = linesOf("account.signup");
        expect(more).to.deep.equal([]);
        expect(line).to.include({
          result: "rejected",
          reason: "missing_credentials",
          user_hash: hashOf(UNKNOWN),
        });
      });

      it("names a failure after the answer as failed on error, without the address", async function () {
        UserModel.create.rejects(new Error("connection reset"));

        const res = await signup(UNKNOWN);
        await whenIdle();

        expect(res.status).to.equal(201);
        const [line, ...more] = linesOf("account.signup");
        expect(more).to.deep.equal([]);
        expect(line).to.include({
          level: 50,
          result: "failed",
          err_message: "connection reset",
          user_hash: hashOf(UNKNOWN),
        });
      });

      it("signs up a new address ok, without a tenant", async function () {
        await signup(UNKNOWN);
        await whenIdle();

        const [line, ...more] = linesOf("account.signup");
        expect(more).to.deep.equal([]);
        expect(line).to.include({ result: "ok", user_hash: hashOf(UNKNOWN) });
        expect(line).to.not.have.property("tenant_id");
      });
    });

    describe("POST /auth/verify-email", function () {
      const verifyHook = (id, status = "active") => ({
        id,
        type: "verify",
        status,
        payload: {},
      });
      const verify = (token, id) =>
        request(app).post("/auth/verify-email").send({ token, id });

      beforeEach(function () {
        docs.find((doc) => doc.id === UNVERIFIED).hooks = [
          verifyHook("hook-used", "revoked"),
          verifyHook("hook-fresh"),
        ];
      });

      it("refuses an expired link with its reason, the answer as before", async function () {
        const res = await verify("hook-used", UNVERIFIED);

        expect(res.status).to.equal(410);
        expect(res.text).to.equal("Hook already used or expired");
        const [line, ...more] = linesOf("account.verify");
        expect(more).to.deep.equal([]);
        expect(line).to.include({
          level: 30,
          step: "confirm",
          result: "rejected",
          reason: "expired_token",
          user_hash: hashOf(UNVERIFIED),
        });
        expect(JSON.stringify(log.lines)).to.not.include("hook-used");
      });

      it("refuses an unknown link and the link of another account apart", async function () {
        const unknown = await verify("hook-nope", UNVERIFIED);
        const other = await verify("hook-fresh", OWNER);

        expect(unknown.status).to.equal(400);
        expect(other.status).to.equal(400);
        expect(other.text).to.equal(unknown.text);
        expect(
          linesOf("account.verify").map(({ reason, user_hash }) => ({
            reason,
            user_hash,
          })),
        ).to.deep.equal([
          { reason: "invalid_token", user_hash: hashOf(UNVERIFIED) },
          { reason: "user_mismatch", user_hash: hashOf(OWNER) },
        ]);
      });

      it("verifies ok", async function () {
        const res = await verify("hook-fresh", UNVERIFIED);

        expect(res.status).to.equal(200);
        const [line, ...more] = linesOf("account.verify");
        expect(more).to.deep.equal([]);
        expect(line).to.include({
          step: "confirm",
          result: "ok",
          user_hash: hashOf(UNVERIFIED),
        });
        expect(JSON.stringify(log.lines)).to.not.include("hook-fresh");
      });
    });

    describe("POST /auth/resend-verification", function () {
      const resend = (id) =>
        request(app)
          .post("/auth/resend-verification")
          .send({ id, verifyUrl: "https://store.example.test/verify" });

      it("names after the answer what came of it, per address", async function () {
        for (const id of [UNVERIFIED, OWNER, UNKNOWN]) {
          const res = await resend(id);
          expect(res.status).to.equal(202);
        }
        await whenIdle();

        expect(
          linesOf("account.verify").map(
            ({ step, result, reason, user_hash }) => ({
              step,
              result,
              reason,
              user_hash,
            }),
          ),
        ).to.deep.equal([
          {
            step: "request",
            result: "ok",
            reason: undefined,
            user_hash: hashOf(UNVERIFIED),
          },
          {
            step: "request",
            result: "rejected",
            reason: "already_verified",
            user_hash: hashOf(OWNER),
          },
          {
            step: "request",
            result: "rejected",
            reason: "unknown_user",
            user_hash: hashOf(UNKNOWN),
          },
        ]);
      });
    });

    describe("POST /auth/forgot-password", function () {
      const forgot = (id) =>
        request(app)
          .post("/auth/forgot-password")
          .send({ id, resetUrl: "https://store.example.test/reset" });

      it("names an unknown address by the hash of what was entered", async function () {
        const res = await forgot("  Nobody@Example.test ");
        await whenIdle();

        expect(res.status).to.equal(200);
        const [line, ...more] = linesOf("account.password_reset");
        expect(more).to.deep.equal([]);
        expect(line).to.include({
          level: 30,
          step: "request",
          result: "rejected",
          reason: "unknown_user",
          user_hash: hashOf(UNKNOWN),
        });
      });

      it("sends the link of a known address ok", async function () {
        await forgot(OWNER);
        await whenIdle();

        const [line, ...more] = linesOf("account.password_reset");
        expect(more).to.deep.equal([]);
        expect(line).to.include({
          step: "request",
          result: "ok",
          user_hash: hashOf(OWNER),
        });
      });
    });

    describe("POST /auth/reset-password", function () {
      const NEW_PASSWORD = "ganz-neu-5678";
      const resetHook = (id, status = "active") => ({
        id,
        type: "forgot-password",
        status,
        payload: {},
      });
      const reset = (token, id) =>
        request(app)
          .post("/auth/reset-password")
          .send({ token, id, password: NEW_PASSWORD });

      beforeEach(function () {
        docs.find((doc) => doc.id === OWNER).hooks = [
          resetHook("reset-used", "released"),
          resetHook("reset-fresh"),
        ];
      });

      it("resets ok, without token or password in any line", async function () {
        const res = await reset("reset-fresh", OWNER);

        expect(res.status).to.equal(200);
        const [line, ...more] = linesOf("account.password_reset");
        expect(more).to.deep.equal([]);
        expect(line).to.include({
          step: "confirm",
          result: "ok",
          user_hash: hashOf(OWNER),
        });
        const text = JSON.stringify(log.lines);
        expect(text).to.not.include("reset-fresh");
        expect(text).to.not.include(NEW_PASSWORD);
      });

      it("refuses a used link and the link of another account, the answers as before", async function () {
        const used = await reset("reset-used", OWNER);
        const other = await reset("reset-fresh", UNVERIFIED);

        expect(used.status).to.equal(410);
        expect(used.text).to.equal("Token already used or expired");
        expect(other.status).to.equal(400);
        expect(other.text).to.equal("User ID does not match token");
        expect(
          linesOf("account.password_reset").map(
            ({ step, result, reason, user_hash }) => ({
              step,
              result,
              reason,
              user_hash,
            }),
          ),
        ).to.deep.equal([
          {
            step: "confirm",
            result: "rejected",
            reason: "expired_token",
            user_hash: hashOf(OWNER),
          },
          {
            step: "confirm",
            result: "rejected",
            reason: "user_mismatch",
            user_hash: hashOf(UNVERIFIED),
          },
        ]);
      });
    });
  });

  describe("signed-in and administration routes", function () {
    this.timeout(20000);

    let h;
    let memberships;

    beforeEach(async function () {
      process.env.LOG_HASH_SECRET = SECRET;
      h = await installHarness();
      UserManager.getUser.restore();
      UserManager.getRawUser.restore();
      docs = installUserCollection([
        account(ADMIN, PASSWORD),
        account(OWNER_H, PASSWORD),
        account(CUSTOMER, PASSWORD),
      ]);
      memberships = [
        {
          tenantId: TENANT,
          userId: CUSTOMER,
          status: "active",
          roles: [],
          owner: false,
          invitations: [],
        },
      ];
      sinon
        .stub(MembershipManager, "getMembershipsByTenantID")
        .callsFake(async () => memberships);
      sinon.stub(UserManager, "getUsersById").resolves([]);
      sinon.stub(MembershipManager, "setRolesForMembership").resolves();
      sinon.stub(MembershipManager, "removeRoleFromMembership").resolves();
      sinon.stub(MembershipManager, "updateMembership").resolves();
      sinon.stub(MembershipManager, "addMembership").resolves();
      sinon.stub(RoleManager, "getTenantRoles").resolves([{ id: "role-a" }]);
      log = captureLogLines();
    });

    afterEach(async function () {
      sinon.restore();
      await h.close();
      stopAndCheck(log);
    });

    const post = (path, body, by = ADMIN) =>
      h.api().post(path).set(h.as(by)).send(body);

    describe("POST /auth/resetpassword", function () {
      it("refuses a wrong current password with its reason, the answer as before", async function () {
        const res = await post(
          "/auth/resetpassword",
          { currentPassword: "falsch-0000", password: "neu-geheim-1" },
          CUSTOMER,
        );

        expect(res.status).to.equal(403);
        expect(res.text).to.equal("Current password is wrong");
        const [line, ...more] = linesOf("account.password_change");
        expect(more).to.deep.equal([]);
        expect(line).to.include({
          level: 30,
          result: "rejected",
          reason: "wrong_password",
          user_hash: hashOf(CUSTOMER),
        });
      });

      it("asks for the change ok, without either password in a line", async function () {
        const res = await post(
          "/auth/resetpassword",
          { currentPassword: PASSWORD, password: "neu-geheim-1" },
          CUSTOMER,
        );

        expect(res.status).to.equal(200);
        const [line, ...more] = linesOf("account.password_change");
        expect(more).to.deep.equal([]);
        expect(line).to.include({ result: "ok", user_hash: hashOf(CUSTOMER) });
        const text = JSON.stringify(log.lines);
        expect(text).to.not.include("neu-geheim-1");
        expect(text).to.not.include(PASSWORD);
      });
    });

    describe("suspension", function () {
      it("names the suspended person and the one who suspends, without a tenant", async function () {
        const res = await post(`/api/users/${CUSTOMER}/suspension`, {
          reason: "Beleidigt Personal",
        });

        expect(res.status).to.equal(200);
        const [line, ...more] = linesOf("account.suspend");
        expect(more).to.deep.equal([]);
        expect(line).to.include({
          level: 30,
          result: "ok",
          user_hash: hashOf(CUSTOMER),
          actor_hash: hashOf(ADMIN),
        });
        expect(line).to.not.have.property("tenant_id");
        expect(JSON.stringify(log.lines)).to.not.include("Beleidigt");
      });

      it("names the lifting of a suspension the same way", async function () {
        await post(`/api/users/${CUSTOMER}/suspension`, { reason: "Test" });

        const res = await h
          .api()
          .delete(`/api/users/${CUSTOMER}/suspension`)
          .set(h.as(ADMIN));

        expect(res.status).to.equal(200);
        const [line, ...more] = linesOf("account.unsuspend");
        expect(more).to.deep.equal([]);
        expect(line).to.include({
          result: "ok",
          user_hash: hashOf(CUSTOMER),
          actor_hash: hashOf(ADMIN),
        });
      });
    });

    describe("DELETE /api/users/:id", function () {
      it("names the removed person and the one who removes", async function () {
        sinon.stub(FavoriteManager, "removeFavoritesOfUser").resolves();

        const res = await h
          .api()
          .delete(`/api/users/${CUSTOMER}`)
          .set(h.as(ADMIN));

        expect(res.status).to.equal(200);
        const [line, ...more] = linesOf("account.delete");
        expect(more).to.deep.equal([]);
        expect(line).to.include({
          result: "ok",
          user_hash: hashOf(CUSTOMER),
          actor_hash: hashOf(ADMIN),
        });
      });
    });

    describe("membership.roles", function () {
      const rolesLines = () =>
        linesOf("membership.roles").map(
          ({ level, result, tenant_id, user_hash, actor_hash }) => ({
            level,
            result,
            tenant_id,
            user_hash,
            actor_hash,
          }),
        );
      const expected = {
        level: 30,
        result: "ok",
        tenant_id: TENANT,
        user_hash: hashOf(CUSTOMER),
        actor_hash: hashOf(OWNER_H),
      };

      it("names a change of the roles with both persons and the tenant", async function () {
        const res = await post(
          `/api/tenants/${TENANT}/edit-user-roles`,
          { userId: CUSTOMER, roles: ["role-a"] },
          OWNER_H,
        );

        expect(res.status).to.equal(200);
        expect(rolesLines()).to.deep.equal([expected]);
      });

      it("names the removal of one role", async function () {
        const res = await post(
          `/api/tenants/${TENANT}/remove-user-role`,
          { userId: CUSTOMER, roleId: "role-a" },
          OWNER_H,
        );

        expect(res.status).to.equal(200);
        expect(rolesLines()).to.deep.equal([expected]);
      });

      it("names a new member, the end of a membership and a new status", async function () {
        memberships = [];
        await post(
          `/api/tenants/${TENANT}/add-user`,
          { userId: CUSTOMER, roles: ["role-a"] },
          OWNER_H,
        );
        sinon.stub(MembershipService, "endMembership").resolves();
        await post(
          `/api/tenants/${TENANT}/remove-user`,
          { userId: CUSTOMER },
          OWNER_H,
        );
        await post(
          `/api/tenants/${TENANT}/update-user-status`,
          { userId: CUSTOMER, status: "active" },
          OWNER_H,
        );

        expect(rolesLines()).to.deep.equal([expected, expected, expected]);
      });

      it("names an owner added and removed", async function () {
        memberships = [
          { tenantId: TENANT, userId: CUSTOMER, owner: true, roles: [] },
          { tenantId: TENANT, userId: OWNER_H, owner: true, roles: [] },
        ];
        MembershipManager.getMembershipByTenantAndUserID.callsFake(
          async (tenantId, userId) =>
            memberships.find((m) => m.userId === userId) ?? null,
        );

        await post(
          `/api/tenants/${TENANT}/remove-owner`,
          { userId: CUSTOMER },
          OWNER_H,
        );
        await post(
          `/api/tenants/${TENANT}/add-owner`,
          { userId: CUSTOMER },
          OWNER_H,
        );

        expect(rolesLines()).to.deep.equal([expected, expected]);
      });

      it("names a membership taken up by an invitation, without an actor and without its token", async function () {
        let membership = null;
        const invitation = {
          tenantId: TENANT,
          token: "tok-link-0815",
          type: "multi",
          status: "active",
          intendedUserId: null,
          roles: ["role-a"],
          challenges: [],
          usedCount: 0,
          maxUses: null,
          expiresAt: null,
        };
        const copy = (value) => JSON.parse(JSON.stringify(value));
        MembershipManager.getMembershipByTenantAndUserID.callsFake(
          async (tenantId, userId) =>
            userId === CUSTOMER && membership ? copy(membership) : null,
        );
        MembershipManager.addMembership.callsFake(async (tenantId, added) => {
          membership = { tenantId, roles: [], owner: false, ...copy(added) };
        });
        MembershipManager.updateMembership.callsFake(
          async (tenantId, userId, patch) => {
            Object.assign(membership, copy(patch));
          },
        );
        sinon
          .stub(InvitationManager, "getInvitationByToken")
          .callsFake(async () => copy(invitation));
        sinon
          .stub(InvitationManager, "consumeUse")
          .callsFake(async () => copy(invitation));
        sinon.stub(InvitationManager, "updateInvitation").resolves();
        sinon.stub(mailService, "notify").resolves([]);

        const res = await h
          .api()
          .post(`/api/${TENANT}/invitations/tok-link-0815/accept`)
          .set(h.as(CUSTOMER))
          .send({});

        expect(res.status).to.equal(200);
        expect(rolesLines()).to.deep.equal([
          { ...expected, actor_hash: undefined },
        ]);
        expect(JSON.stringify(log.lines)).to.not.include("tok-link-0815");
      });
    });
  });
});
