const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");
const {test} = require("node:test");
const {deleteApp, initializeApp} = require("firebase-admin/app");
const {FieldPath, FieldValue, getFirestore} =
  require("firebase-admin/firestore");
const {
  migrateLegacyPropertyContacts,
} = require("../../scripts/migrate-legacy-property-contacts.cjs");

const projectId = process.env.GCLOUD_PROJECT ?? "demo-estatia-ci";

test("legacy property contacts are dry-run first and moved into private child documents", async () => {
  const adminApp = initializeApp(
    {projectId},
    `property-contact-migration-${randomUUID()}`
  );
  const database = getFirestore(adminApp);
  const propertyCollection = database.collection(`propertyContactMigrationTests_${randomUUID()}`);
  const legacyIosId = `legacy-ios-${randomUUID()}`;
  const legacyAndroidId = `legacy-android-${randomUUID()}`;
  const cleanId = `clean-${randomUUID()}`;

  const iosRef = propertyCollection.doc(legacyIosId);
  const androidRef = propertyCollection.doc(legacyAndroidId);
  const cleanRef = propertyCollection.doc(cleanId);
  const androidContactRef = androidRef.collection("contact").doc("info");

  try {
    await Promise.all([
      iosRef.set({
        title: "Legacy iOS listing",
        ownerId: "synthetic-owner",
        contactPhone: "+254700000001",
        contactEmail: "ios-owner@example.test",
      }),
      androidRef.set({
        title: "Legacy Android listing",
        ownerId: "synthetic-owner",
        contact: {
          phone: "+254700000002",
          email: "android-owner@example.test",
        },
      }),
      androidContactRef.set({
        phone: "+254711111111",
        verifiedAt: "preserve-existing-private-data",
      }),
      cleanRef.set({
        title: "Already clean listing",
        ownerId: "synthetic-owner",
        active: true,
      }),
    ]);

    const dryRun = await migrateLegacyPropertyContacts({
      database,
      FieldValue,
      FieldPath,
      propertiesCollection: propertyCollection,
      dryRun: true,
      batchSize: 1,
      limit: 10,
    });

    assert.deepEqual(dryRun, {
      scanned: 3,
      needingSanitation: 2,
      movedFields: 3,
      committed: 0,
      dryRun: true,
    });
    assert.equal(
      (await iosRef.get()).get("contactPhone"),
      "+254700000001",
      "Dry-run must not change parent documents."
    );

    const applied = await migrateLegacyPropertyContacts({
      database,
      FieldValue,
      FieldPath,
      propertiesCollection: propertyCollection,
      dryRun: false,
      batchSize: 1,
      limit: 10,
    });

    assert.deepEqual(applied, {
      scanned: 3,
      needingSanitation: 2,
      movedFields: 3,
      committed: 2,
      dryRun: false,
    });

    const [iosParent, androidParent, iosContact, androidContact] =
      await Promise.all([
        iosRef.get(),
        androidRef.get(),
        iosRef.collection("contact").doc("info").get(),
        androidContactRef.get(),
      ]);

    assert.equal("contactPhone" in iosParent.data(), false);
    assert.equal("contactEmail" in iosParent.data(), false);
    assert.equal("contact" in iosParent.data(), false);
    assert.equal(iosContact.get("phone"), "+254700000001");
    assert.equal(iosContact.get("email"), "ios-owner@example.test");

    assert.equal("contact" in androidParent.data(), false);
    assert.equal(androidContact.get("phone"), "+254711111111");
    assert.equal(androidContact.get("email"), "android-owner@example.test");
    assert.equal(
      androidContact.get("verifiedAt"),
      "preserve-existing-private-data"
    );

    const secondApply = await migrateLegacyPropertyContacts({
      database,
      FieldValue,
      FieldPath,
      propertiesCollection: propertyCollection,
      dryRun: false,
      batchSize: 2,
      limit: 10,
    });
    assert.deepEqual(secondApply, {
      scanned: 3,
      needingSanitation: 0,
      movedFields: 0,
      committed: 0,
      dryRun: false,
    });
  } finally {
    await Promise.all([
      iosRef.collection("contact").doc("info").delete(),
      androidContactRef.delete(),
      iosRef.delete(),
      androidRef.delete(),
      cleanRef.delete(),
    ]);
    await deleteApp(adminApp);
  }
});
