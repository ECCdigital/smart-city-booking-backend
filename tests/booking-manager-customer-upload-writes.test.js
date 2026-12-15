/**
 * The writes of a whole booking leave the hooks and the fields of customer uploads to
 * their atomic writes: a booking read before an upload, a check or a run
 * of the job, and stored after it, does not undo it. Only a new booking -
 * the checkout with its files - gets them, on insert. The shape of each
 * write is checked here; the suite runs without MongoDB.
 */

const assert = require("assert");
const sinon = require("sinon");
const BookingManager = require("../src/commons/data-managers/booking-manager");
const BookingModel = require("../src/commons/data-managers/models/bookingModel");

const UPLOAD_FIELDS = [
  "customerUploads",
  "customerUploadRequests",
  "customerUploadNotices",
  "customerUploadEndedAt",
];

const reference = {
  source: "media",
  mediaId: "m1",
  fieldId: "f",
  fieldLabel: "Ausweis",
  category: "sensitive",
  review: { status: "submitted" },
};

const booking = (extra = {}) => ({
  id: "B-1",
  tenantId: "t1",
  status: "confirmed",
  bookableItems: [{ bookableId: "room", amount: 1 }],
  mail: "erika@example.test",
  customerUploads: [reference],
  customerUploadRequests: [],
  customerUploadNotices: [],
  customerUploadEndedAt: null,
  ...extra,
});

// The moments of the notices, written apart by their routes and the
// payment link mail.
const NOTICE_FIELDS = [
  "invoiceNoticeDismissedAt",
  "paymentLinkSentAt",
  "paymentLinkNoticeDismissedAt",
];
const noticeMoments = {
  invoiceNoticeDismissedAt: 1,
  paymentLinkSentAt: 2,
  paymentLinkNoticeDismissedAt: 3,
};

const hook = { id: "h-1", type: "REJECT", timeCreated: 1, payload: {} };

const keysOf = (object) => Object.keys(object || {});

describe("whole writes of a booking and its customer uploads", function () {
  afterEach(function () {
    sinon.restore();
  });

  describe("storeBooking", function () {
    it("sets everything but the customer uploads, which a new booking gets on insert", async function () {
      const updateOne = sinon.stub(BookingModel, "updateOne").resolves();

      const stored = await BookingManager.storeBooking(booking());

      const [filter, update, options] = updateOne.firstCall.args;
      assert.deepStrictEqual(filter, { id: "B-1", tenantId: "t1" });
      assert.deepStrictEqual(options, { upsert: true });
      assert.strictEqual(update.$set.status, "confirmed");
      for (const field of UPLOAD_FIELDS) {
        assert.ok(!(field in update.$set), `$set carries ${field}`);
      }
      assert.deepStrictEqual(update.$setOnInsert.customerUploads, [reference]);
      assert.deepStrictEqual(update.$setOnInsert.customerUploadEndedAt, null);
      // The entity handed back is the booking as the caller holds it.
      assert.deepStrictEqual(stored.customerUploads, [reference]);
    });

    it("leaves them out entirely without an upsert", async function () {
      const updateOne = sinon.stub(BookingModel, "updateOne").resolves();

      await BookingManager.storeBooking(booking(noticeMoments), false);

      const [, update] = updateOne.firstCall.args;
      assert.deepStrictEqual(keysOf(update), ["$set"]);
      for (const field of [...UPLOAD_FIELDS, ...NOTICE_FIELDS]) {
        assert.ok(!(field in update.$set), `$set carries ${field}`);
      }
    });

    it("leaves the hooks of a booking alone, which a new booking gets on insert", async function () {
      const updateOne = sinon.stub(BookingModel, "updateOne").resolves();

      await BookingManager.storeBooking(booking({ hooks: [hook] }));

      const [, update] = updateOne.firstCall.args;
      assert.ok(!("hooks" in update.$set), "$set carries hooks");
      assert.strictEqual(update.$setOnInsert.hooks[0].id, hook.id);
    });

    it("unsets the fields asked for beside it", async function () {
      const updateOne = sinon.stub(BookingModel, "updateOne").resolves();

      await BookingManager.storeBooking(booking({ comment: "x" }), true, {
        unset: ["comment"],
      });

      const [, update] = updateOne.firstCall.args;
      assert.deepStrictEqual(update.$unset, { comment: "" });
      assert.ok(!("comment" in update.$set));
      assert.ok(!("customerUploads" in update.$set));
    });
  });

  describe("storeBookingIfStatus", function () {
    it("sets everything but the customer uploads, matching the expected state", async function () {
      const findOneAndUpdate = sinon
        .stub(BookingModel, "findOneAndUpdate")
        .returns({ lean: async () => ({ id: "B-1", status: "requested" }) });

      const previous = await BookingManager.storeBookingIfStatus(
        booking(noticeMoments),
        "requested",
      );

      const [filter, update, options] = findOneAndUpdate.firstCall.args;
      assert.deepStrictEqual(filter, {
        id: "B-1",
        tenantId: "t1",
        status: "requested",
      });
      assert.deepStrictEqual(keysOf(update), ["$set"]);
      for (const field of [...UPLOAD_FIELDS, ...NOTICE_FIELDS]) {
        assert.ok(!(field in update.$set), `$set carries ${field}`);
      }
      assert.deepStrictEqual(options, { upsert: false, new: false });
      assert.strictEqual(previous.status, "requested");
    });

    it("leaves the hooks alone unless the write means to change them", async function () {
      const findOneAndUpdate = sinon
        .stub(BookingModel, "findOneAndUpdate")
        .returns({ lean: async () => ({}) });

      await BookingManager.storeBookingIfStatus(
        booking({ hooks: [hook] }),
        "confirmed",
      );
      await BookingManager.storeBookingIfStatus(
        booking({ hooks: [hook] }),
        "confirmed",
        { writeHooks: true },
      );

      const [plain, withHooks] = findOneAndUpdate
        .getCalls()
        .map(({ args: [, update] }) => update.$set);
      assert.ok(!("hooks" in plain), "$set carries hooks");
      assert.strictEqual(withHooks.hooks[0].id, hook.id);
    });
  });

  describe("replaceBooking", function () {
    it("puts the snapshot back as a literal, the customer uploads and _id as stored now", async function () {
      const updateOne = sinon.stub(BookingModel.collection, "updateOne");
      updateOne.resolves();

      await BookingManager.replaceBooking({
        _id: "oid",
        __v: 0,
        ...booking({
          status: "requested",
          name: "$customerUploads",
          hooks: [hook],
          ...noticeMoments,
        }),
      });

      const [filter, pipeline] = updateOne.firstCall.args;
      assert.deepStrictEqual(filter, { id: "B-1", tenantId: "t1" });
      const [snapshot, kept] = pipeline[0].$replaceWith.$mergeObjects;
      assert.strictEqual(snapshot.$literal.status, "requested");
      assert.strictEqual(snapshot.$literal.name, "$customerUploads");
      assert.deepStrictEqual(snapshot.$literal.hooks, [hook]);
      for (const field of ["_id", "__v", ...UPLOAD_FIELDS, ...NOTICE_FIELDS]) {
        assert.ok(!(field in snapshot.$literal), `snapshot carries ${field}`);
      }
      assert.deepStrictEqual(kept, {
        _id: "$_id",
        customerUploads: "$customerUploads",
        customerUploadRequests: "$customerUploadRequests",
        customerUploadNotices: "$customerUploadNotices",
        customerUploadEndedAt: "$customerUploadEndedAt",
        invoiceNoticeDismissedAt: "$invoiceNoticeDismissedAt",
        paymentLinkSentAt: "$paymentLinkSentAt",
        paymentLinkNoticeDismissedAt: "$paymentLinkNoticeDismissedAt",
      });
    });

    it("leaves the hooks as stored now where the write it undoes left them alone", async function () {
      const updateOne = sinon.stub(BookingModel.collection, "updateOne");
      updateOne.resolves();
      const stored = () => ({ ...booking(), hooks: [hook] });
      sinon
        .stub(BookingModel, "findOneAndUpdate")
        .callsFake(() => ({ lean: async () => stored() }));
      const restoredAfter = async (options) => {
        await BookingManager.replaceBooking(
          await BookingManager.storeBookingIfStatus(
            booking(),
            "confirmed",
            options,
          ),
        );
        const [, pipeline] = updateOne.lastCall.args;
        const [snapshot, kept] = pipeline[0].$replaceWith.$mergeObjects;
        return { hooks: snapshot.$literal.hooks, kept: kept.hooks };
      };

      assert.deepStrictEqual(await restoredAfter({}), {
        hooks: undefined,
        kept: "$hooks",
      });
      for (const options of [{ writeHooks: true }, { hook: { pull: hook } }]) {
        assert.deepStrictEqual(await restoredAfter(options), {
          hooks: [hook],
          kept: undefined,
        });
      }
    });
  });
});
