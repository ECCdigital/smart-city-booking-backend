/**
 * The sort priority of a bookable (glossary "Sortierpriorität",
 * ECCdigital/tickets#1519): a whole number from 0 to 100, higher stands
 * further ahead, 50 by default. Saving is lenient: the value is rounded to a
 * whole number first, then held to 0..100, without an error; a missing or
 * non-numeric value is 50.
 */

const { expect } = require("chai");
const sinon = require("sinon");

const { Bookable } = require("../src/commons/entities/bookable/bookable");
const {
  BookableManager,
} = require("../src/commons/data-managers/bookable-manager");
const BookableModel = require("../src/commons/data-managers/models/bookableModel");
const {
  listed,
  reached,
} = require("../src/commons/services/supervision/public-projection");
const TenantManager = require("../src/commons/data-managers/tenant-manager");
const Tenant = require("../src/commons/entities/tenant/tenant");

/** A bookable as the API creates it, with the given body fields. */
const created = (fields) =>
  Bookable.create({
    id: "b1",
    tenantId: "t1",
    type: "room",
    title: "Saal",
    ...fields,
  });

describe("Bookable: sort priority", function () {
  describe("creating a bookable", function () {
    const CASES = [
      ["-5", -5, 0],
      ["100.6", 100.6, 100],
      ["42.4", 42.4, 42],
      ['"abc"', "abc", 50],
    ];

    for (const [label, given, stored] of CASES) {
      it(`stores ${stored} for ${label}`, function () {
        expect(created({ sortPriority: given }).sortPriority).to.equal(stored);
      });
    }

    it("stores 50 without a value", function () {
      expect(created({}).sortPriority).to.equal(50);
    });
  });

  describe("changing a bookable", function () {
    afterEach(function () {
      sinon.restore();
    });

    it("stores the new value of the body", function () {
      const stored = { ...created({ sortPriority: 70 }) };

      // The API changes a bookable with the whole body, as the controller does.
      const changed = new Bookable({ ...stored, sortPriority: 30 });
      changed.validate();

      expect(stored.sortPriority).to.equal(70);
      expect(changed.sortPriority).to.equal(30);
    });

    it("rounds and holds a changed value like a new one", function () {
      const stored = { ...created({ sortPriority: 70 }) };

      expect(
        new Bookable({ ...stored, sortPriority: 250 }).sortPriority,
      ).to.equal(100);
    });

    it("stores 100 without an error when 150 is set on an existing bookable", async function () {
      sinon
        .stub(BookableModel, "findOne")
        .returns({ lean: async () => ({ customFieldDefinitions: [] }) });
      const updateOne = sinon.stub(BookableModel, "updateOne").resolves({});
      const bookable = created({ sortPriority: 70 });

      bookable.sortPriority = 150;
      await BookableManager.storeBookable(bookable);

      expect(updateOne.firstCall.args[1].sortPriority).to.equal(100);
    });
  });

  describe("loading a bookable", function () {
    it("reads 50 for a bookable stored before the field", function () {
      const { sortPriority, ...beforeMigration } = created({}); // eslint-disable-line no-unused-vars

      expect(beforeMigration).not.to.have.property("sortPriority");
      expect(new Bookable(beforeMigration).sortPriority).to.equal(50);
    });
  });

  describe("the public output", function () {
    afterEach(function () {
      sinon.restore();
    });

    it("exportPublic carries the sort priority", function () {
      expect(created({ sortPriority: 80 }).exportPublic()).to.include({
        sortPriority: 80,
      });
    });

    it("exportPublic carries 50 for a bookable stored before the field", function () {
      const { sortPriority, ...beforeMigration } = created({}); // eslint-disable-line no-unused-vars

      expect(new Bookable(beforeMigration).exportPublic()).to.include({
        sortPriority: 50,
      });
    });

    it("the public projection (ADR 0003) keeps the field, in lists and by direct link", async function () {
      sinon
        .stub(TenantManager, "getTenant")
        .resolves(
          new Tenant({ id: "t1", name: "Stadt", supervisionLevel: "free" }),
        );
      const offer = created({ sortPriority: 80, isPublic: true });

      const [inList] = await listed("t1", [offer]);
      const [byLink] = await reached("t1", [offer]);

      expect(inList.sortPriority).to.equal(80);
      expect(byLink.sortPriority).to.equal(80);
      expect(inList.exportPublic()).to.include({ sortPriority: 80 });
    });
  });
});
