const { expect } = require("chai");
const sinon = require("sinon");

const {
  TenantController,
} = require("../src/platform/api/controllers/tenant-controller");
const TenantManager = require("../src/commons/data-managers/tenant-manager");
const MediaReferenceGuard = require("../src/commons/services/media/media-reference-guard");

function receipt(body) {
  return `<!DOCTYPE html><html><head></head><body>${body}</body></html>`;
}

// A receipt template must carry the booking table (ECCdigital/tickets#1488);
// one the tenant already stores is not checked for it again.
describe("TenantController.updateTenant with a receipt template", () => {
  let sandbox, res;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    res = {
      status: sandbox.stub().returnsThis(),
      send: sandbox.stub(),
      sendStatus: sandbox.stub(),
      locals: {},
    };
  });

  afterEach(() => {
    sandbox.restore();
  });

  function request(receiptTemplate) {
    return {
      user: { id: "admin@stadt.de" },
      params: {},
      body: { id: "tenant-1", receiptTemplate },
    };
  }

  function stubStoredTenant(receiptTemplate) {
    sandbox
      .stub(TenantManager, "getTenant")
      .callsFake(async () => ({ id: "tenant-1", receiptTemplate }));
    sandbox.stub(MediaReferenceGuard, "assertTenantStorable").resolves();
    return sandbox.stub(TenantManager, "storeTenant").callsFake(async (t) => ({
      ...t,
      exportWithMedia: () => ({ id: t.id }),
    }));
  }

  it("refuses a changed template with bookingItemsTable but without booking.paymentMethod", async () => {
    const storeStub = stubStoredTenant(receipt("{{{bookingEntries}}}"));

    await TenantController.updateTenant(
      request(
        receipt(
          "{{{bookingItemsTable}}} {{booking.id}} {{booking.period}} {{booking.paymentDate}}",
        ),
      ),
      res,
    );

    expect(res.status.calledWith(400)).to.be.true;
    expect(res.send.firstCall.args[0]).to.include("{{booking.paymentMethod}}");
    expect(storeStub.called).to.be.false;
  });

  it("keeps saving a tenant whose stored template has no booking table", async () => {
    const legacy = receipt("{{receiptNumber}}");
    const storeStub = stubStoredTenant(legacy);

    await TenantController.updateTenant(request(legacy), res);

    expect(res.status.calledWith(400)).to.be.false;
    expect(storeStub.calledOnce).to.be.true;
  });
});
