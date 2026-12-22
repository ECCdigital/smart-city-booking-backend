/**
 * The OpenAPI description of the bookables and the checkout
 * (`src/docs/routes/bookables.yaml`, `checkout.yaml`) against the routers:
 * every operation it describes is a route that exists, every reference
 * resolves, and every example it gives fits the schema it stands beside.
 * The document is the one `swagger-config.js` assembles at start-up.
 */

const { expect } = require("chai");

const swaggerSpec = require("../src/docs/swagger-config");
const { createApp } = require("./helpers/booking-lifecycle-harness");
const { routesOf } = require("./helpers/route-inventory");

const METHODS = ["get", "post", "put", "patch", "delete"];

/** The paths this test holds: what the two files describe. */
const DESCRIBED = /^\/api\/(v2\/)?(\{tenant\}\/)?(bookables|checkout)(\/|$)/;

/** The operations the description has to carry, as `METHOD /express/path`. */
const EXPECTED = [
  "GET /api/:tenant/bookables/public",
  "GET /api/:tenant/bookables/public/:id",
  "GET /api/bookables/public/:id/tenants",
  "GET /api/:tenant/bookables/:id/bookings",
  "GET /api/:tenant/bookables/:id/openingHours",
  "GET /api/:tenant/bookables/:id/availability",
  "GET /api/:tenant/bookables/:id/availability/v1",
  "GET /api/:tenant/bookables/:id/availability/v2",
  "GET /api/:tenant/bookables/:id/block-periods",
  "GET /api/:tenant/bookables/:id/occupancy",
  "POST /api/:tenant/bookables/occupancy",
  "GET /api/:tenant/bookables/:id/prices",
  "GET /api/:tenant/bookables",
  "GET /api/:tenant/bookables/_template",
  "GET /api/:tenant/bookables/:id",
  "POST /api/:tenant/bookables",
  "PUT /api/:tenant/bookables",
  "DELETE /api/:tenant/bookables/:id",
  "POST /api/:tenant/bookables/:id/review/submissions",
  "POST /api/:tenant/bookables/:id/review/decisions",
  "GET /api/:tenant/bookables/_meta/tags",
  "GET /api/:tenant/bookables/_meta/flags",
  "GET /api/:tenant/bookables/count/check",
  "POST /api/:tenant/checkout",
  "POST /api/:tenant/checkout/group",
  "POST /api/:tenant/checkout/validateItem",
  "GET /api/:tenant/checkout/permissions/:id",
  "POST /api/v2/:tenant/checkout",
  "POST /api/v2/:tenant/checkout/group",
  "POST /api/v2/:tenant/checkout/validate-group",
  "POST /api/v2/:tenant/checkout/validate/:id",
  "GET /api/v2/:tenant/checkout/permissions/:id",
];

/**
 * The routes of the routers as `METHOD /path`. A router mounted on its own
 * root (`/api/v2/:tenant/checkout` + `/`) reads without the closing slash.
 */
const routed = () =>
  routesOf(createApp()).map(
    (route) => `${route.method} ${route.path.replace(/(.)\/$/, "$1")}`,
  );

/** `/api/{tenant}/bookables/{id}` as express writes it. */
const expressPath = (path) => path.replace(/\{([^}]+)\}/g, ":$1");

/** The operations of the document under the described paths. */
function describedOperations() {
  const operations = [];
  for (const [path, item] of Object.entries(swaggerSpec.paths)) {
    if (!DESCRIBED.test(path)) continue;
    for (const method of METHODS) {
      if (item[method]) {
        operations.push({ path, method, operation: item[method] });
      }
    }
  }
  return operations;
}

/** The target of a local `$ref`, or undefined. */
function resolve(ref) {
  return ref
    .replace(/^#\//, "")
    .split("/")
    .reduce((node, key) => node?.[key], swaggerSpec);
}

/** Every `$ref` below a node, with where it stands. */
function refsBelow(node, where, found = []) {
  if (Array.isArray(node)) {
    node.forEach((child, index) =>
      refsBelow(child, `${where}[${index}]`, found),
    );
  } else if (node && typeof node === "object") {
    for (const [key, child] of Object.entries(node)) {
      if (key === "$ref" && typeof child === "string") {
        found.push({ ref: child, where });
      } else {
        refsBelow(child, `${where}.${key}`, found);
      }
    }
  }
  return found;
}

const TYPE_OF = {
  string: (value) => typeof value === "string",
  number: (value) => typeof value === "number",
  integer: (value) => Number.isInteger(value),
  boolean: (value) => typeof value === "boolean",
  array: (value) => Array.isArray(value),
  object: (value) =>
    value !== null && typeof value === "object" && !Array.isArray(value),
};

/**
 * The faults of a value against a schema, for the keywords the two files
 * use: `$ref`, `allOf`, `oneOf`, `anyOf`, `nullable`, `type`, `enum`,
 * `required`, `properties`, `additionalProperties`, `items`, `minItems`,
 * `maxItems`, `minimum`, `maximum`. Enough to hold an example to its
 * schema without a validator among the dependencies.
 *
 * @param {*} value
 * @param {Object} schema
 * @param {string} [at]
 * @returns {string[]} One line per fault; empty when the value fits.
 */
function faultsOf(value, schema, at = "$") {
  if (!schema) return [];
  if (schema.$ref) {
    const target = resolve(schema.$ref);
    return target
      ? faultsOf(value, target, at)
      : [`${at}: unresolved ${schema.$ref}`];
  }
  // `nullable` admits null to the type beside it and to nothing else: an
  // `enum` has to list it, and the parts below have to take it as well.
  if (value === null && schema.type && !schema.nullable) {
    return [`${at}: null is not allowed`];
  }

  const faults = [];
  for (const part of schema.allOf || []) {
    faults.push(...faultsOf(value, part, at));
  }
  for (const keyword of ["oneOf", "anyOf"]) {
    if (!schema[keyword]) continue;
    const fitting = schema[keyword].filter(
      (option) => faultsOf(value, option, at).length === 0,
    );
    if (keyword === "oneOf" ? fitting.length !== 1 : fitting.length === 0) {
      faults.push(
        `${at}: fits ${fitting.length} of ${schema[keyword].length} in ${keyword}`,
      );
    }
  }
  if (value !== null && schema.type && !TYPE_OF[schema.type](value)) {
    return [...faults, `${at}: not of type ${schema.type}`];
  }
  if (schema.enum && !schema.enum.includes(value)) {
    faults.push(`${at}: ${JSON.stringify(value)} is not in the enum`);
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) {
      faults.push(`${at}: below the minimum ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      faults.push(`${at}: above the maximum ${schema.maximum}`);
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      faults.push(`${at}: fewer than ${schema.minItems} items`);
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      faults.push(`${at}: more than ${schema.maxItems} items`);
    }
    value.forEach((item, index) => {
      faults.push(...faultsOf(item, schema.items, `${at}[${index}]`));
    });
  } else if (value !== null && typeof value === "object") {
    for (const key of schema.required || []) {
      if (value[key] === undefined) faults.push(`${at}: ${key} is missing`);
    }
    const properties = schema.properties || {};
    for (const [key, child] of Object.entries(value)) {
      if (properties[key]) {
        faults.push(...faultsOf(child, properties[key], `${at}.${key}`));
      } else if (schema.additionalProperties === false) {
        faults.push(`${at}: ${key} is not a property`);
      } else if (typeof schema.additionalProperties === "object") {
        faults.push(
          ...faultsOf(child, schema.additionalProperties, `${at}.${key}`),
        );
      }
    }
  }
  return faults;
}

/** The examples of a media type object, each with a name. */
function examplesOf(media) {
  const examples = [];
  if (media.example !== undefined) {
    examples.push({ name: "example", value: media.example });
  }
  for (const [name, example] of Object.entries(media.examples || {})) {
    examples.push({ name: `examples.${name}`, value: example.value });
  }
  return examples;
}

/** The media type objects of an operation: its request and its responses. */
function mediaOf({ path, method, operation }) {
  const media = [];
  const name = `${method.toUpperCase()} ${path}`;
  for (const [type, body] of Object.entries(
    operation.requestBody?.content || {},
  )) {
    media.push({ where: `${name} request ${type}`, body });
  }
  for (const [status, response] of Object.entries(operation.responses || {})) {
    for (const [type, body] of Object.entries(response.content || {})) {
      media.push({ where: `${name} ${status} ${type}`, body });
    }
  }
  return media;
}

describe("OpenAPI: bookables and checkout", function () {
  it("assembles as OpenAPI 3.0.3 with the paths of both files", function () {
    expect(swaggerSpec.openapi).to.equal("3.0.3");
    expect(swaggerSpec.paths).to.have.property("/api/{tenant}/bookables");
    expect(swaggerSpec.paths).to.have.property("/api/v2/{tenant}/checkout");
  });

  it("describes only routes that exist", function () {
    const routes = new Set(routed());
    const unknown = describedOperations()
      .map(({ path, method }) => `${method.toUpperCase()} ${expressPath(path)}`)
      .filter((operation) => !routes.has(operation));

    expect(unknown, "described, but no route").to.deep.equal([]);
  });

  it("describes every route of the bookables and the checkout", function () {
    const described = describedOperations().map(
      ({ path, method }) => `${method.toUpperCase()} ${expressPath(path)}`,
    );

    expect(described).to.have.members(EXPECTED);

    // And the routers hold no route under these paths the list misses.
    const underThesePaths = routed().filter((route) =>
      /^\S+ \/api\/(v2\/)?(:tenant\/)?(bookables|checkout)(\/|$)/.test(route),
    );
    expect(underThesePaths).to.have.members(EXPECTED);
  });

  it("names the path parameters of every operation", function () {
    const faults = [];
    for (const { path, method, operation } of describedOperations()) {
      const named = (operation.parameters || [])
        .map((parameter) =>
          parameter.$ref ? resolve(parameter.$ref) : parameter,
        )
        .filter((parameter) => parameter?.in === "path")
        .map((parameter) => parameter.name);
      const inPath = [...path.matchAll(/\{([^}]+)\}/g)].map(([, key]) => key);
      if ([...named].sort().join() !== [...inPath].sort().join()) {
        faults.push(`${method.toUpperCase()} ${path}: ${named} vs ${inPath}`);
      }
    }

    expect(faults).to.deep.equal([]);
  });

  it("resolves every reference of the document", function () {
    const dangling = refsBelow(swaggerSpec, "#").filter(
      ({ ref }) => resolve(ref) === undefined,
    );

    expect(dangling).to.deep.equal([]);
  });

  it("gives examples that fit their schema", function () {
    const faults = [];
    let checked = 0;
    for (const described of describedOperations()) {
      for (const { where, body } of mediaOf(described)) {
        for (const { name, value } of examplesOf(body)) {
          checked++;
          faults.push(
            ...faultsOf(value, body.schema).map(
              (fault) => `${where} ${name} ${fault}`,
            ),
          );
        }
      }
    }
    for (const [name, schema] of Object.entries(
      swaggerSpec.components.schemas,
    )) {
      if (/^(Bookable|PublicBookable|Checkout)/.test(name) && schema.example) {
        checked++;
        faults.push(
          ...faultsOf(schema.example, schema).map(
            (fault) => `${name} example ${fault}`,
          ),
        );
      }
    }

    expect(faults).to.deep.equal([]);
    expect(checked).to.be.greaterThan(20);
  });

  it("holds an example that does not fit", function () {
    const schema = swaggerSpec.components.schemas.CheckoutFailure;
    const refusal = (reason) => ({
      success: false,
      checkoutId: "01c2f6f1a0-5b0e-4d55-9d11-6a2d3c4e5f60",
      error: { reason, checkType: null, params: {} },
    });

    expect(faultsOf({ success: true, error: {} }, schema)).to.not.be.empty;
    expect(faultsOf(refusal("checkout.no_such_reason"), schema)).to.not.be
      .empty;
    expect(faultsOf(refusal("checkout.unknown"), schema)).to.deep.equal([]);
  });

  it("holds null to the parts of a schema without a type of its own", function () {
    const { schemas } = swaggerSpec.components;

    expect(faultsOf(null, schemas.CheckoutBookingAttempt)).to.not.be.empty;
    expect(faultsOf(null, { anyOf: [{ type: "string" }] })).to.not.be.empty;
    expect(faultsOf(null, { enum: ["a"] })).to.not.be.empty;
    expect(
      faultsOf(null, { allOf: [{ type: "string", nullable: true }] }),
    ).to.deep.equal([]);
    expect(faultsOf(null, {})).to.deep.equal([]);
  });

  it("holds null to the enum and the parts of a nullable schema", function () {
    const nullable = { type: "string", nullable: true };

    expect(faultsOf(null, { ...nullable, enum: ["a"] })).to.not.be.empty;
    expect(faultsOf(null, { ...nullable, enum: ["a", null] })).to.deep.equal(
      [],
    );
    expect(faultsOf(null, nullable)).to.deep.equal([]);

    const parts = { type: "object", nullable: true };
    expect(faultsOf(null, { ...parts, allOf: [{ type: "object" }] })).to.not.be
      .empty;
    expect(faultsOf(null, { ...parts, allOf: [parts] })).to.deep.equal([]);
  });

  it("describes both forms of a refusal of the older checkout, text and JSON", function () {
    const blacklisted = {
      error: "checkout.address_blacklisted",
      params: { mailAddress: "service@example.org" },
    };
    for (const path of [
      "/api/{tenant}/checkout",
      "/api/{tenant}/checkout/group",
    ]) {
      const { responses } = swaggerSpec.paths[path].post;
      for (const status of ["400", "409"]) {
        const { content } = responses[status];
        expect(content, `${path} ${status}`).to.have.all.keys(
          "application/json",
          "text/html",
        );
        expect(content["text/html"].schema).to.deep.equal({ type: "string" });
      }
      expect(
        faultsOf(
          blacklisted,
          responses["409"].content["application/json"].schema,
        ),
      ).to.deep.equal([]);
    }
  });

  it("takes the body of an update that keeps the owner with null", function () {
    const { schema } =
      swaggerSpec.paths["/api/{tenant}/bookables"].put.requestBody.content[
        "application/json"
      ];
    const body = { id: "room-1", title: "Raum", type: "room" };

    expect(faultsOf({ ...body, ownerUserId: null }, schema)).to.deep.equal([]);
    expect(faultsOf({ ...body, ownerUserId: 7 }, schema)).to.not.be.empty;
  });

  it("describes the refused customer uploads of the older checkout as JSON", function () {
    for (const path of [
      "/api/{tenant}/checkout",
      "/api/{tenant}/checkout/group",
    ]) {
      const { responses } = swaggerSpec.paths[path].post;
      for (const [status, body] of [
        [
          "400",
          {
            error: "checkout.customer_upload_required",
            params: {
              code: "customer_upload_required_missing",
              fieldIds: ["liability-insurance"],
            },
          },
        ],
        [
          "400",
          {
            error: "BadRequestError",
            code: "checkout_body_invalid",
            statusCode: 400,
            params: {},
          },
        ],
        [
          "503",
          {
            error: "checkout.customer_upload_refused",
            params: { code: "customer_upload_scanner_unavailable" },
          },
        ],
        [
          "429",
          {
            error: "TooManyRequestsError",
            code: "customer_upload_rate_limited",
            statusCode: 429,
            params: {},
          },
        ],
      ]) {
        const schema = responses[status]?.content["application/json"].schema;
        expect(schema, `${path} ${status}`).to.be.an("object");
        expect(faultsOf(body, schema), `${path} ${status}`).to.deep.equal([]);
      }
    }
  });

  it("describes both forms of a refused item check of the older checkout", function () {
    const { content } =
      swaggerSpec.paths["/api/{tenant}/checkout/validateItem"].post.responses[
        "400"
      ];

    expect(content).to.have.all.keys("application/json", "text/html");
    expect(
      faultsOf("Missing parameters", content["text/html"].schema),
    ).to.deep.equal([]);
  });

  it("takes the template of a bookable, whose type is empty", function () {
    const { Bookable } = require("../src/commons/entities/bookable/bookable");
    const template = JSON.parse(
      JSON.stringify(new Bookable({ tenantId: "default" })),
    );
    const { schema } =
      swaggerSpec.paths["/api/{tenant}/bookables/_template"].get.responses[
        "200"
      ].content["application/json"];
    const { BookableWrite, Bookable: stored } = swaggerSpec.components.schemas;

    expect(faultsOf(template, schema)).to.deep.equal([]);
    // A stored bookable and a write keep the four types.
    for (const typed of [BookableWrite, stored]) {
      expect(faultsOf({ title: "Raum", type: "" }, typed)).to.not.be.empty;
      expect(faultsOf({ title: "Raum", type: "room" }, typed)).to.deep.equal(
        [],
      );
    }
  });

  it("takes a booking whose optional texts the client sent as null", function () {
    const { CheckoutBooking } = swaggerSpec.components.schemas;
    const texts = { couponCode: null, paymentProvider: null, name: null };

    expect(faultsOf(texts, CheckoutBooking)).to.deep.equal([]);
    expect(faultsOf({ mail: null }, CheckoutBooking)).to.not.be.empty;
  });

  it("describes the switch for started hours in every form of a bookable", function () {
    const { BookableWrite, Bookable, PublicBookable } =
      swaggerSpec.components.schemas;
    for (const schema of [BookableWrite, Bookable, PublicBookable]) {
      const body = { title: "Raum", type: "room" };
      expect(
        faultsOf({ ...body, priceCountStartedHours: true }, schema),
      ).to.deep.equal([]);
      expect(faultsOf({ ...body, priceCountStartedHours: "yes" }, schema)).to
        .not.be.empty;
    }
  });

  it("lists every reason code of the checkout", function () {
    const {
      CHECKOUT_REASONS,
    } = require("../src/commons/services/checkout/checkout-reasons");

    expect(
      swaggerSpec.components.schemas.CheckoutFailure.properties.error.properties
        .reason.enum,
    ).to.have.members(Object.values(CHECKOUT_REASONS));
  });
});
