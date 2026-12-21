const assert = require("assert");
const sinon = require("sinon");
const migration = require("../migrations/scripts/18-12-2026-remove-empty-group-bookings");

describe("18-12-2026-remove-empty-group-bookings migration", () => {
  afterEach(() => {
    sinon.restore();
  });

  it("deletes the series without a member and no other", async () => {
    const GroupBooking = { deleteMany: sinon.stub().resolves() };
    const mongoose = {
      model: sinon.stub().withArgs("GroupBooking").returns(GroupBooking),
    };

    await migration.up(mongoose);

    assert.ok(GroupBooking.deleteMany.calledOnce);
    assert.deepStrictEqual(GroupBooking.deleteMany.firstCall.args, [
      { bookingIds: { $size: 0 } },
    ]);
  });

  it("leaves the series alone on down", async () => {
    const GroupBooking = { deleteMany: sinon.stub().resolves() };
    const mongoose = { model: sinon.stub().returns(GroupBooking) };

    await migration.down(mongoose);

    assert.ok(GroupBooking.deleteMany.notCalled);
  });
});
