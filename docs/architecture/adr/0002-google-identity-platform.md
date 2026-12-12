# ADR-0002: Google Identity Platform as the initial identity provider

- Status: Accepted
- Date: 2026-12-12
- Decision owners: Estatia engineering

## Context

Estatia needs one authentication system for iOS, Android, and web. Users must be able to choose an identity provider appropriate to their platform. In particular, iOS users must be able to use Sign in with Apple; a Google account must not be a prerequisite for using Estatia.

The clients and backend already use Firebase Authentication-compatible SDKs and Firebase Admin. A standards-first OIDC product such as ZITADEL or Keycloak remains a viable future option, but operating multiple identity systems now would add configuration, account-linking, support, and security work before the product requires it.

## Decision

Use Google Cloud Identity Platform (GIP), through its Firebase Authentication-compatible SDK and Admin SDK integration, as Estatia's initial identity provider.

Enable and configure sign-in providers according to the client experience:

- iOS: Sign in with Apple, with email/password and phone sign-in where product requirements justify them.
- Android: Google sign-in, email/password, and phone sign-in as product requirements justify them. Apple sign-in may also be offered.
- Web: Google and email/password initially; add Apple where the web sign-in experience requires it.

These are sign-in methods, not separate Estatia accounts. Where users add another method, link the credential to the already authenticated account after proving control of both credentials. Never merge accounts solely because their email strings match.

Clients obtain a Firebase Authentication ID token after a successful GIP sign-in and send it to protected Estatia API routes as:

    Authorization: Bearer <Firebase Authentication ID token>

The backend verifies the token using Firebase Admin Authentication, bound to the configured Firebase project. The backend accepts ID tokens only. It does not accept Google OAuth access tokens, Firebase custom tokens, raw Apple identity tokens, Apple authorization codes, or client-supplied user IDs as API credentials.

Do not build a second Estatia JWT issuer, custom refresh-token service, or parallel session system for this initial implementation.

## Provider and account boundaries

The backend exposes a provider-independent IdentityTokenVerifier contract. The current adapter is GoogleIdentityPlatformTokenVerifier, which delegates cryptographic and project-claim validation to Firebase Admin. IdentityAccountResolver is a separate boundary so an external issuer/subject pair can be mapped to an internal Estatia account.

Existing Firestore user and public-profile records are keyed by Firebase UID. The initial resolver therefore preserves Firebase UID as the current internal account key for backward compatibility. Email is optional profile/contact metadata and is never an identity key. This also supports Apple's private relay email addresses.

Before a future provider migration, Estatia must establish a stable internal account ID and persistent identity links keyed by (issuer, subject). A future ZITADEL or Keycloak verifier will implement the same verifier contract and the resolver will map the new external subject to the existing internal account. Account linking and migration must be based on authenticated proof of account ownership, not email matching. The public API's resource authorization and application roles remain Estatia-owned and must not depend on provider-specific role claims.

## Verification and revocation

Firebase Admin verifies the ID token's signature, expiry, issuer, audience, and subject against the project configured on the Admin app. No arbitrary issuer or JWKS URL is taken from an incoming token.

The default verifier does not perform a per-request revocation lookup because Firebase documents that this requires an additional request to the Authentication service. High-risk operations can construct the verifier with revocation checking enabled. The application must treat disabled/revoked-token handling as an explicit endpoint risk decision and must not confuse App Check with user authentication.

Invalid, expired, revoked, or disabled-user tokens map to a generic unauthenticated response. Temporary Auth service or IAM failures are not mislabeled as invalid credentials; they remain server-side dependency failures. Token contents and Authorization headers must never be logged.

App Check remains an additional abuse-control measure for Firebase callable endpoints. It does not replace authentication, authorization, rate limiting, or resource ownership checks.

## Operational setup

GIP and the Apple provider must be enabled in the intended Firebase/GCP project separately. The setup guide is [Google Identity Platform setup](../../identity/google-identity-platform-setup.md). Apple provider configuration requires the Apple Developer account, the iOS app's Sign in with Apple capability, and the correct app Bundle ID. Provider private keys and related secrets must remain in the identity provider configuration or an approved secret store; they must never be committed to Git.

No production project is enabled or modified by this ADR or the backend code change. Do not deploy or provision production identity resources as part of a pull request.

## Future migration triggers

Revisit ZITADEL or Keycloak only when there is a concrete requirement such as cross-cloud identity independence, first-class standards-based OIDC clients outside the Firebase ecosystem, self-hosted identity control, or a cost/operational requirement that justifies migration.

A future migration requires, at minimum:

1. A stable internal Estatia account ID and identity-link table keyed by issuer and subject.
2. A tested account-linking and account-recovery process.
3. A new OIDC verifier with fixed issuer and audience allowlists, metadata/JWKS validation, or introspection for opaque tokens.
4. Coordinated changes to iOS, Android, web, session handling, and token refresh.
5. A staged migration plan that preserves existing profiles, properties, payments, and user relationships.

Until those conditions are met, do not operate GIP and another identity provider in parallel merely for theoretical portability.

## Consequences

- The initial rollout reuses the existing Firebase-compatible client SDKs and Admin SDK.
- iOS users can sign in with Apple without owning or creating a Google account.
- The API accepts a GIP/Firebase ID token as its current bearer credential.
- The token-verification and identity-mapping seams make a future provider replacement deliberate rather than requiring application handlers to understand GIP claims.
- Firebase UID remains a compatibility key until the planned internal account-ID migration is approved.
- GIP configuration, Apple credentials, client implementation, and production rollout still require separate environment-specific work and verification.

## References

- [Firebase Admin: Verify ID tokens](https://firebase.google.com/docs/auth/admin/verify-id-tokens)
- [Identity Platform: Sign in with Apple on iOS](https://docs.cloud.google.com/identity-platform/docs/ios/apple)
- [Firebase Admin: Manage sessions and detect token revocation](https://firebase.google.com/docs/auth/admin/manage-sessions)
