/**
 * The JSON embed engine lists for the websites unless the query names the
 * catalog: the storefront's catalog asks with
 * `channel=catalog`, an embedding site does not.
 */

const { expect } = require("chai");

const JSONController = require("../src/platform/json-engine/controllers/json-controller");

const request = (query = {}) => ({
  reach: "public",
  principal: null,
  query,
});

describe("JSON engine: the listing channel", function () {
  it("asks in the websites' channel without a query", function () {
    expect(JSONController._scopeOf(request())).to.deep.equal({
      reach: "public",
      userId: null,
      channel: "websites",
    });
  });

  it("asks in the catalog's channel on channel=catalog", function () {
    expect(
      JSONController._scopeOf(request({ channel: "catalog" })).channel,
    ).to.equal("catalog");
  });

  it("reads any other channel as the websites", function () {
    expect(
      JSONController._scopeOf(request({ channel: "feeds" })).channel,
    ).to.equal("websites");
  });

  it("lists a related bookable by the switch of the request's channel", function () {
    const catalogOnly = { isPublic: false, isListedInCatalog: true };

    const scopeOf = (query) => JSONController._scopeOf(request(query));

    expect(JSONController._isListedRelated(catalogOnly, scopeOf())).to.equal(
      false,
    );
    expect(
      JSONController._isListedRelated(
        catalogOnly,
        scopeOf({ channel: "catalog" }),
      ),
    ).to.equal(true);
  });
});
