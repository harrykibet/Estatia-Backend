const assert = require("node:assert/strict");
const {describe, it} = require("node:test");
const {
  buildPrivateContactPatch,
  hasLegacyPublicContact,
  parseArgs,
} = require("../../scripts/migrate-legacy-property-contacts.cjs");

describe("legacy property contact migration policy", () => {
  it("moves legacy top-level and nested fields while preserving canonical contact values", () => {
    const result = buildPrivateContactPatch(
      {
        contactPhone: " +254700000001 ",
        contactEmail: " legacy@example.test ",
        contact: {
          phone: "+254700000002",
          email: "nested@example.test",
        },
      },
      {
        phone: "+254711111111",
        unrelatedPrivateField: "preserve",
      }
    );

    assert.deepEqual(result, {
      patch: {email: "legacy@example.test"},
      movedFields: 1,
    });
  });

  it("recovers nested Android contact fields when the private child is missing", () => {
    const result = buildPrivateContactPatch({
      contact: {
        phone: " +254700000001 ",
        email: " owner@example.test ",
      },
    });

    assert.deepEqual(result, {
      patch: {
        phone: "+254700000001",
        email: "owner@example.test",
      },
      movedFields: 2,
    });
  });

  it("does not overwrite canonical contact details with public legacy values", () => {
    const result = buildPrivateContactPatch(
      {
        contactPhone: "+254700000001",
        contactEmail: "old@example.test",
      },
      {
        phone: "+254711111111",
        email: "current@example.test",
      }
    );

    assert.deepEqual(result, {patch: {}, movedFields: 0});
  });

  it("sanitizes the existence of legacy fields even when their values are empty", () => {
    assert.equal(
      hasLegacyPublicContact({contactPhone: " ", contactEmail: null}),
      true
    );
    assert.equal(hasLegacyPublicContact({contact: {}}), true);
    assert.equal(
      hasLegacyPublicContact({title: "Safe public listing"}),
      false
    );
  });

  it("defaults to dry-run and validates project, limit and bounded batch size", () => {
    const previousProject = process.env.GCLOUD_PROJECT;
    delete process.env.GCLOUD_PROJECT;

    try {
      assert.throws(() => parseArgs([]), /Specify --project/);
    } finally {
      if (previousProject === undefined) {
        delete process.env.GCLOUD_PROJECT;
      } else {
        process.env.GCLOUD_PROJECT = previousProject;
      }
    }

    assert.deepEqual(
      parseArgs(["--project", "demo-estatia-ci", "--limit=10"]),
      {
        projectId: "demo-estatia-ci",
        apply: false,
        limit: 10,
        batchSize: 150,
        help: false,
      }
    );
    assert.equal(
      parseArgs(["--project=demo-estatia-ci", "--apply"]).apply,
      true
    );
    assert.throws(
      () => parseArgs(["--project", "demo-estatia-ci", "--batch-size", "201"]),
      /between 1 and 200/
    );
    assert.throws(
      () => parseArgs(["--project", "demo-estatia-ci", "--limit", "-1"]),
      /non-negative/
    );
  });
});
