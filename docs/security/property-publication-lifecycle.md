# Server-owned property publication lifecycle

**Implementation:** Backend #32  
**Status:** callable contract and Emulator tests implemented; client migration and production rules remain rollout gates.

## State model

New owner-created properties must be created with the authenticated user's immutable `ownerId` and `active: false`. The backend adds a publication state:

| State | `active` | Meaning | Allowed next action |
| --- | --- | --- | --- |
| `draft` | `false` | Owner is preparing the listing | Owner submits |
| `pending_review` | `false` | Awaiting moderator decision | Moderator approves/rejects; owner may re-submit changed data |
| `published` | `true` | Moderator approved the listing | Moderator unpublishes |
| `rejected` | `false` | Moderator returned the listing with a reason | Owner corrects and re-submits |
| `archived` | `false` | Moderator unpublished a listing | Owner may re-submit |

`active` is retained as the compatibility field consumed by existing public listing queries. The callable sets it to `true` only when an approved transition completes, and sets it to `false` for submission, rejection and unpublishing.

For compatibility, a legacy document with no `publicationStatus` and `active: true` is interpreted as published; one with `active: false` is interpreted as a draft. A document with a malformed/unknown state is not eligible for a transition. No bulk migration or production data mutation is performed.

## Owner submission contract

Callable: `submitPropertyForReview`

Request:

```json
{
  "propertyId": "property-document-id"
}
```

The request accepts no UID, owner ID, `active`, status, media, timestamp, or moderator fields. Firebase Authentication supplies the actor. The property must exist, have `ownerId` equal to that actor, and remain inactive. Its private contact document at `properties/{propertyId}/contact/info` must contain a phone number or email address.

Before submission, the backend validates:

- `title` (1–120 characters), `description` (1–5,000) and `propertyType` (1–80). `county` (at most 100 characters) and `address` (at most 300 characters) are optional individually; at least one of county, address, or a valid latitude/longitude pair is required. Coordinates are range-checked when supplied.
- A positive finite `price`, a boolean `available`, and non-negative numeric bedroom/bathroom/area/deposit values when supplied.
- At least one image URL in `imageUrl`; optional `directVideoUrls`, legacy iOS `videoUrl`, and `hlsUrl` arrays.
- Each media reference resolves to an object in the configured Firebase Storage bucket and the expected `properties/{propertyId}/images/` or `properties/{propertyId}/videos/` directory. The object must exist, have a non-zero size, and have an image/video or supported HLS content type.

Production Functions must have the real bucket name supplied by Firebase's `FIREBASE_CONFIG` or the explicit `ESTATIA_STORAGE_BUCKET` environment variable. The emulator fallback is limited to a synthetic project ID and uses its `.firebasestorage.app` bucket name.

The transition to `pending_review` uses a Firestore transaction. It stores `submittedAt`, `submissionFingerprint` and `updatedAt`, keeps `active: false`, and clears old review/rejection/archive metadata. The fingerprint covers the property owner and the material listing/media fields. Repeating an unchanged pending submission is idempotent. If an owner edits the listing after submission, the review fingerprint no longer matches and approval is refused until the owner submits the corrected draft again.

## Moderator decision contract

Callable: `moderatePropertyPublication`

Requests:

```json
{ "propertyId": "property-document-id", "action": "approve" }
{ "propertyId": "property-document-id", "action": "reject", "reason": "Please add clearer photographs." }
{ "propertyId": "property-document-id", "action": "unpublish" }
```

The actor must have the dedicated Firebase Authentication custom claim:

```json
{ "propertyModerator": true }
```

The callable does not authorize a moderator based on `profileCategory`, `profileType`, `userType`, document fields or caller-supplied flags. App Check remains enforced outside the Functions Emulator.

A rejection requires a 1–500 character reason. Approval is allowed only from `pending_review`; it repeats listing, contact, Storage-object and submission-fingerprint checks before atomically setting `publicationStatus: "published"` and `active: true`. Rejection sets `publicationStatus: "rejected"` and `active: false`. Unpublish is only allowed from a published listing and moves it to `archived`, `active: false`. Each decision records the moderator UID and server timestamp. Repeated identical state transitions are no-ops.

### Moderator claim administration

Only a trusted operator should assign this claim through the Admin SDK after verifying the moderator's identity and authorization. Preserve unrelated existing custom claims when granting it:

```ts
const user = await admin.auth().getUser(uid);
await admin.auth().setCustomUserClaims(uid, {
  ...(user.customClaims ?? {}),
  propertyModerator: true,
});
```

To revoke it, remove `propertyModerator` while preserving other claims and call `setCustomUserClaims` again. Users must refresh their ID token after claim changes.

## Edit and client rollout policy

A listing that is already published must be unpublished/archived by a moderator before an owner edit is resubmitted for review. An owner may amend a draft, rejected listing or archived listing and then call `submitPropertyForReview` again. Material edits made while a listing is pending invalidate the previous review fingerprint.

This backend PR does **not** yet migrate Android, iOS or Web to call these functions. It also does not add Firestore/Storage rules that prevent legacy clients from directly editing a published property's fields or writing `active`/publication metadata. Those rules remain intentionally unconfigured until Backend #2's cross-client authorization inventory and Emulator matrix are approved. Therefore this callable contract is not, by itself, a production authorization boundary for direct Firestore writes.

The Android/iOS owner-bound draft changes provide the expected initial document shape. The client work still required is to:
1. Call `submitPropertyForReview` after the draft and its media are complete.
2. Keep publication state and `active` out of all client write payloads.
3. Route published edits through an explicit re-review workflow and update public-feed queries to require the server-owned published state (or the compatibility `active` field until the schema migration is complete).
4. Use the moderator-only callable from a trusted moderation surface.

## Storage and rules boundary

The callable uses Firebase Admin to verify Storage object existence and metadata. Admin SDK access bypasses Storage Rules, so this validation proves bucket, path, existence, non-zero size and content type; it does not prove who uploaded the object. Owner-bound Storage write authorization and immutable-path semantics remain part of Backend #2. No `firestore.rules`, Storage rules, or production Firebase resources are deployed or modified by this implementation.

## Verification

Unit tests cover payload allowlists, field validation, state compatibility, fingerprint inputs and path traversal/bucket/property boundaries. Functions/Auth/Firestore/Storage Emulator tests cover unauthenticated and cross-owner submission, missing/cross-property media, idempotent retries, moderator claim enforcement, approval, rejection, unpublishing, re-submission and edits made after submission.

Both PR and nightly verification run the Storage Emulator in addition to Functions, Auth and Firestore. They use the separate `firebase.emulator.json` configuration and a deny-by-default `storage.emulator.rules` file; the deploy configuration `firebase.json` does not point to that emulator rules file. The emulator tests use synthetic identities, documents and media only.
