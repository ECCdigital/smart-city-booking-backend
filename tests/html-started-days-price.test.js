/**
 * A day price with `fixedPrice` counts every started day in full
 * (ECCdigital/tickets#811): it is a price per day, not a flat rate, so the
 * HTML output of the web integration keeps its unit.
 */

const { expect } = require("chai");
const sinon = require("sinon");

const HtmlEngine = require("../src/platform/html-engine/html-engine");
const {
  BookableManager,
} = require("../src/commons/data-managers/bookable-manager");
const ExternalPriceService = require("../src/commons/services/external-price-service");
const InstanceManager = require("../src/commons/data-managers/instance-manager");
const TenantManager = require("../src/commons/data-managers/tenant-manager");
const { Bookable } = require("../src/commons/entities/bookable/bookable");

describe("day price counting started days in the HTML output", function () {
  beforeEach(function () {
    sinon.stub(BookableManager, "getRelatedBookables").resolves([]);
    sinon.stub(BookableManager, "getEventBookables").resolves([]);
    sinon.stub(ExternalPriceService, "resolve").resolves(null);
    sinon.stub(TenantManager, "getTenant").resolves({ id: "tenant1" });
    sinon
      .stub(InstanceManager, "getInstance")
      .resolves({ checkout: { useLegacyCheckout: true } });
  });

  afterEach(function () {
    sinon.restore();
  });

  it("shows the price per day, not as Pauschalpreis", async function () {
    const html = await HtmlEngine.bookable(
      new Bookable({
        id: "hall",
        tenantId: "tenant1",
        type: "room",
        title: "Halle",
        isBookable: true,
        priceType: "per-day",
        priceCategories: [
          {
            priceEur: 24,
            interval: { start: "", end: "" },
            fixedPrice: true,
            holidays: [],
            weekdays: [],
          },
        ],
        attachments: [],
      }),
    );

    expect(html).not.to.include("Pauschalpreis");
    expect(html).to.include(
      `24,00 €${HtmlEngine.translatePriceTyp("per-day")}`,
    );
  });
});
