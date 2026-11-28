import {createHash} from "node:crypto";
import {getApps, initializeApp} from "firebase-admin/app";
import {FieldValue, getFirestore} from "firebase-admin/firestore";
import {getStorage} from "firebase-admin/storage";
import {HttpsError, onCall} from "firebase-functions/v2/https";
import {
  getPropertyMediaReferences,
  getPropertyPublicationSnapshot,
  getPropertyPublicationStatus,
  parsePropertyModerationRequest,
  parsePropertySubmissionRequest,
  PropertyPublicationValidationError,
  PropertyModerationAction,
  validatePropertyDraft,
} from "./publicationPolicy";

const enforceAppCheck = process.env.FUNCTIONS_EMULATOR !== "true";

if (getApps().length === 0) {
  initializeApp();
}

const PROPERTY_COLLECTION = "properties";
const MODERATOR_CLAIM = "propertyModerator";

function validationError(error: unknown): never {
  if (error instanceof PropertyPublicationValidationError) {
    throw new HttpsError("invalid-argument", error.message);
  }
  throw error;
}

function requireAuthenticatedUid(
  auth: {uid: string} | undefined
): string {
  if (!auth?.uid) {
    throw new HttpsError(
      "unauthenticated",
      "Authentication is required for property publication."
    );
  }
  return auth.uid;
}

function requirePropertyModerator(
  auth: {uid: string; token: Record<string, unknown>} | undefined
): string {
  const uid = requireAuthenticatedUid(auth);
  if (auth?.token?.[MODERATOR_CLAIM] !== true) {
    throw new HttpsError(
      "permission-denied",
      "A trusted property moderator is required."
    );
  }
  return uid;
}

function getSubmissionFingerprint(data: Record<string, unknown>): string {
  const snapshot = getPropertyPublicationSnapshot(data);
  return createHash("sha256")
    .update(JSON.stringify(snapshot))
    .digest("hex");
}

function hasPrivateContact(data: Record<string, unknown> | undefined): boolean {
  if (!data) {
    return false;
  }
  const hasPhone = typeof data.phone === "string" &&
    data.phone.trim().length > 0;
  const hasEmail = typeof data.email === "string" &&
    data.email.trim().length > 0;
  return hasPhone || hasEmail;
}

function isAllowedOwnerDraft(status: string): boolean {
  return status === "draft" ||
    status === "rejected" ||
    status === "archived" ||
    status === "pending_review";
}

function assertCompleteDraft(data: Record<string, unknown>): void {
  const validation = validatePropertyDraft(data);
  if (validation.errors.length > 0) {
    throw new HttpsError(
      "failed-precondition",
      "The draft is incomplete or contains invalid fields: " +
        validation.errors.join(" ")
    );
  }
}

/**
 * Confirms that every supplied media URL resolves to an object in this
 * Firebase project's default bucket and beneath the current property path.
 * Admin SDK access bypasses Storage Rules; this is a server-side existence and
 * ownership-path check, not a substitute for the separately reviewed rules.
 */
async function verifyPropertyMedia(
  propertyId: string,
  data: Record<string, unknown>
): Promise<void> {
  const validation = getPropertyMediaReferences(data);
  if (validation.errors.length > 0) {
    throw new HttpsError(
      "failed-precondition",
      "The draft media references are invalid."
    );
  }

  const bucket = getStorage().bucket();
  if (!bucket.name) {
    throw new HttpsError(
      "failed-precondition",
      "The Firebase Storage default bucket is not configured."
    );
  }

  for (const media of validation.media) {
    const folder = media.kind === "image" ? "images" : "videos";
    const objectName = parseStorageObjectName(
      media.url,
      bucket.name,
      "properties/" + propertyId + "/" + folder + "/"
    );

    let metadata: {contentType?: string; size?: string};
    try {
      [metadata] = await bucket.file(objectName).getMetadata();
    } catch {
      throw new HttpsError(
        "failed-precondition",
        "One or more uploaded media objects could not be verified."
      );
    }

    const contentType = (metadata.contentType ?? "").toLowerCase();
    const size = Number(metadata.size ?? 0);
    const validContentType = media.kind === "image" ?
      contentType.startsWith("image/") :
      (contentType.startsWith("video/") ||
        contentType === "application/vnd.apple.mpegurl" ||
        contentType === "application/x-mpegurl");

    if (!Number.isFinite(size) || size <= 0 || !validContentType) {
      throw new HttpsError(
        "failed-precondition",
        "An uploaded media object has an invalid size or content type."
      );
    }
  }
}

/**
 * Reads a Firebase Storage download URL or gs:// reference and constrains the
 * decoded object name to the expected property media directory.
 */
export function parseStorageObjectName(
  rawUrl: string,
  expectedBucket: string,
  expectedPrefix: string
): string {
  let bucketName: string;
  let objectName: string;

  try {
    if (rawUrl.startsWith("gs://")) {
      const withoutScheme = rawUrl.slice("gs://".length);
      const separator = withoutScheme.indexOf("/");
      if (separator <= 0 || separator === withoutScheme.length - 1) {
        throw new Error("Invalid gs URL.");
      }
      bucketName = withoutScheme.slice(0, separator);
      objectName = decodeURIComponent(withoutScheme.slice(separator + 1));
    } else {
      const url = new URL(rawUrl);
      if (
        url.protocol !== "https:" ||
        url.hostname !== "firebasestorage.googleapis.com"
      ) {
        throw new Error("Unsupported Storage URL.");
      }
      const match = /^\/v0\/b\/([^/]+)\/o\/(.+)$/.exec(url.pathname);
      if (!match) {
        throw new Error("Invalid Storage download URL.");
      }
      bucketName = decodeURIComponent(match[1]);
      objectName = decodeURIComponent(match[2]);
    }
  } catch {
    throw new HttpsError(
      "failed-precondition",
      "Media must use a Firebase Storage URL from this project."
    );
  }

  const segments = objectName.split("/");
  if (
    bucketName !== expectedBucket ||
    !objectName.startsWith(expectedPrefix) ||
    segments.some((segment) =>
      segment.length === 0 || segment === "." || segment === ".."
    )
  ) {
    throw new HttpsError(
      "failed-precondition",
      "Media must be stored beneath this property's own media directory."
    );
  }

  return objectName;
}

/**
 * An authenticated owner submits a complete, inactive property draft.
 *
 * The function derives ownership from Firebase Authentication, verifies the
 * private contact record and Firebase Storage objects, and writes the pending
 * moderation state transactionally. Retrying an unchanged pending submission
 * is idempotent. A changed pending draft must be submitted again, which updates
 * the review fingerprint before a moderator can approve it.
 */
export const submitPropertyForReview = onCall(
  {enforceAppCheck},
  async (request) => {
    const uid = requireAuthenticatedUid(request.auth);

    let input;
    try {
      input = parsePropertySubmissionRequest(request.data);
    } catch (error) {
      validationError(error);
    }

    const database = getFirestore();
    const propertyRef = database
      .collection(PROPERTY_COLLECTION)
      .doc(input.propertyId);
    const contactRef = propertyRef.collection("contact").doc("info");

    const [initialProperty, initialContact] = await Promise.all([
      propertyRef.get(),
      contactRef.get(),
    ]);

    if (!initialProperty.exists) {
      throw new HttpsError("not-found", "The requested property does not exist.");
    }

    const initialData = initialProperty.data() ?? {};
    if (initialData.ownerId !== uid) {
      throw new HttpsError(
        "permission-denied",
        "Only the authenticated property owner may submit this draft."
      );
    }

    const initialStatus = getPropertyPublicationStatus(initialData);
    const initialFingerprint = getSubmissionFingerprint(initialData);

    if (
      initialStatus === "pending_review" &&
      initialData.active === false &&
      initialData.submissionFingerprint === initialFingerprint
    ) {
      return {
        propertyId: input.propertyId,
        publicationStatus: "pending_review",
        submitted: false,
      };
    }

    if (!isAllowedOwnerDraft(initialStatus)) {
      throw new HttpsError(
        "failed-precondition",
        "Only an inactive draft, rejected listing, or archived listing can be submitted."
      );
    }
    if (initialData.active !== false) {
      throw new HttpsError(
        "failed-precondition",
        "The listing must remain inactive until a moderator publishes it."
      );
    }
    if (!initialContact.exists || !hasPrivateContact(initialContact.data())) {
      throw new HttpsError(
        "failed-precondition",
        "Add at least one private contact method before submitting the listing."
      );
    }

    assertCompleteDraft(initialData);
    await verifyPropertyMedia(input.propertyId, initialData);

    return database.runTransaction(async (transaction) => {
      const [currentProperty, currentContact] = await Promise.all([
        transaction.get(propertyRef),
        transaction.get(contactRef),
      ]);

      if (!currentProperty.exists) {
        throw new HttpsError("not-found", "The requested property does not exist.");
      }

      const currentData = currentProperty.data() ?? {};
      if (currentData.ownerId !== uid) {
        throw new HttpsError(
          "permission-denied",
          "Property ownership changed before submission."
        );
      }
      if (currentData.active !== false) {
        throw new HttpsError(
          "failed-precondition",
          "The listing must remain inactive until a moderator publishes it."
        );
      }
      if (!currentContact.exists || !hasPrivateContact(currentContact.data())) {
        throw new HttpsError(
          "failed-precondition",
          "A private contact method is required before submission."
        );
      }

      const currentStatus = getPropertyPublicationStatus(currentData);
      const currentFingerprint = getSubmissionFingerprint(currentData);
      if (
        currentStatus === "pending_review" &&
        currentData.submissionFingerprint === currentFingerprint &&
        currentFingerprint === initialFingerprint
      ) {
        return {
          propertyId: input.propertyId,
          publicationStatus: "pending_review",
          submitted: false,
        };
      }
      if (!isAllowedOwnerDraft(currentStatus)) {
        throw new HttpsError(
          "failed-precondition",
          "The listing is not in a submit-ready publication state."
        );
      }
      if (currentFingerprint !== initialFingerprint) {
        throw new HttpsError(
          "aborted",
          "The property changed during validation. Retry submission."
        );
      }

      transaction.update(propertyRef, {
        publicationStatus: "pending_review",
        active: false,
        submissionFingerprint: initialFingerprint,
        submittedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
        reviewedAt: FieldValue.delete(),
        reviewedBy: FieldValue.delete(),
        rejectionReason: FieldValue.delete(),
        archivedAt: FieldValue.delete(),
        archivedBy: FieldValue.delete(),
      });

      return {
        propertyId: input.propertyId,
        publicationStatus: "pending_review",
        submitted: true,
      };
    });
  }
);

/**
 * Applies a trusted moderator decision to a submitted listing.
 *
 * Set the Firebase Auth custom claim propertyModerator=true only for reviewed
 * moderator accounts. Public profile categories and client document fields are
 * not consulted for authorization.
 */
export const moderatePropertyPublication = onCall(
  {enforceAppCheck},
  async (request) => {
    const moderatorUid = requirePropertyModerator(request.auth);

    let input;
    try {
      input = parsePropertyModerationRequest(request.data);
    } catch (error) {
      validationError(error);
    }

    const database = getFirestore();
    const propertyRef = database
      .collection(PROPERTY_COLLECTION)
      .doc(input.propertyId);
    const contactRef = propertyRef.collection("contact").doc("info");
    const initialSnapshot = await propertyRef.get();

    if (!initialSnapshot.exists) {
      throw new HttpsError("not-found", "The requested property does not exist.");
    }

    const initialData = initialSnapshot.data() ?? {};
    const initialStatus = getPropertyPublicationStatus(initialData);

    if (input.action === "unpublish") {
      if (initialStatus === "archived" && initialData.active === false) {
        return {
          propertyId: input.propertyId,
          publicationStatus: "archived",
          changed: false,
        };
      }
      if (initialStatus !== "published" || initialData.active !== true) {
        throw new HttpsError(
          "failed-precondition",
          "Only a published listing can be unpublished."
        );
      }

      return database.runTransaction(async (transaction) => {
        const currentSnapshot = await transaction.get(propertyRef);
        if (!currentSnapshot.exists) {
          throw new HttpsError(
            "not-found",
            "The requested property does not exist."
          );
        }
        const currentData = currentSnapshot.data() ?? {};
        if (
          getPropertyPublicationStatus(currentData) === "archived" &&
          currentData.active === false
        ) {
          return {
            propertyId: input.propertyId,
            publicationStatus: "archived",
            changed: false,
          };
        }
        if (
          getPropertyPublicationStatus(currentData) !== "published" ||
          currentData.active !== true
        ) {
          throw new HttpsError(
            "failed-precondition",
            "The listing is no longer published."
          );
        }

        transaction.update(propertyRef, {
          publicationStatus: "archived",
          active: false,
          archivedAt: FieldValue.serverTimestamp(),
          archivedBy: moderatorUid,
          updatedAt: FieldValue.serverTimestamp(),
          submissionFingerprint: FieldValue.delete(),
        });
        return {
          propertyId: input.propertyId,
          publicationStatus: "archived",
          changed: true,
        };
      });
    }

    if (input.action === "reject") {
      if (
        initialStatus === "rejected" &&
        initialData.active === false &&
        initialData.rejectionReason === input.reason
      ) {
        return {
          propertyId: input.propertyId,
          publicationStatus: "rejected",
          changed: false,
        };
      }
      if (initialStatus !== "pending_review" || initialData.active !== false) {
        throw new HttpsError(
          "failed-precondition",
          "Only a pending inactive listing can be rejected."
        );
      }

      return database.runTransaction(async (transaction) => {
        const currentSnapshot = await transaction.get(propertyRef);
        if (!currentSnapshot.exists) {
          throw new HttpsError(
            "not-found",
            "The requested property does not exist."
          );
        }
        const currentData = currentSnapshot.data() ?? {};
        if (
          getPropertyPublicationStatus(currentData) === "rejected" &&
          currentData.active === false &&
          currentData.rejectionReason === input.reason
        ) {
          return {
            propertyId: input.propertyId,
            publicationStatus: "rejected",
            changed: false,
          };
        }
        if (
          getPropertyPublicationStatus(currentData) !== "pending_review" ||
          currentData.active !== false
        ) {
          throw new HttpsError(
            "failed-precondition",
            "The listing is no longer awaiting moderation."
          );
        }

        transaction.update(propertyRef, {
          publicationStatus: "rejected",
          active: false,
          rejectionReason: input.reason,
          reviewedAt: FieldValue.serverTimestamp(),
          reviewedBy: moderatorUid,
          updatedAt: FieldValue.serverTimestamp(),
          submissionFingerprint: FieldValue.delete(),
        });
        return {
          propertyId: input.propertyId,
          publicationStatus: "rejected",
          changed: true,
        };
      });
    }

    if (
      initialStatus === "published" &&
      initialData.active === true
    ) {
      return {
        propertyId: input.propertyId,
        publicationStatus: "published",
        changed: false,
      };
    }
    if (initialStatus !== "pending_review" || initialData.active !== false) {
      throw new HttpsError(
        "failed-precondition",
        "Only a pending inactive listing can be approved."
      );
    }

    const contactSnapshot = await contactRef.get();
    if (!contactSnapshot.exists || !hasPrivateContact(contactSnapshot.data())) {
      throw new HttpsError(
        "failed-precondition",
        "A private contact method is required before publication."
      );
    }

    assertCompleteDraft(initialData);
    await verifyPropertyMedia(input.propertyId, initialData);

    const currentFingerprint = getSubmissionFingerprint(initialData);
    if (
      typeof initialData.submissionFingerprint !== "string" ||
      initialData.submissionFingerprint !== currentFingerprint
    ) {
      throw new HttpsError(
        "failed-precondition",
        "The listing changed after submission. The owner must submit it again."
      );
    }

    return database.runTransaction(async (transaction) => {
      const [currentSnapshot, currentContact] = await Promise.all([
        transaction.get(propertyRef),
        transaction.get(contactRef),
      ]);

      if (!currentSnapshot.exists) {
        throw new HttpsError("not-found", "The requested property does not exist.");
      }

      const currentData = currentSnapshot.data() ?? {};
      if (
        getPropertyPublicationStatus(currentData) === "published" &&
        currentData.active === true
      ) {
        return {
          propertyId: input.propertyId,
          publicationStatus: "published",
          changed: false,
        };
      }
      if (
        getPropertyPublicationStatus(currentData) !== "pending_review" ||
        currentData.active !== false
      ) {
        throw new HttpsError(
          "failed-precondition",
          "The listing is no longer awaiting moderation."
        );
      }
      if (
        getSubmissionFingerprint(currentData) !== currentFingerprint ||
        currentData.submissionFingerprint !== currentFingerprint
      ) {
        throw new HttpsError(
          "failed-precondition",
          "The listing changed after submission. The owner must submit it again."
        );
      }
      if (!currentContact.exists || !hasPrivateContact(currentContact.data())) {
        throw new HttpsError(
          "failed-precondition",
          "A private contact method is required before publication."
        );
      }

      transaction.update(propertyRef, {
        publicationStatus: "published",
        active: true,
        publishedAt: FieldValue.serverTimestamp(),
        publishedBy: moderatorUid,
        reviewedAt: FieldValue.serverTimestamp(),
        reviewedBy: moderatorUid,
        rejectionReason: FieldValue.delete(),
        updatedAt: FieldValue.serverTimestamp(),
      });

      return {
        propertyId: input.propertyId,
        publicationStatus: "published",
        changed: true,
      };
    });
  }
);

/**
 * Re-exported for policy tests. Runtime handlers use the same path validator.
 */
export {getPropertyMediaReferences};
