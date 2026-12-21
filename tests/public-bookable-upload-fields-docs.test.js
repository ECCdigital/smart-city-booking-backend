/**
 * The API docs of the public bookables name their upload fields
 * (ECCdigital/tickets#1764): the detail answers the fields of the checkout
 * and those before the release, and while customer uploads are off no
 * public answer names an upload field.
 */

const { expect } = require("chai");

const spec = require("../src/docs/swagger-config");

describe("the API docs of the public bookables (ECCdigital/tickets#1764)", function () {
  const answerOf = (path) =>
    spec.paths[path]?.get?.responses?.["200"]?.content?.["application/json"]
      ?.schema;

  it("name the upload fields of the detail, and none while uploads are off", function () {
    const operation = spec.paths["/api/{tenant}/bookables/public/{id}"]?.get;
    expect(operation, "GET /api/{tenant}/bookables/public/{id}").to.exist;
    expect(operation.description).to.match(/customer uploads are off/);

    const { properties } = answerOf("/api/{tenant}/bookables/public/{id}");
    expect(properties.releaseUploadFields.items.properties).to.have.keys([
      "id",
      "label",
      "required",
    ]);
    expect(properties.checkoutUploadFields.items.properties).to.include.keys([
      "id",
      "label",
      "required",
      "maxFileSizeMb",
    ]);
    expect(properties).to.have.property("uploadFieldDefinitions");
  });

  it("name for the list that its bookables carry no upload field while uploads are off", function () {
    const operation = spec.paths["/api/{tenant}/bookables/public"]?.get;
    expect(operation, "GET /api/{tenant}/bookables/public").to.exist;
    expect(operation.description).to.match(/customer uploads are off/);
    expect(answerOf("/api/{tenant}/bookables/public").type).to.equal("array");
  });
});
