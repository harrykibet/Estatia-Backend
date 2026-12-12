#!/usr/bin/env node
"use strict";

/**
 * Returns a trimmed non-empty contact value, or undefined.
 *
 * @param {unknown} value Candidate legacy or canonical contact value.
 * @return {string|undefined} Safe string value.
 */
function contactString(value) {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : undefined;
}

/**
 * Detects public property documents that still contain legacy contact fields.
 *
 * @param {Record<string, unknown>} property Public property document.
 * @return {boolean} Whether a legacy field must be removed.
 */
function hasLegacyPublicContact(property) {
  return [
    "contact",
    "contactPhone",
    "contactEmail",
  ].some((field) => Object.prototype.hasOwnProperty.call(property, field));
}

/**
 * Builds a private contact patch without replacing already-canonical values.
 *
 * The canonical child document wins. Missing canonical fields are recovered
 * from the legacy top-level fields first, then from the legacy contact object.
 *
 * @param {Record<string, unknown>} property Existing public property document.
 * @param {Record<string, unknown>} canonicalContact Existing contact/info document.
 * @return {{patch: Record<string, string>, movedFields: number}} Private patch and moved field count.
 */
function buildPrivateContactPatch(property, canonicalContact = {}) {
  const legacyNested = property.contact &&
    typeof property.contact === "object" &&
    !Array.isArray(property.contact) ?
    property.contact : {};

  const patch = {};
  let movedFields = 0;

  const canonicalPhone = contactString(canonicalContact.phone);
  const legacyPhone =
    contactString(property.contactPhone) ??
    contactString(legacyNested.phone);
  if (!canonicalPhone && legacyPhone) {
    patch.phone = legacyPhone;
    movedFields += 1;
  }

  const canonicalEmail = contactString(canonicalContact.email);
  const legacyEmail =
    contactString(property.contactEmail) ??
    contactString(legacyNested.email);
  if (!canonicalEmail && legacyEmail) {
    patch.email = legacyEmail;
    movedFields += 1;
  }

  return {patch, movedFields};
}

/**
 * Migrates contact attributes off public properties/{propertyId} documents.
 *
 * Pages are limited to at most 200 properties because each migrated record can
 * require two Firestore writes (one child set and one parent update), keeping
 * each batch below Firestore's 500-write limit.
 *
 * @param {object} options Migration dependencies and bounds.
 * @param {object} options.database Firestore Admin database.
 * @param {object} options.FieldValue Firestore FieldValue helper.
 * @param {object} options.FieldPath Firestore FieldPath helper.
 * @param {object} [options.propertiesCollection] Collection to scan; defaults to properties.
 * @param {boolean} [options.dryRun=true] Read-only mode unless explicitly disabled.
 * @param {number} [options.limit=0] Maximum properties to scan; zero means all.
 * @param {number} [options.batchSize=150] Page size, maximum 200.
 * @param {Function} [options.log] Aggregate progress callback; never receives PII.
 * @return {Promise<object>} Aggregate migration counters.
 */
async function migrateLegacyPropertyContacts({
  database,
  FieldValue,
  FieldPath,
  propertiesCollection = database.collection("properties"),
  dryRun = true,
  limit = 0,
  batchSize = 150,
  log = () => {},
}) {
  let cursor;
  let scanned = 0;
  let needingSanitation = 0;
  let movedFields = 0;
  let committed = 0;

  while (true) {
    const remaining = limit > 0 ? limit - scanned : batchSize;
    if (limit > 0 && remaining <= 0) {
      break;
    }

    const pageSize = Math.min(batchSize, remaining);
    let query = propertiesCollection
      .orderBy(FieldPath.documentId())
      .limit(pageSize);
    if (cursor) {
      query = query.startAfter(cursor);
    }

    const page = await query.get();
    if (page.empty) {
      break;
    }

    cursor = page.docs[page.docs.length - 1];
    scanned += page.docs.length;

    const contactSnapshots = await Promise.all(
      page.docs.map((document) =>
        document.ref.collection("contact").doc("info").get()
      )
    );

    const batch = database.batch();
    let pageSanitized = 0;
    let pageMovedFields = 0;

    page.docs.forEach((document, index) => {
      const publicProperty = document.data() || {};
      if (!hasLegacyPublicContact(publicProperty)) {
        return;
      }

      const canonicalContact = contactSnapshots[index].data() || {};
      const {patch, movedFields: moved} = buildPrivateContactPatch(
        publicProperty,
        canonicalContact
      );

      pageSanitized += 1;
      pageMovedFields += moved;

      if (!dryRun) {
        const contactRef = document.ref.collection("contact").doc("info");
        if (Object.keys(patch).length > 0) {
          batch.set(contactRef, patch, {merge: true});
        }

        batch.update(document.ref, {
          contact: FieldValue.delete(),
          contactPhone: FieldValue.delete(),
          contactEmail: FieldValue.delete(),
        });
      }
    });

    needingSanitation += pageSanitized;
    movedFields += pageMovedFields;

    if (!dryRun && pageSanitized > 0) {
      await batch.commit();
      committed += pageSanitized;
    }

    log({
      scanned,
      needingSanitation,
      movedFields,
      committed,
      dryRun,
    });

    if (page.docs.length < pageSize) {
      break;
    }
  }

  return {
    scanned,
    needingSanitation,
    movedFields,
    committed,
    dryRun,
  };
}

/**
 * Parses explicit migration arguments. The command is read-only by default.
 *
 * @param {string[]} argv CLI arguments.
 * @return {object} Validated options.
 */
function parseArgs(argv) {
  const options = {
    projectId: process.env.GCLOUD_PROJECT || "",
    apply: false,
    limit: 0,
    batchSize: 150,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--apply") {
      options.apply = true;
    } else if (arg === "--project") {
      options.projectId = argv[++index] || "";
    } else if (arg.startsWith("--project=")) {
      options.projectId = arg.slice("--project=".length);
    } else if (arg === "--limit") {
      options.limit = Number(argv[++index]);
    } else if (arg.startsWith("--limit=")) {
      options.limit = Number(arg.slice("--limit=".length));
    } else if (arg === "--batch-size") {
      options.batchSize = Number(argv[++index]);
    } else if (arg.startsWith("--batch-size=")) {
      options.batchSize = Number(arg.slice("--batch-size=".length));
    } else if (arg === "--help") {
      options.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (options.help) {
    return options;
  }
  if (!options.projectId.trim()) {
    throw new Error(
      "Specify --project <project-id> or set GCLOUD_PROJECT explicitly."
    );
  }
  if (!Number.isInteger(options.limit) || options.limit < 0) {
    throw new Error("--limit must be a non-negative integer.");
  }
  if (
    !Number.isInteger(options.batchSize) ||
    options.batchSize < 1 ||
    options.batchSize > 200
  ) {
    throw new Error("--batch-size must be an integer between 1 and 200.");
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(
      "Usage: npm --prefix functions run migrate:property-contacts -- " +
      "--project <project-id> [--apply] [--limit N] [--batch-size N]\n" +
      "Defaults to read-only dry-run. --apply is required to write.\n"
    );
    return;
  }

  const {applicationDefault, getApps, initializeApp} =
    require("firebase-admin/app");
  const {FieldPath, FieldValue, getFirestore} =
    require("firebase-admin/firestore");

  if (getApps().length === 0) {
    initializeApp({
      credential: applicationDefault(),
      projectId: options.projectId,
    });
  }

  const database = getFirestore();
  const dryRun = !options.apply;
  process.stdout.write(
    `Project: ${options.projectId}\nMode: ${dryRun ? "DRY RUN (read-only)" : "APPLY"}\n`
  );
  if (dryRun) {
    process.stdout.write("No documents will be written.\n");
  }

  const summary = await migrateLegacyPropertyContacts({
    database,
    FieldValue,
    FieldPath,
    dryRun,
    limit: options.limit,
    batchSize: options.batchSize,
    log: (state) => process.stdout.write(
      `Scanned ${state.scanned}; requiring sanitation ${state.needingSanitation}; ` +
      `private fields recovered ${state.movedFields}; committed ${state.committed}.\n`
    ),
  });

  process.stdout.write(
    `Complete. Scanned ${summary.scanned}; requiring sanitation ${summary.needingSanitation}; ` +
    `private fields recovered ${summary.movedFields}; committed ${summary.committed}.\n`
  );
  if (dryRun && summary.needingSanitation > 0) {
    process.stdout.write(
      "Review the project and counts, then rerun with --apply only after approval.\n"
    );
  }
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(
      `Property contact migration failed: ${error.message}\n`
    );
    process.exitCode = 1;
  });
}

module.exports = {
  buildPrivateContactPatch,
  hasLegacyPublicContact,
  migrateLegacyPropertyContacts,
  parseArgs,
};
