const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { describe, it } = require("node:test");

const contractPath = path.resolve(
  __dirname,
  "../../../docs/api/openapi-v1.json"
);
const contract = JSON.parse(fs.readFileSync(contractPath, "utf8"));
const methods = new Set(["get", "post", "put", "patch", "delete"]);

function operationAt(pathName, method) {
  const operation = contract.paths[pathName]?.[method];
  assert.ok(operation, `Missing ${method.toUpperCase()} ${pathName}`);
  return operation;
}

function requestSchema(operation) {
  const ref = operation.requestBody?.content?.["application/json"]?.schema?.$ref;
  assert.ok(ref, `Missing JSON request schema for ${operation.operationId}`);
  const name = ref.split("/").at(-1);
  return contract.components.schemas[name];
}

describe("Estatia OpenAPI v1 contract", () => {
  it("is a versioned OpenAPI 3.1 document with environment-neutral origin", () => {
    assert.equal(contract.openapi, "3.1.0");
    assert.equal(contract.info.version, "1.0.0");
    assert.equal(contract.servers.length, 1);
    assert.equal(contract.servers[0].url, "/v1");
  });

  it("defines GIP Firebase Authentication ID tokens as the initial bearer credential", () => {
    const scheme = contract.components.securitySchemes.EstatiaBearerToken;
    assert.equal(scheme.type, "http");
    assert.equal(scheme.scheme, "bearer");
    assert.equal(scheme.bearerFormat, "JWT");
    assert.match(scheme.description, /Google Identity Platform/);
    assert.match(scheme.description, /Firebase Authentication ID token/);
    assert.match(scheme.description, /Google OAuth access token/);
    assert.match(scheme.description, /future identity-provider changes/);
  });

  it("requires authentication on all non-health operations", () => {
    for (const [pathName, pathItem] of Object.entries(contract.paths)) {
      for (const [method, operation] of Object.entries(pathItem)) {
        if (!methods.has(method)) continue;
        if (pathName.startsWith("/health/")) {
          assert.deepEqual(operation.security, []);
          continue;
        }
        assert.ok(
          (operation.security ?? contract.security).some(
            (entry) => Object.hasOwn(entry, "EstatiaBearerToken")
          ),
          `${method.toUpperCase()} ${pathName} must require an Estatia bearer token`
        );
      }
    }
  });

  it("has unique operation IDs", () => {
    const ids = [];
    for (const pathItem of Object.values(contract.paths)) {
      for (const [method, operation] of Object.entries(pathItem)) {
        if (methods.has(method)) ids.push(operation.operationId);
      }
    }
    assert.equal(new Set(ids).size, ids.length);
    assert.ok(ids.length >= 12);
  });

  it("covers the agreed first API surface", () => {
    const required = [
      "/health/live",
      "/health/ready",
      "/users/me",
      "/users/{userId}",
      "/feed",
      "/properties",
      "/properties/{propertyId}",
      "/properties/{propertyId}/like",
      "/media/upload-authorizations",
      "/media/{mediaId}/complete",
      "/payments/mpesa-intents",
      "/payments/{paymentId}",
      "/devices/{installationId}/push-registration"
    ];
    for (const pathName of required) {
      assert.ok(contract.paths[pathName], `Missing path ${pathName}`);
    }
  });

  it("keeps server-controlled account fields out of profile updates", () => {
    const schema = contract.components.schemas.UpdateUserProfileRequest;
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(
      Object.keys(schema.properties).sort(),
      ["bio", "displayName", "profileCategory", "profilePictureUrl"].sort()
    );
    for (const field of [
      "id",
      "uid",
      "email",
      "phoneNumber",
      "role",
      "userType",
      "verificationLevel",
      "verified",
      "propertyCount",
      "followerCount",
      "followingCount"
    ]) {
      assert.equal(Object.hasOwn(schema.properties, field), false);
    }
  });

  it("keeps general public property responses free of private contact fields", () => {
    const schema = contract.components.schemas.Property;
    assert.equal(schema.additionalProperties, false);
    assert.equal(Object.hasOwn(schema.properties, "contactPhone"), false);
    assert.equal(Object.hasOwn(schema.properties, "contactEmail"), false);
    assert.equal(Object.hasOwn(schema.properties, "contact"), false);
  });

  it("models property likes as an idempotent desired-state request", () => {
    const operation = operationAt(
      "/properties/{propertyId}/like",
      "put"
    );
    const schema = requestSchema(operation);
    assert.deepEqual(schema.required, ["liked"]);
    assert.deepEqual(Object.keys(schema.properties), ["liked"]);
    assert.equal(schema.additionalProperties, false);
  });

  it("does not allow clients to supply payment amount or user identity", () => {
    const operation = operationAt("/payments/mpesa-intents", "post");
    const schema = requestSchema(operation);
    assert.ok(schema.required.includes("propertyId"));
    assert.ok(schema.required.includes("purpose"));
    assert.ok(schema.required.includes("phoneNumber"));
    for (const field of ["amount", "currency", "userId", "uid", "payee"]) {
      assert.equal(Object.hasOwn(schema.properties, field), false);
    }
    assert.ok(operation.parameters.some(
      (parameter) => parameter.$ref === "#/components/parameters/IdempotencyKey"
    ));
  });

  it("keeps storage bucket and object-key selection server-owned", () => {
    const operation = operationAt("/media/upload-authorizations", "post");
    const schema = requestSchema(operation);
    for (const field of ["bucket", "objectKey", "storagePath", "userId"]) {
      assert.equal(Object.hasOwn(schema.properties, field), false);
    }
    assert.ok(operation.parameters.some(
      (parameter) => parameter.$ref === "#/components/parameters/IdempotencyKey"
    ));
  });

  it("uses opaque cursor pagination and stable problem responses", () => {
    const page = contract.components.schemas.PropertyPage;
    assert.equal(page.properties.nextCursor.type.includes("null"), true);
    const feed = operationAt("/feed", "get");
    assert.ok(feed.parameters.some((parameter) =>
      parameter.$ref === "#/components/parameters/Cursor"
    ));
    assert.ok(feed.responses["429"]);
    assert.equal(
      contract.components.responses.ProblemResponse.content[
        "application/problem+json"
      ].schema.$ref,
      "#/components/schemas/ApiProblem"
    );
  });
});
