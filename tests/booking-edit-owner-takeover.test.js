/**
 * No taking over a foreign booking by its mail: correcting the first mail
 * of a booking of the Buchungsweg Admin moves the booking to the corrected
 * address (`ownerAfterEdit`), but never to the user who edits it where
 * they may delete their own bookings only. Otherwise `updateAny` and
 * `deleteOwn` together would delete any booking of the Buchungsweg Admin:
 * enter one's own mail, then delete one's "own" booking. Who may delete
 * every booking, or none, takes it over as before.
 */

const { expect } = require("chai");
const sinon = require("sinon");

const {
  installHarness,
  adminForm,
  TENANT,
  ADMIN,
  CUSTOMER,
} = require("./helpers/booking-lifecycle-harness");
const MembershipManager = require("../src/commons/data-managers/membership-manager");
const { RoleManager } = require("../src/commons/data-managers/role-manager");
const { Role } = require("../src/commons/entities/role/role");

/** A member who edits every booking and deletes their own, no more. */
const EDITOR = "bearbeiter@example.test";
const ROLE_EDIT_DELETE_OWN = "role-edit-delete-own";

/** A member who edits every booking and deletes none. */
const EDITOR_NO_DELETE = "nur-bearbeiten@example.test";
const ROLE_EDIT_ONLY = "role-edit-only";

function role(id, name, deleteOwn) {
  return new Role({
    id,
    name,
    tenantId: TENANT,
    adminInterfaces: [],
    manageBookings: {
      create: false,
      readAny: true,
      readOwn: true,
      updateAny: true,
      updateOwn: true,
      deleteAny: false,
      deleteOwn,
    },
  });
}

const roleEditDeleteOwn = () =>
  role(ROLE_EDIT_DELETE_OWN, "Bearbeiten, eigene löschen", true);
const roleEditOnly = () => role(ROLE_EDIT_ONLY, "Nur bearbeiten", false);

function membership(userId, roleId) {
  return {
    userId,
    tenantId: TENANT,
    status: "active",
    source: "manually",
    owner: false,
    roles: [roleId],
    bookingNotificationRecipients: [],
    invitations: [],
  };
}

function allow(userId, roleId, makeRole) {
  MembershipManager.getMembershipByTenantAndUserID
    .withArgs(TENANT, userId)
    .callsFake(async () => membership(userId, roleId));
  MembershipManager.getMembershipsByUserID
    .withArgs(userId)
    .callsFake(async () => [membership(userId, roleId)]);
  RoleManager.getRole.withArgs(roleId).callsFake(async () => makeRole());
  RoleManager.getRolesByIds
    .withArgs([roleId])
    .callsFake(async () => [makeRole()]);
}

describe("an edit never hands a booking to its editor who deletes own bookings only", function () {
  let h;

  beforeEach(async function () {
    h = await installHarness();
    allow(EDITOR, ROLE_EDIT_DELETE_OWN, roleEditDeleteOwn);
    allow(EDITOR_NO_DELETE, ROLE_EDIT_ONLY, roleEditOnly);
  });

  afterEach(async function () {
    sinon.restore();
    await h.close();
  });

  const update = (userId, id, changes) =>
    h
      .api()
      .put(`/api/${TENANT}/bookings`)
      .set(h.as(userId))
      .send(adminForm(h.stored(id), changes));

  const remove = (userId, id) =>
    h.api().delete(`/api/${TENANT}/bookings/${id}`).set(h.as(userId));

  it("keeps the owner when an editor with updateAny and deleteOwn enters their own mail, and the delete finds no own booking", async function () {
    const booking = await h.manualBooking("room");
    expect(h.stored(booking.id).assignedUserId).to.equal(CUSTOMER);

    const put = await update(EDITOR, booking.id, { mail: EDITOR });

    expect(put.status).to.equal(201);
    expect(h.stored(booking.id).assignedUserId).to.equal(CUSTOMER);

    const del = await remove(EDITOR, booking.id);

    expect(del.status).to.equal(404);
    expect(h.stored(booking.id)).to.be.ok;
  });

  it("still moves the booking to a corrected address that is not the editor's", async function () {
    const booking = await h.manualBooking("room");

    const put = await update(EDITOR, booking.id, {
      mail: "max@example.test",
    });

    expect(put.status).to.equal(201);
    expect(h.stored(booking.id).assignedUserId).to.equal("max@example.test");
  });

  it("moves the booking to the editor who may delete every booking anyway", async function () {
    const booking = await h.manualBooking("room");

    const put = await update(ADMIN, booking.id, { mail: ADMIN });

    expect(put.status).to.equal(201);
    expect(h.stored(booking.id).assignedUserId).to.equal(ADMIN);
  });

  it("moves the booking to the editor who may delete no booking at all", async function () {
    const booking = await h.manualBooking("room");

    const put = await update(EDITOR_NO_DELETE, booking.id, {
      mail: EDITOR_NO_DELETE,
    });

    expect(put.status).to.equal(201);
    expect(h.stored(booking.id).assignedUserId).to.equal(EDITOR_NO_DELETE);
  });
});
