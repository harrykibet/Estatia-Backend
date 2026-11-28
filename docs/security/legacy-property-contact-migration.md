# Legacy public property contact migration

**Status:** implemented as a dry-run-first source migration. It has not been executed against production.

## Purpose

Firestore Rules authorize documents as a whole; they cannot hide selected fields from an anonymous read of `properties/{propertyId}`. The Android and iOS source audits found legacy public parent documents that may contain contact data in these shapes:

- Android: `contact.phone` and `contact.email`
- iOS: `contactPhone` and `contactEmail`

The canonical private location is:

```text
properties/{propertyId}/contact/info
  phone
  email
```

The migration must run before anonymous property reads are enabled by Backend #2.

## Behavior and precedence

For every property with one or more legacy contact keys:

1. Read the existing `contact/info` child.
2. Preserve an existing non-empty canonical `phone` or `email`.
3. Fill only missing canonical values from the legacy top-level key, falling back to the corresponding nested `contact` key.
4. Delete the entire legacy parent `contact` map plus `contactPhone` and `contactEmail` keys.
5. Leave all unrelated property fields untouched.

It does not log contact values. Pages are limited to 200 properties because a migrated property may require two writes (child merge plus parent update) in one Firestore batch.

## Verification

- Unit tests cover legacy shape detection, canonical-value precedence, whitespace handling and CLI argument validation.
- Firestore Emulator tests cover dry-run non-mutation, top-level and nested migration, preserving existing child values, cleanup of parent fields, pagination and idempotent reruns.
- CI uses a synthetic project ID and does not access production Firebase.

## Operator commands

Replace the project ID with the explicitly verified Firebase target:

```sh
npm --prefix functions run migrate:property-contacts -- --project <verified-project-id>
npm --prefix functions run migrate:property-contacts -- --project <verified-project-id> --apply
```

The first command is read-only. Review the aggregate counts and target project before running the second command. `--apply` is the only write path. Use `--limit N` for a bounded sample; the default page size is 150 and the maximum is 200.

## Rollout gate

Do not run this against production until Android PR #100, iOS PR #35 and Web PR #2 (or their reviewed successors) have landed, and the production target is reconfirmed. Run a production dry-run, review the counts, obtain the normal change approval, then run `--apply`. Only after the resulting public documents are clean should Backend #2 enable anonymous parent-document reads.

This migration does not author or deploy Firestore/Storage rules and does not change production data as part of CI.
