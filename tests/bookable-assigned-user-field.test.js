/**
 * The field `assignedUserId` of a bookable (glossary "Zugewiesener
 * User"): empty by default, set through the bookable's create and update
 * by whoever may save the bookable, kept by an edit that does not name it,
 * and carried along when the user's id changes. What the assigned user may
 * do is held in `bookable-assigned-user.test.js`, that no public answer
 * names them in `foreign-data-disclosure.test.js`.
 */

const { expect } = require("chai");
const sinon = require("sinon");

const {
  installHarness,
  bookable,
  TENANT,
  OWNER,
  READ_OWN_HOLDER,
  CUSTOMER,
} = require("./helpers/booking-lifecycle-harness");
const { installRouteWorld } = require("./helpers/route-world");
const {
  BookableManager,
} = require("../src/commons/data-managers/bookable-manager");
const BookableModel = require("../src/commons/data-managers/models/bookableModel");
const { Bookable } = require("../src/commons/entities/bookable/bookable");

const ASSIGNEE = "hallenwart@example.test";
const OTHER_ASSIGNEE = "platzwart@example.test";
/** The member who created the hall: its `ownerUserId`, with `updateOwn`. */
const CREATOR = READ_OWN_HOLDER;

const FORBIDDEN = 403;

const bookables = () => ({
  hall: bookable({
    id: "hall",
    title: "Halle",
    ownerUserId: CREATOR,
    assignedUserId: ASSIGNEE,
  }),
});

describe("the assigned user of a bookable is set with the bookable", function () {
  this.timeout(30000);

  let h;
  let written;
  let options;

  before(async function () {
    h = await installHarness({ bookables: bookables() });
    installRouteWorld({
      tenantId: TENANT,
      tenant: h.tenant,
      ownerUserId: OWNER,
      bookables: h.bookables,
    });
    BookableManager.storeBookable.restore();
    sinon.stub(BookableManager, "storeBookable").callsFake(async (...args) => {
      const [entity] = args;
      written.push({ ...entity });
      options.push(args[2]);
      h.bookables[entity.id] = bookable({ ...entity });
      return entity;
    });
  });

  after(async function () {
    sinon.restore();
    await h.close();
  });

  beforeEach(function () {
    written = [];
    options = [];
    Object.assign(h.bookables, bookables());
  });

  const call = (method, path, userId, body) =>
    h
      .api()
      [method](path)
      .timeout({ response: 5000 })
      .set(h.as(userId))
      .send(body);

  const stored = (changes) => ({
    ...JSON.parse(JSON.stringify(h.bookables.hall)),
    ...changes,
  });

  it("is empty on a new bookable that names none, and the one the body names otherwise", async function () {
    const plain = await call("post", `/api/${TENANT}/bookables`, OWNER, {
      title: "Neu",
      type: "room",
    });
    expect(plain.status).to.equal(201);
    expect(plain.body.assignedUserId).to.equal("");

    const assigned = await call("post", `/api/${TENANT}/bookables`, OWNER, {
      title: "Neu",
      type: "room",
      assignedUserId: ` ${ASSIGNEE} `,
    });
    expect(assigned.status).to.equal(201);
    expect(assigned.body.assignedUserId).to.equal(ASSIGNEE);
    expect(written.map((b) => b.assignedUserId)).to.deep.equal(["", ASSIGNEE]);
  });

  it("is stored in the form of the account ids, whatever case the body names", async function () {
    const named = ASSIGNEE.toUpperCase();
    const created = await call("post", `/api/${TENANT}/bookables`, OWNER, {
      title: "Neu",
      type: "room",
      assignedUserId: named,
    });
    expect(created.body.assignedUserId).to.equal(ASSIGNEE);
    const updated = await call(
      "put",
      `/api/${TENANT}/bookables`,
      OWNER,
      stored({ assignedUserId: named }),
    );
    expect(updated.body.assignedUserId).to.equal(ASSIGNEE);
  });

  it("is changed by whoever may update the bookable: the administration and the member with updateOwn on their own", async function () {
    for (const userId of [OWNER, CREATOR]) {
      const res = await call(
        "put",
        `/api/${TENANT}/bookables`,
        userId,
        stored({ assignedUserId: OTHER_ASSIGNEE }),
      );
      expect(res.status, userId).to.equal(201);
      expect(res.body.assignedUserId, userId).to.equal(OTHER_ASSIGNEE);
      h.bookables.hall = bookables().hall;
    }
  });

  it("is kept by an edit that leaves the field out, and taken away by null or an empty value", async function () {
    const body = stored({ title: "Geändert" });
    delete body.assignedUserId;
    const kept = await call("put", `/api/${TENANT}/bookables`, OWNER, body);
    expect(kept.status).to.equal(201);
    expect(kept.body.assignedUserId).to.equal(ASSIGNEE);
    expect(options).to.deep.equal([{ keepAssignedUser: true }]);

    for (const none of [null, "", "  ", 7]) {
      h.bookables.hall = bookables().hall;
      const res = await call(
        "put",
        `/api/${TENANT}/bookables`,
        OWNER,
        stored({ assignedUserId: none }),
      );
      expect(res.status, String(none)).to.equal(201);
      expect(res.body.assignedUserId, String(none)).to.equal("");
      expect(options.at(-1)).to.deep.equal({ keepAssignedUser: false });
    }
  });

  it("is not changed by the assigned user themselves, nor by a customer", async function () {
    for (const userId of [ASSIGNEE, CUSTOMER]) {
      const res = await call(
        "put",
        `/api/${TENANT}/bookables`,
        userId,
        stored({ assignedUserId: userId }),
      );
      expect(res.status, userId).to.equal(FORBIDDEN);
    }
    expect(written).to.deep.equal([]);
  });
});

describe("the assigned user of a bookable follows a changed user id", function () {
  afterEach(function () {
    sinon.restore();
  });

  it("moves the assignments, in the session of the change", async function () {
    const update = sinon.stub(BookableModel, "updateMany").resolves();
    const session = {};
    await BookableManager.reassignAssignedUserId(
      ASSIGNEE,
      OTHER_ASSIGNEE,
      session,
    );
    expect(update.firstCall.args).to.deep.equal([
      { assignedUserId: ASSIGNEE },
      { $set: { assignedUserId: OTHER_ASSIGNEE } },
      { session },
    ]);
  });

  it("finds the assignments of an account whose own id is in another case", async function () {
    const distinct = sinon.stub(BookableModel, "distinct").resolves(["hall"]);
    const update = sinon.stub(BookableModel, "updateMany").resolves();
    const older = "Hallenwart@Example.test";

    await BookableManager.getBookableIdsNaming(TENANT, "assignedUserId", older);
    expect(distinct.firstCall.args[1]).to.deep.equal({
      tenantId: TENANT,
      assignedUserId: ASSIGNEE,
    });
    await BookableManager.reassignAssignedUserId(older, OTHER_ASSIGNEE);
    expect(update.firstCall.args[0]).to.deep.equal({
      assignedUserId: ASSIGNEE,
    });
  });

  it("an empty field names nobody: no user, no bookable", async function () {
    const distinct = sinon.stub(BookableModel, "distinct").resolves(["x"]);
    for (const nobody of ["", null, undefined]) {
      expect(
        await BookableManager.getBookableIdsNaming(
          TENANT,
          "assignedUserId",
          nobody,
        ),
      ).to.deep.equal([]);
    }
    expect(distinct.called).to.equal(false);
  });
});

describe("an edit that names no assigned user writes none", function () {
  afterEach(function () {
    sinon.restore();
  });

  /** What the edit writes and what it answers, `after` being stored then. */
  const writeOf = async (existing, after, ...options) => {
    sinon
      .stub(BookableModel, "findOne")
      .returns({ lean: async () => existing });
    const updateOne = sinon.stub(BookableModel, "updateOne").resolves({});
    const readBack = sinon
      .stub(BookableModel, "findOneAndUpdate")
      .returns({ lean: async () => after });
    const edited = new Bookable({
      id: "hall",
      tenantId: TENANT,
      title: "Halle",
      type: "room",
      assignedUserId: ASSIGNEE,
    });
    const answered = await BookableManager.storeBookable(edited, ...options);
    // The controller answers the bookable it handed in.
    expect(answered).to.equal(edited);
    expect(updateOne.callCount + readBack.callCount).to.equal(1);
    const [, update] = (updateOne.firstCall ?? readBack.firstCall).args;
    if (readBack.called) {
      expect(readBack.firstCall.args[2]).to.include({ new: true });
    }
    return { update, answered };
  };

  it("so one changed or taken away since the edit was read stands, and is the one answered", async function () {
    for (const now of [OTHER_ASSIGNEE, ""]) {
      const { update, answered } = await writeOf(
        {},
        { assignedUserId: now },
        true,
        { keepAssignedUser: true },
      );
      expect(update).to.not.have.property("assignedUserId");
      expect(update.title).to.equal("Halle");
      expect(answered.assignedUserId).to.equal(now);
      sinon.restore();
    }
  });

  it("and a bookable from before the field names nobody", async function () {
    const { answered } = await writeOf({}, {}, true, {
      keepAssignedUser: true,
    });
    expect(answered.assignedUserId).to.equal("");
  });

  it("while an edit that names one, and a new bookable, carry it", async function () {
    const stored = { assignedUserId: ASSIGNEE };
    const named = await writeOf({}, stored);
    expect(named.update.assignedUserId).to.equal(ASSIGNEE);
    sinon.restore();
    const inserted = await writeOf(null, stored, true, {
      keepAssignedUser: true,
    });
    expect(inserted.update.assignedUserId).to.equal(ASSIGNEE);
    expect(inserted.answered.assignedUserId).to.equal(ASSIGNEE);
  });
});
