const assert = require("node:assert/strict");
const {describe, it} = require("node:test");
const {
  getPropertyMediaReferences,
  getPropertyPublicationSnapshot,
  getPropertyPublicationStatus,
  parsePropertyModerationRequest,
  parsePropertySubmissionRequest,
  parseStorageObjectName,
  PropertyPublicationValidationError,
  validatePropertyDraft,
} = require("../../lib/properties/publicationPolicy");

const IMAGE_URL =
  "https://firebasestorage.googleapis.com/v0/b/demo-estatia-ci.firebasestorage.app/o/" +
  encodeURIComponent("properties/property-1/images/image-1.jpg") +
  "?alt=media&token=synthetic";

function validDraft(overrides = {}) {
  return {
    ownerId: "owner-1",
    active: false,
    title: "Two-bedroom apartment",
    description: "A well maintained apartment near public transport.",
    price: 45000,
    county: "Nairobi",
    propertyType: "Apartment",
    address: "Kilimani, Nairobi",
    available: true,
    imageUrl: [IMAGE_URL],
    directVideoUrls: [],
    hlsUrl: [],
    ...overrides,
  };
}

describe("property publication request contracts", () => {
  it("accepts only a property ID for owner submission", () => {
    assert.deepEqual(
      parsePropertySubmissionRequest({propertyId: "property-1"}),
      {propertyId: "property-1"}
    );
  });

  it("rejects caller-selected identity, state, media and unknown submission fields", () => {
    for (const extra of [
      {uid: "another-user"},
      {ownerId: "another-user"},
      {active: true},
      {publicationStatus: "published"},
      {imageUrl: [IMAGE_URL]},
      {unknown: true},
    ]) {
      assert.throws(
        () => parsePropertySubmissionRequest({
          propertyId: "property-1",
          ...extra,
        }),
        PropertyPublicationValidationError
      );
    }
  });

  it("rejects malformed property IDs and non-object payloads", () => {
    for (const propertyId of ["", " property-1", "property-1 ", "a/b", "x".repeat(129)]) {
      assert.throws(
        () => parsePropertySubmissionRequest({propertyId}),
        PropertyPublicationValidationError
      );
    }
    for (const value of [null, [], "property-1", 1]) {
      assert.throws(
        () => parsePropertySubmissionRequest(value),
        PropertyPublicationValidationError
      );
    }
  });

  it("accepts moderator approve and unpublish decisions", () => {
    assert.deepEqual(
      parsePropertyModerationRequest({
        propertyId: "property-1",
        action: "approve",
      }),
      {propertyId: "property-1", action: "approve"}
    );
    assert.deepEqual(
      parsePropertyModerationRequest({
        propertyId: "property-1",
        action: "unpublish",
      }),
      {propertyId: "property-1", action: "unpublish"}
    );
  });

  it("requires a bounded reason for rejection", () => {
    assert.deepEqual(
      parsePropertyModerationRequest({
        propertyId: "property-1",
        action: "reject",
        reason: "Please add clear photographs.",
      }),
      {
        propertyId: "property-1",
        action: "reject",
        reason: "Please add clear photographs.",
      }
    );

    for (const reason of [undefined, "", "   ", "x".repeat(501)]) {
      assert.throws(
        () => parsePropertyModerationRequest({
          propertyId: "property-1",
          action: "reject",
          reason,
        }),
        PropertyPublicationValidationError
      );
    }
    assert.throws(
      () => parsePropertyModerationRequest({
        propertyId: "property-1",
        action: "approve",
        reason: "not supported",
      }),
      PropertyPublicationValidationError
    );
  });

  it("rejects unsupported moderation actions and client-supplied moderator identity", () => {
    assert.throws(
      () => parsePropertyModerationRequest({
        propertyId: "property-1",
        action: "publish",
      }),
      PropertyPublicationValidationError
    );
    assert.throws(
      () => parsePropertyModerationRequest({
        propertyId: "property-1",
        action: "approve",
        moderatorUid: "attacker",
      }),
      PropertyPublicationValidationError
    );
  });
});

describe("property draft validation", () => {
  it("accepts a complete inactive draft with uploaded image references", () => {
    const result = validatePropertyDraft(validDraft());
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.media, [{kind: "image", url: IMAGE_URL}]);
  });

  it("accepts the legacy iOS videoUrl field alongside canonical media fields", () => {
    const videoUrl =
      "https://firebasestorage.googleapis.com/v0/b/demo-estatia-ci.firebasestorage.app/o/" +
      encodeURIComponent("properties/property-1/videos/video-1.mp4") +
      "?alt=media&token=synthetic";
    const result = validatePropertyDraft(validDraft({
      videoUrl: [videoUrl],
    }));
    assert.deepEqual(result.errors, []);
    assert.equal(result.media.length, 2);
    assert.deepEqual(result.media[1], {kind: "video", url: videoUrl});
  });

  it("accepts coordinates as the location when county and street address are absent", () => {
    const result = validatePropertyDraft(validDraft({
      county: null,
      address: null,
      latitude: -1.2921,
      longitude: 36.8219,
    }));
    assert.deepEqual(result.errors, []);
  });

  it("rejects incomplete or invalid listing fields", () => {
    const result = validatePropertyDraft(validDraft({
      title: " ",
      description: "",
      county: null,
      propertyType: "",
      address: "",
      price: Number.NaN,
      available: "yes",
      bedrooms: -1,
      bathrooms: 1.5,
      areaSize: -10,
      depositAmount: Infinity,
      imageUrl: [],
    }));
    assert.ok(result.errors.some((error) => error.startsWith("title ")));
    assert.ok(result.errors.some((error) => error.startsWith("description ")));
    assert.ok(result.errors.some((error) => error.startsWith("A county, address")));
    assert.ok(result.errors.some((error) => error.startsWith("propertyType ")));
    assert.ok(result.errors.some((error) => error.startsWith("price ")));
    assert.ok(result.errors.some((error) => error.startsWith("available ")));
    assert.ok(result.errors.some((error) => error.startsWith("bedrooms ")));
    assert.ok(result.errors.some((error) => error.startsWith("bathrooms ")));
    assert.ok(result.errors.some((error) => error.startsWith("areaSize ")));
    assert.ok(result.errors.some((error) => error.startsWith("depositAmount ")));
    assert.ok(result.errors.some((error) => error.startsWith("imageUrl ")));
  });

  it("rejects malformed media arrays and duplicate URLs are counted once", () => {
    const invalid = getPropertyMediaReferences({
      imageUrl: "not-an-array",
      directVideoUrls: ["", 12],
      videoUrl: [],
    });
    assert.ok(invalid.errors.length >= 2);

    const repeated = getPropertyMediaReferences({
      imageUrl: [IMAGE_URL, IMAGE_URL],
      directVideoUrls: [],
    });
    assert.deepEqual(repeated.errors, []);
    assert.deepEqual(repeated.media, [{kind: "image", url: IMAGE_URL}]);
  });
});

describe("Firebase Storage object path validation", () => {
  it("extracts an encoded Firebase download URL under the expected property prefix", () => {
    assert.equal(
      parseStorageObjectName(
        IMAGE_URL,
        "demo-estatia-ci.firebasestorage.app",
        "properties/property-1/images/"
      ),
      "properties/property-1/images/image-1.jpg"
    );
  });

  it("accepts a gs URL only for the expected bucket and prefix", () => {
    assert.equal(
      parseStorageObjectName(
        "gs://demo-estatia-ci.firebasestorage.app/properties/property-1/videos/video-1.mp4",
        "demo-estatia-ci.firebasestorage.app",
        "properties/property-1/videos/"
      ),
      "properties/property-1/videos/video-1.mp4"
    );
  });

  it("rejects another bucket, another property, external URLs and traversal paths", () => {
    const invalidUrls = [
      IMAGE_URL.replace("demo-estatia-ci.firebasestorage.app", "other-bucket"),
      IMAGE_URL.replace("property-1", "property-2"),
      "https://example.test/image.jpg",
      "https://firebasestorage.googleapis.com/v0/b/demo-estatia-ci.firebasestorage.app/o/" +
        encodeURIComponent("properties/property-1/images/../private/secret.jpg"),
    ];
    for (const rawUrl of invalidUrls) {
      assert.throws(
        () => parseStorageObjectName(
          rawUrl,
          "demo-estatia-ci.firebasestorage.app",
          "properties/property-1/images/"
        ),
        PropertyPublicationValidationError
      );
    }
  });
});

describe("legacy publication-state compatibility", () => {
  it("treats active legacy documents as published and inactive documents as drafts", () => {
    assert.equal(getPropertyPublicationStatus({active: true}), "published");
    assert.equal(getPropertyPublicationStatus({active: false}), "draft");
  });

  it("recognizes explicit lifecycle states and quarantines unknown values", () => {
    for (const status of [
      "draft",
      "pending_review",
      "published",
      "rejected",
      "archived",
    ]) {
      assert.equal(
        getPropertyPublicationStatus({publicationStatus: status}),
        status
      );
    }
    assert.equal(
      getPropertyPublicationStatus({publicationStatus: "administrator"}),
      "unknown"
    );
    assert.equal(getPropertyPublicationStatus({}), "unknown");
  });

  it("includes immutable owner identity in the review snapshot", () => {
    const snapshot = getPropertyPublicationSnapshot(validDraft());
    assert.equal(snapshot.ownerId, "owner-1");
    assert.equal(snapshot.title, "Two-bedroom apartment");
    assert.equal(snapshot.imageUrl[0], IMAGE_URL);
  });
});
