import {getAuth, type DecodedIdToken} from "firebase-admin/auth";

/** The current identity-provider adapter selected for Estatia. */
export const IDENTITY_PROVIDER = "google-identity-platform" as const;

/**
 * Provider-independent identity claims needed by the application boundary.
 * Email and phone are optional attributes, never account identity keys.
 */
export interface VerifiedIdentity {
  readonly provider: string;
  readonly issuer: string;
  readonly subject: string;
  readonly email?: string;
  readonly emailVerified: boolean;
  readonly phoneNumber?: string;
}

/** Contract implemented by the active and any future identity providers. */
export interface IdentityTokenVerifier {
  /**
   * Validates an identity token and returns trusted identity claims.
   * @param token Bearer token supplied by the client.
   * @return Verified external identity.
   */
  verifyIdToken(token: string): Promise<VerifiedIdentity>;
}

/** Options for the Google Identity Platform/Firebase Auth adapter. */
export interface GoogleIdentityPlatformVerifierOptions {
  /**
   * Check server-side revocation and disabled-account state. This performs an
   * additional Auth service request; keep false for ordinary API requests and
   * opt in for high-risk operations that require immediate revocation.
   */
  readonly checkRevoked?: boolean;
  /**
   * Injectable Admin SDK verifier, primarily for deterministic unit tests.
   * Production callers should omit this and use Firebase Admin.
   */
  readonly verifyIdToken?: (
    token: string,
    checkRevoked: boolean
  ) => Promise<DecodedIdToken>;
}

/** Authentication failure caused by an invalid, expired, or revoked token. */
export class InvalidIdentityTokenError extends Error {
  /** Creates an invalid-token error without exposing provider error details. */
  constructor() {
    super("The identity token is invalid.");
    this.name = "InvalidIdentityTokenError";
  }
}

const INVALID_TOKEN_ERROR_CODES = new Set([
  "auth/argument-error",
  "auth/id-token-expired",
  "auth/id-token-revoked",
  "auth/invalid-id-token",
  "auth/user-disabled",
]);

/**
 * Reads a Firebase Auth error code without trusting arbitrary error messages.
 * @param error Unknown caught value.
 * @return Firebase Auth error code, when present.
 */
function firebaseAuthErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }

  const code = (error as {code?: unknown}).code;
  return typeof code === "string" ? code : undefined;
}

/**
 * Google Identity Platform adapter backed by Firebase Admin Authentication.
 *
 * Admin SDK verification is bound to the Firebase project used to initialize
 * the Admin app. It validates the token signature, issuer, audience, expiry,
 * and subject. This adapter deliberately accepts Firebase Auth ID tokens only.
 */
export class GoogleIdentityPlatformTokenVerifier
implements IdentityTokenVerifier {
  private readonly checkRevoked: boolean;
  private readonly verifyFirebaseIdToken: (
    token: string,
    checkRevoked: boolean
  ) => Promise<DecodedIdToken>;

  /**
   * Creates the current identity-provider adapter.
   * @param options Verification policy and optional test verifier.
   */
  constructor(options: GoogleIdentityPlatformVerifierOptions = {}) {
    this.checkRevoked = options.checkRevoked ?? false;
    this.verifyFirebaseIdToken = options.verifyIdToken ??
      ((token, checkRevoked) =>
        getAuth().verifyIdToken(token, checkRevoked));
  }

  /**
   * Verifies and normalizes a Firebase Authentication ID token.
   * @param token Client-supplied ID token.
   * @return Provider-independent verified identity.
   */
  async verifyIdToken(token: string): Promise<VerifiedIdentity> {
    if (typeof token !== "string" || token.trim().length === 0) {
      throw new InvalidIdentityTokenError();
    }

    let claims: DecodedIdToken;
    try {
      claims = await this.verifyFirebaseIdToken(token, this.checkRevoked);
    } catch (error) {
      if (INVALID_TOKEN_ERROR_CODES.has(firebaseAuthErrorCode(error) ?? "")) {
        throw new InvalidIdentityTokenError();
      }
      // Preserve transient IAM/network/service failures so callers can return
      // a server error rather than misreporting an infrastructure outage as 401.
      throw error;
    }

    if (
      typeof claims.uid !== "string" ||
      claims.uid.trim().length === 0 ||
      typeof claims.sub !== "string" ||
      claims.sub !== claims.uid ||
      typeof claims.iss !== "string" ||
      claims.iss.trim().length === 0
    ) {
      throw new InvalidIdentityTokenError();
    }

    const identity: VerifiedIdentity = {
      provider: IDENTITY_PROVIDER,
      issuer: claims.iss,
      subject: claims.sub,
      emailVerified: claims.email_verified === true,
    };

    if (typeof claims.email === "string" && claims.email.length > 0) {
      Object.assign(identity, {email: claims.email});
    }
    if (
      typeof claims.phone_number === "string" &&
      claims.phone_number.length > 0
    ) {
      Object.assign(identity, {phoneNumber: claims.phone_number});
    }

    return identity;
  }
}
