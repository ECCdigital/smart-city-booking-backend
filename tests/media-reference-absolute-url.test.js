const assert = require("assert");
const {
  absoluteMediaReferenceUrl,
} = require("../src/commons/services/media/media-reference");

/**
 * An address that leaves the platform is absolute: a media path on the
 * backend's host, a scheme-relative external address on its own host.
 */
describe("the absolute address of a media reference", function () {
  let backendUrl;

  beforeEach(function () {
    backendUrl = process.env.BACKEND_URL;
    process.env.BACKEND_URL = "https://api.stadt.de/";
  });

  afterEach(function () {
    if (backendUrl === undefined) {
      delete process.env.BACKEND_URL;
    } else {
      process.env.BACKEND_URL = backendUrl;
    }
  });

  const external = (url) => ({ source: "external", url });

  it("keeps the host of a scheme-relative external address", function () {
    assert.strictEqual(
      absoluteMediaReferenceUrl(external("//stadt.de/widerruf.pdf"), "t-1"),
      "https://stadt.de/widerruf.pdf",
    );
  });

  it("takes the backend's scheme for it, https without one", function () {
    process.env.BACKEND_URL = "http://localhost:8080";
    assert.strictEqual(
      absoluteMediaReferenceUrl(external("//stadt.de/w.pdf"), "t-1"),
      "http://stadt.de/w.pdf",
    );
    delete process.env.BACKEND_URL;
    assert.strictEqual(
      absoluteMediaReferenceUrl(external("//stadt.de/w.pdf"), "t-1"),
      "https://stadt.de/w.pdf",
    );
  });

  it("puts a path on the backend's host and leaves an absolute address", function () {
    assert.strictEqual(
      absoluteMediaReferenceUrl(external("/media/w.pdf"), "t-1"),
      "https://api.stadt.de/media/w.pdf",
    );
    assert.strictEqual(
      absoluteMediaReferenceUrl(external("https://stadt.de/w.pdf"), "t-1"),
      "https://stadt.de/w.pdf",
    );
  });
});
