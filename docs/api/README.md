# Estatia API Contract

## Source of truth

The versioned, language-neutral contract is [OpenAPI v1](./openapi-v1.json). It is shared by Android, iOS, web, and backend implementations. The API origin is supplied by the build/deployment environment; all paths are prefixed by `/v1`.

This is a **target contract**, not evidence that every listed route is implemented or deployed. Implement endpoints incrementally and only mark a route available after its handler, authorization, persistence behavior, integration tests, and client contract tests are complete.

## Authentication boundary

Google Identity Platform (GIP), using the Firebase Authentication-compatible SDKs, is Estatia's initial identity provider. Protected routes accept a Firebase Authentication **ID token** issued for the configured Estatia project as an `Authorization: Bearer` credential. iOS users can choose Sign in with Apple; a Google account is not required. Android and web sign-in methods are enabled according to their client experiences.

The API accepts the GIP/Firebase ID token only. It does not accept Google OAuth access tokens, Firebase custom tokens, raw Apple identity tokens, or Apple authorization codes. The backend verifies tokens with Firebase Admin Authentication. The `IdentityTokenVerifier` and `IdentityAccountResolver` interfaces isolate provider verification and account mapping so a future OIDC migration can replace them without moving authorization logic into clients or provider SDKs. See [ADR-0002](../architecture/adr/0002-google-identity-platform.md) and the [GIP setup guide](../identity/google-identity-platform-setup.md).

The current account resolver preserves the existing Firebase UID-backed Firestore records. Email is optional profile/contact metadata and is never the permanent account key; this is important for Apple private relay addresses. A future provider migration must introduce a persistent issuer-and-subject identity link to an internal Estatia account ID before switching issuers.

The authenticated principal is derived only after server-side token validation. Never accept a client-supplied `userId`, role, account type, verification state, ownership claim, or aggregate counter as authority.

## HTTP conventions

- Use JSON request/response bodies; return errors as `application/problem+json` using RFC 9457 Problem Details plus stable Estatia `code` and `traceId` extensions.
- Treat cursor values as opaque. The client returns the received `nextCursor` unchanged.
- Enforce request-size limits, schema validation, rate limits, bounded timeouts, and per-resource authorization.
- Use `PUT` for desired-state operations such as setting a property like state. Repeating the same request must not create duplicate effects.
- Require `Idempotency-Key` for commands with external or financial side effects. A repeated key with the same canonical request returns the original result; the same key with a different request returns `409 Conflict`.
- Payment amounts, currency, payee, entitlement, and payment status are derived or verified by the backend/provider callback. A client must never set the amount due.
- A media upload URL is a short-lived bearer capability. Do not log it, embed it in analytics, or treat client-supplied object paths as authority.
- Return a server-generated `traceId` in error bodies; never disclose stack traces, SQL messages, provider payloads, credentials, or internal hostnames.

## Compatibility and evolution

- Adding optional response fields is generally compatible; removing/renaming fields, changing units/types, changing enum meanings, or tightening accepted requests is a breaking change.
- Breaking changes require a new major path (for example `/v2`) or an explicitly negotiated migration.
- Keep provider SDK types out of the API contract and domain/application layers.
- The current Android and iOS property models share legacy fields. The contract intentionally omits contact phone/email from general property responses; contact disclosure needs a separately authorized product contract.
- Legacy property `price` and `depositAmount` remain numeric for client compatibility in this first baseline. Currency and exact decimal semantics must be resolved in the PostgreSQL/domain-model decision. These fields must never determine a charge.

## Initial endpoint coverage

- Health: liveness and readiness.
- Profiles: public profile read and authenticated self-profile update.
- Discovery: feed, property collection/search, and property detail.
- Interaction: idempotent property like-state update.
- Media: backend-authorized upload and server-side upload completion.
- Payments: server-priced M-Pesa intent and status.
- Devices: push-token registration and removal.

Authentication exchange, property creation/publication workflows, comment/chat endpoints, administrative operations, and contact disclosure are intentionally excluded pending their own contracts and authorization review.

## Validation

The backend unit suite loads this OpenAPI document as JSON and checks the cross-client security and data-boundary invariants. These tests are not a replacement for a full OpenAPI 3.1 schema linter; a schema-lint tool will be selected and pinned before broader client SDK generation.
