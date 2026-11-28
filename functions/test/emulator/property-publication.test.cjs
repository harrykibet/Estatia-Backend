const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");
const {test} = require("node:test");
const {deleteApp, initializeApp} = require("firebase-admin/app");
const {getAuth} = require("firebase-admin/auth");
const {getFirestore} = require("firebase-admin/firestore");
const {getStorage} = require("firebase-admin/storage");

const projectId = process.env.GCLOUD_PROJECT ?? "demo-estatia-ci";
const authEmulatorHost =
  process.env.FIREBASE_AUTH_EMULATOR_HOST ?? "127.0.0.1:9099";
const storageEmulatorHost =
  process.env.FIREBASE_STORAGE_EMULATOR_HOST ?? "127.0.0.1:9199";
process.env.FIREBASE_AUTH_EMULATOR_HOST = authEmulatorHost;
process.env.FIREBASE_STORAGE_EMULATOR_HOST = storageEmulatorHost;

function configuredStorageBucket() {
  if (process.env.ESTATIA_STORAGE_BUCKET) {
    return process.env.ESTATIA_STORAGE_BUCKET;
  }
  if (process.env.FIREBASE_CONFIG) {
    try {
      const config = JSON.parse(process.env.FIREBASE_CONFIG);
      if (typeof config.storageBucket === "string") {
        return config.storageBucket;
      }
    } catch {
      // The emulator-only project fallback below is deterministic.
    }
  }
  return projectId + ".firebasestorage.app";
}

const storageBucket = configuredStorageBucket();
const authApiKey = "demo-api-key";
const callableBaseUrl =
  process.env.FUNCTIONS_EMULATOR_BASE_URL ??
  "http://127.0.0.1:5001/" + projectId + "/us-central1";

async function createSyntheticUser() {
  const email = "property-publication-" + randomUUID() + "@example.test";
  const password = "CiOnly-" + randomUUID() + "-Aa9!";
  const response = await fetch(
    "http://" + authEmulatorHost +
      "/identitytoolkit.googleapis.com/v1/accounts:signUp" +
      "?key=" + authApiKey,
    {
      method: "POST",
      signal: AbortSignal.timeout(30_000),
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({
        email,
        password,
        returnSecureToken: true,
      }),
    }
  );
  const body = await response.json();
  assert.equal(
    response.status,
    200,
    "Auth Emulator sign-up failed: " + JSON.stringify(body)
  );
  return {...body, email, password};
}

async function signInWithPassword(email, password) {
  const response = await fetch(
    "http://" + authEmulatorHost +
      "/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword" +
      "?key=" + authApiKey,
    {
      method: "POST",
      signal: AbortSignal.timeout(30_000),
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({
        email,
        password,
        returnSecureToken: true,
      }),
    }
  );
  const body = await response.json();
  assert.equal(
    response.status,
    200,
    "Auth Emulator sign-in failed: " + JSON.stringify(body)
  );
  return body;
}

async function callFunction(name, data, idToken) {
  const response = await fetch(callableBaseUrl + "/" + name, {
    method: "POST",
    signal: AbortSignal.timeout(30_000),
    headers: {
      "Content-Type": "application/json",
      ...(idToken ? {Authorization: "Bearer " + idToken} : {}),
    },
    body: JSON.stringify({data}),
  });
  return {response, body: await response.json()};
}

async function deleteSyntheticUser(idToken) {
  if (!idToken) {
    return;
  }
  await fetch(
    "http://" + authEmulatorHost +
      "/identitytoolkit.googleapis.com/v1/accounts:delete" +
      "?key=" + authApiKey,
    {
      method: "POST",
      signal: AbortSignal.timeout(30_000),
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({idToken}),
    }
  );
}

function storageDownloadUrl(objectName) {
  return "https://firebasestorage.googleapis.com/v0/b/" +
    encodeURIComponent(storageBucket) +
    "/o/" + encodeURIComponent(objectName) +
    "?alt=media&token=synthetic-emulator-token";
}

test(
  "property publication requires owner submission, verified media and trusted moderation",
  async () => {
    const unauthenticated = await callFunction(
      "submitPropertyForReview",
      {propertyId: "property-without-auth"}
    );
    assert.equal(unauthenticated.response.status, 401);
    assert.equal(unauthenticated.body.error?.status, "UNAUTHENTICATED");

    const owner = await createSyntheticUser();
    const intruder = await createSyntheticUser();
    const moderator = await createSyntheticUser();
    const adminApp = initializeApp(
      {projectId, storageBucket},
      "property-publication-" + randomUUID()
    );
    const database = getFirestore(adminApp);
    const bucket = getStorage(adminApp).bucket(storageBucket);
    const auth = getAuth(adminApp);

    const propertyId = "property-" + randomUUID();
    const propertyRef = database.collection("properties").doc(propertyId);
    const contactRef = propertyRef.collection("contact").doc("info");
    const objectPath =
      "properties/" + propertyId + "/images/" + randomUUID() + ".jpg";
    const imageUrl = storageDownloadUrl(objectPath);
    const objectRef = bucket.file(objectPath);

    const completeDraft = {
      ownerId: owner.localId,
      active: false,
      title: "Two-bedroom apartment",
      description: "A well maintained apartment near public transport.",
      price: 45000,
      county: "Nairobi",
      propertyType: "Apartment",
      address: "Kilimani, Nairobi",
      available: true,
      imageUrl: [],
      directVideoUrls: [],
      hlsUrl: [],
    };

    const submission = {propertyId};
    let moderatorToken;

    try {
      await Promise.all([
        propertyRef.set(completeDraft),
        contactRef.set({
          phone: "+254700000001",
          email: "owner@example.test",
        }),
      ]);

      const forgedSubmission = await callFunction(
        "submitPropertyForReview",
        {propertyId, uid: intruder.localId},
        owner.idToken
      );
      assert.equal(forgedSubmission.response.status, 400);
      assert.equal(forgedSubmission.body.error?.status, "INVALID_ARGUMENT");

      const crossOwnerSubmission = await callFunction(
        "submitPropertyForReview",
        submission,
        intruder.idToken
      );
      assert.equal(crossOwnerSubmission.response.status, 403);
      assert.equal(crossOwnerSubmission.body.error?.status, "PERMISSION_DENIED");

      const incomplete = await callFunction(
        "submitPropertyForReview",
        submission,
        owner.idToken
      );
      assert.equal(incomplete.response.status, 400);
      assert.equal(incomplete.body.error?.status, "FAILED_PRECONDITION");

      await propertyRef.update({
        imageUrl: [storageDownloadUrl(
          "properties/another-property/images/not-owned.jpg"
        )],
      });
      const crossPropertyMedia = await callFunction(
        "submitPropertyForReview",
        submission,
        owner.idToken
      );
      assert.equal(crossPropertyMedia.response.status, 400);
      assert.equal(crossPropertyMedia.body.error?.status, "FAILED_PRECONDITION");

      await propertyRef.update({imageUrl: [imageUrl]});
      const missingMedia = await callFunction(
        "submitPropertyForReview",
        submission,
        owner.idToken
      );
      assert.equal(missingMedia.response.status, 400);
      assert.equal(missingMedia.body.error?.status, "FAILED_PRECONDITION");

      await objectRef.save(Buffer.from("synthetic jpeg bytes"), {
        resumable: false,
        metadata: {contentType: "image/jpeg"},
      });

      const firstSubmission = await callFunction(
        "submitPropertyForReview",
        submission,
        owner.idToken
      );
      assert.equal(firstSubmission.response.status, 200);
      assert.equal(firstSubmission.body.result.submitted, true);
      assert.equal(
        firstSubmission.body.result.publicationStatus,
        "pending_review"
      );

      const pending = await propertyRef.get();
      assert.equal(pending.get("publicationStatus"), "pending_review");
      assert.equal(pending.get("active"), false);
      assert.equal(typeof pending.get("submissionFingerprint"), "string");

      const repeatedSubmission = await callFunction(
        "submitPropertyForReview",
        submission,
        owner.idToken
      );
      assert.equal(repeatedSubmission.response.status, 200);
      assert.equal(repeatedSubmission.body.result.submitted, false);

      const ownerCannotModerate = await callFunction(
        "moderatePropertyPublication",
        {propertyId, action: "approve"},
        owner.idToken
      );
      assert.equal(ownerCannotModerate.response.status, 403);
      assert.equal(ownerCannotModerate.body.error?.status, "PERMISSION_DENIED");

      const intruderCannotModerate = await callFunction(
        "moderatePropertyPublication",
        {propertyId, action: "approve"},
        intruder.idToken
      );
      assert.equal(intruderCannotModerate.response.status, 403);

      await auth.setCustomUserClaims(moderator.localId, {
        propertyModerator: true,
      });
      const signedInModerator = await signInWithPassword(
        moderator.email,
        moderator.password
      );
      moderatorToken = signedInModerator.idToken;

      const firstApproval = await callFunction(
        "moderatePropertyPublication",
        {propertyId, action: "approve"},
        moderatorToken
      );
      assert.equal(firstApproval.response.status, 200);
      assert.equal(firstApproval.body.result.changed, true);
      assert.equal(firstApproval.body.result.publicationStatus, "published");

      const published = await propertyRef.get();
      assert.equal(published.get("publicationStatus"), "published");
      assert.equal(published.get("active"), true);
      assert.equal(published.get("publishedBy"), moderator.localId);

      const repeatedApproval = await callFunction(
        "moderatePropertyPublication",
        {propertyId, action: "approve"},
        moderatorToken
      );
      assert.equal(repeatedApproval.response.status, 200);
      assert.equal(repeatedApproval.body.result.changed, false);

      const publishedOwnerResubmission = await callFunction(
        "submitPropertyForReview",
        submission,
        owner.idToken
      );
      assert.equal(publishedOwnerResubmission.response.status, 400);
      assert.equal(
        publishedOwnerResubmission.body.error?.status,
        "FAILED_PRECONDITION"
      );

      const unpublish = await callFunction(
        "moderatePropertyPublication",
        {propertyId, action: "unpublish"},
        moderatorToken
      );
      assert.equal(unpublish.response.status, 200);
      assert.equal(unpublish.body.result.publicationStatus, "archived");
      assert.equal((await propertyRef.get()).get("active"), false);

      const repeatedUnpublish = await callFunction(
        "moderatePropertyPublication",
        {propertyId, action: "unpublish"},
        moderatorToken
      );
      assert.equal(repeatedUnpublish.response.status, 200);
      assert.equal(repeatedUnpublish.body.result.changed, false);

      const archivedResubmission = await callFunction(
        "submitPropertyForReview",
        submission,
        owner.idToken
      );
      assert.equal(archivedResubmission.response.status, 200);
      assert.equal(archivedResubmission.body.result.submitted, true);

      const rejection = await callFunction(
        "moderatePropertyPublication",
        {
          propertyId,
          action: "reject",
          reason: "Please add a clearer property description.",
        },
        moderatorToken
      );
      assert.equal(rejection.response.status, 200);
      assert.equal(rejection.body.result.publicationStatus, "rejected");
      assert.equal((await propertyRef.get()).get("active"), false);

      const rejectedResubmission = await callFunction(
        "submitPropertyForReview",
        submission,
        owner.idToken
      );
      assert.equal(rejectedResubmission.response.status, 200);
      assert.equal(rejectedResubmission.body.result.submitted, true);

      // Simulate a legacy direct edit after review submission. Approval must
      // fail until the owner re-submits the changed data.
      await propertyRef.update({
        title: "Updated two-bedroom apartment",
      });
      const staleApproval = await callFunction(
        "moderatePropertyPublication",
        {propertyId, action: "approve"},
        moderatorToken
      );
      assert.equal(staleApproval.response.status, 400);
      assert.equal(staleApproval.body.error?.status, "FAILED_PRECONDITION");
      assert.equal((await propertyRef.get()).get("active"), false);

      const refreshedSubmission = await callFunction(
        "submitPropertyForReview",
        submission,
        owner.idToken
      );
      assert.equal(refreshedSubmission.response.status, 200);
      assert.equal(refreshedSubmission.body.result.submitted, true);

      const finalApproval = await callFunction(
        "moderatePropertyPublication",
        {propertyId, action: "approve"},
        moderatorToken
      );
      assert.equal(finalApproval.response.status, 200);
      assert.equal(finalApproval.body.result.publicationStatus, "published");
      assert.equal((await propertyRef.get()).get("active"), true);
      assert.equal(
        (await propertyRef.get()).get("title"),
        "Updated two-bedroom apartment"
      );
    } finally {
      try {
        await Promise.allSettled([
          objectRef.delete(),
          contactRef.delete(),
          propertyRef.delete(),
        ]);
        await Promise.allSettled([
          deleteSyntheticUser(owner.idToken),
          deleteSyntheticUser(intruder.idToken),
          deleteSyntheticUser(moderatorToken ?? moderator.idToken),
        ]);
      } finally {
        await deleteApp(adminApp);
      }
    }
  }
);
