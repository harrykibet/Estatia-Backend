/**
 * Request and document policy for server-owned property publication.
 *
 * Publication state is separate from the legacy active compatibility flag:
 * only a trusted moderator can set active=true, and only for a published
 * listing. A missing publicationStatus on an inactive owner-bound document is
 * treated as a legacy draft; a missing status on an active document is treated
 * as a legacy published listing and is never silently migrated here.
 */

export type PropertyPublicationStatus =
  | "draft"
  | "pending_review"
  | "published"
  | "rejected"
  | "archived"
  | "unknown";

export type PropertyModerationAction = "approve" | "reject" | "unpublish";

export interface PropertySubmissionRequest {
  propertyId: string;
}

export interface PropertyModerationRequest {
  propertyId: string;
  action: PropertyModerationAction;
  reason?: string;
}

export interface PropertyMediaReference {
  kind: "image" | "video";
  url: string;
}

export interface PropertyDraftValidation {
  errors: string[];
  media: PropertyMediaReference[];
}

export class PropertyPublicationValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PropertyPublicationValidationError";
  }
}

const PROPERTY_ID_PATTERN = /^[^/\s]{1,128}$/;
const ALLOWED_SUBMISSION_FIELDS = new Set(["propertyId"]);
const ALLOWED_MODERATION_FIELDS = new Set(["propertyId", "action", "reason"]);
const PUBLICATION_STATUSES = new Set<PropertyPublicationStatus>([
  "draft",
  "pending_review",
  "published",
  "rejected",
  "archived",
]);

function asObject(value: unknown, message: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new PropertyPublicationValidationError(message);
  }
  return value as Record<string, unknown>;
}

function rejectUnexpectedFields(
  input: Record<string, unknown>,
  allowed: Set<string>
): void {
  const unexpected = Object.keys(input).filter((field) => !allowed.has(field));
  if (unexpected.length > 0) {
    throw new PropertyPublicationValidationError(
      `Unsupported field(s): ${unexpected.sort().join(", ")}.`
    );
  }
}

function validatePropertyId(value: unknown): string {
  if (typeof value !== "string" || !PROPERTY_ID_PATTERN.test(value)) {
    throw new PropertyPublicationValidationError(
      "propertyId must be a valid document ID."
    );
  }
  return value;
}

/**
 * Parses the deliberately small owner submission payload.
 * Caller-supplied UID, status, active, timestamps and media are rejected.
 */
export function parsePropertySubmissionRequest(
  rawInput: unknown
): PropertySubmissionRequest {
  const input = asObject(rawInput, "Submission request must be an object.");
  rejectUnexpectedFields(input, ALLOWED_SUBMISSION_FIELDS);
  return {propertyId: validatePropertyId(input.propertyId)};
}

/**
 * Parses a moderator decision. A rejection must explain what needs correction.
 */
export function parsePropertyModerationRequest(
  rawInput: unknown
): PropertyModerationRequest {
  const input = asObject(rawInput, "Moderation request must be an object.");
  rejectUnexpectedFields(input, ALLOWED_MODERATION_FIELDS);
  const propertyId = validatePropertyId(input.propertyId);
  if (
    input.action !== "approve" &&
    input.action !== "reject" &&
    input.action !== "unpublish"
  ) {
    throw new PropertyPublicationValidationError(
      "action must be approve, reject, or unpublish."
    );
  }

  if (input.action === "reject") {
    if (typeof input.reason !== "string") {
      throw new PropertyPublicationValidationError(
        "A rejection reason is required."
      );
    }
    const reason = input.reason.trim();
    if (reason.length === 0 || reason.length > 500) {
      throw new PropertyPublicationValidationError(
        "reason must contain between 1 and 500 characters."
      );
    }
    return {propertyId, action: input.action, reason};
  }

  if (input.reason !== undefined) {
    throw new PropertyPublicationValidationError(
      "reason is supported only when action is reject."
    );
  }
  return {propertyId, action: input.action};
}

/**
 * Reads canonical and legacy client media URL fields. All supplied URLs must
 * be verified against the configured Firebase Storage bucket before approval.
 */
export function getPropertyMediaReferences(
  data: Record<string, unknown>
): PropertyDraftValidation {
  const errors: string[] = [];
  const media: PropertyMediaReference[] = [];
  const seen = new Set<string>();

  const readArray = (
    field: string,
    kind: "image" | "video",
    required: boolean
  ) => {
    const value = data[field];
    if (value === undefined || value === null) {
      if (required) {
        errors.push(`${field} must contain at least one uploaded image.`);
      }
      return;
    }
    if (!Array.isArray(value)) {
      errors.push(`${field} must be an array of Storage download URLs.`);
      return;
    }
    if (required && value.length === 0) {
      errors.push(`${field} must contain at least one uploaded image.`);
      return;
    }
    if (value.length > 30) {
      errors.push(`${field} contains too many media references.`);
      return;
    }

    for (const entry of value) {
      if (
        typeof entry !== "string" ||
        entry.trim().length === 0 ||
        entry.trim() !== entry
      ) {
        errors.push(`${field} contains an invalid media reference.`);
        continue;
      }
      if (!seen.has(entry)) {
        seen.add(entry);
        media.push({kind, url: entry});
      }
    }
  };

  readArray("imageUrl", "image", true);
  readArray("directVideoUrls", "video", false);
  readArray("videoUrl", "video", false);
  readArray("hlsUrl", "video", false);

  return {errors, media};
}

/**
 * Validates fields required before a listing can enter moderation.
 *
 * New mobile drafts use these canonical fields. This validation intentionally
 * does not reinterpret client roles, owner names, counters or active state.
 */
export function validatePropertyDraft(
  data: Record<string, unknown>
): PropertyDraftValidation {
  const errors: string[] = [];
  const requireText = (field: string, maxLength: number) => {
    const value = data[field];
    if (
      typeof value !== "string" ||
      value.trim().length === 0 ||
      value.trim().length > maxLength
    ) {
      errors.push(`${field} must contain between 1 and ${maxLength} characters.`);
    }
  };

  requireText("title", 120);
  requireText("description", 5000);
  requireText("propertyType", 80);

  const county = data.county;
  const address = data.address;
  const hasCounty = typeof county === "string" &&
    county.trim().length > 0 && county.trim().length <= 100;
  const hasAddress = typeof address === "string" &&
    address.trim().length > 0 && address.trim().length <= 300;

  if (
    county !== undefined && county !== null &&
    (typeof county !== "string" || county.trim().length > 100)
  ) {
    errors.push("county must be a string of at most 100 characters when supplied.");
  }
  if (
    address !== undefined && address !== null &&
    (typeof address !== "string" || address.trim().length > 300)
  ) {
    errors.push("address must be a string of at most 300 characters when supplied.");
  }

  const latitude = data.latitude;
  const longitude = data.longitude;
  const hasLatitude = typeof latitude === "number" &&
    Number.isFinite(latitude) && latitude >= -90 && latitude <= 90;
  const hasLongitude = typeof longitude === "number" &&
    Number.isFinite(longitude) && longitude >= -180 && longitude <= 180;
  const coordinatesSupplied =
    latitude !== undefined && latitude !== null ||
    longitude !== undefined && longitude !== null;
  if (coordinatesSupplied && !(hasLatitude && hasLongitude)) {
    errors.push("latitude and longitude must be valid coordinates when supplied.");
  }
  if (!hasCounty && !hasAddress && !(hasLatitude && hasLongitude)) {
    errors.push("A county, address, or valid latitude/longitude pair is required.");
  }

  if (
    typeof data.price !== "number" ||
    !Number.isFinite(data.price) ||
    data.price <= 0
  ) {
    errors.push("price must be a positive finite number.");
  }
  if (typeof data.available !== "boolean") {
    errors.push("available must be a boolean.");
  }

  for (const field of ["bedrooms", "bathrooms"] as const) {
    const value = data[field];
    if (
      value !== undefined &&
      value !== null &&
      (typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value < 0)
    ) {
      errors.push(`${field} must be a non-negative integer when supplied.`);
    }
  }

  for (const field of ["areaSize", "depositAmount"] as const) {
    const value = data[field];
    if (
      value !== undefined &&
      value !== null &&
      (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    ) {
      errors.push(`${field} must be a non-negative finite number when supplied.`);
    }
  }

  const media = getPropertyMediaReferences(data);
  errors.push(...media.errors);
  return {errors, media: media.media};
}

/**
 * Legacy active listings without publicationStatus remain published for
 * compatibility. An inactive listing without a status is an initial draft.
 */
export function getPropertyPublicationStatus(
  data: Record<string, unknown>
): PropertyPublicationStatus {
  const status = data.publicationStatus;
  if (typeof status === "string" &&
      PUBLICATION_STATUSES.has(status as PropertyPublicationStatus)) {
    return status as PropertyPublicationStatus;
  }
  if (status !== undefined && status !== null) {
    return "unknown";
  }
  if (data.active === true) {
    return "published";
  }
  if (data.active === false) {
    return "draft";
  }
  return "unknown";
}

/**
 * Canonical fields bound to the submission being reviewed. This is not a
 * credential or authorization token; it detects post-submission edits.
 */
export function getPropertyPublicationSnapshot(
  data: Record<string, unknown>
): Record<string, unknown> {
  const fields = [
    "ownerId",
    "title",
    "description",
    "price",
    "county",
    "propertyType",
    "address",
    "latitude",
    "longitude",
    "available",
    "availableFrom",
    "leaseTerms",
    "video",
    "bedrooms",
    "bathrooms",
    "areaSize",
    "depositAmount",
    "amenities",
    "features",
    "imageUrl",
    "directVideoUrls",
    "videoUrl",
    "hlsUrl",
  ];
  return Object.fromEntries(fields.map((field) => [
    field,
    data[field] === undefined ? null : data[field],
  ]));
}


/**
 * Resolves a Firebase Storage URL to an object path and constrains it to a
 * specific bucket and property-owned media prefix.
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
    throw new PropertyPublicationValidationError(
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
    throw new PropertyPublicationValidationError(
      "Media must be stored beneath this property's own media directory."
    );
  }
  return objectName;
}
