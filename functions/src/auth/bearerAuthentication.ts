import {
  InvalidIdentityTokenError,
  type IdentityTokenVerifier,
  type VerifiedIdentity,
} from "./identityTokenVerifier";

/** Maximum accepted Authorization bearer credential size (16 KiB). */
const MAX_BEARER_TOKEN_LENGTH = 16 * 1024;

/** Transport-neutral application principal used by protected API handlers. */
export interface AuthenticatedPrincipal {
  /** Stable Estatia account identifier, not an email address. */
  readonly userId: string;
  /** Verified external identity that authenticated this request. */
  readonly identity: VerifiedIdentity;
}

/**
 * Maps a verified external identity to an internal Estatia account.
 * A future OIDC provider can replace the current Firebase UID mapping with a
 * persistent (issuer, subject) identity-link lookup without changing handlers.
 */
export interface IdentityAccountResolver {
  /**
   * Resolves the internal account associated with an external identity.
   * @param identity Verified external identity.
   * @return Stable internal Estatia account ID.
   */
  resolveUserId(identity: VerifiedIdentity): Promise<string>;
}

/**
 * Compatibility resolver for existing Firebase-keyed user documents.
 *
 * Current users and public profiles are keyed by Firebase UID. This bridge
 * preserves that data model; it deliberately does not use email as a key.
 */
export class FirebaseUidIdentityAccountResolver
implements IdentityAccountResolver {
  /**
   * Resolves the existing Firebase UID-backed account.
   * @param identity Verified external identity.
   * @return Existing Firebase UID used as the current internal account ID.
   */
  async resolveUserId(identity: VerifiedIdentity): Promise<string> {
    return identity.subject;
  }
}

/** A transport-neutral authentication failure suitable for HTTP 401 mapping. */
export class AuthenticationRequiredError extends Error {
  readonly statusCode = 401;
  readonly code = "unauthenticated";

  /** Creates a generic failure message that reveals no token-validation detail. */
  constructor() {
    super("A valid bearer token is required.");
    this.name = "AuthenticationRequiredError";
  }
}

/**
 * Extracts exactly one bearer token from an Authorization header.
 * @param authorizationHeader Raw Authorization header.
 * @return Bearer credential or undefined when malformed/missing.
 */
export function extractBearerToken(
  authorizationHeader: string | string[] | undefined
): string | undefined {
  if (typeof authorizationHeader !== "string") {
    return undefined;
  }

  const match = /^Bearer[ \t]+([^\s,]+)$/i.exec(
    authorizationHeader.trim()
  );
  if (!match || match[1].length > MAX_BEARER_TOKEN_LENGTH) {
    return undefined;
  }

  return match[1];
}

/**
 * Authenticates an HTTP Authorization header and resolves an Estatia account.
 *
 * Provider token verification and account mapping are separate dependencies.
 * API handlers consume only the resulting principal and must still perform
 * resource-level authorization and read roles from server-owned records.
 *
 * @param authorizationHeader Incoming Authorization header.
 * @param verifier Selected identity-provider token verifier.
 * @param accountResolver Internal account mapping adapter.
 * @return Verified Estatia principal.
 */
export async function authenticateBearerAuthorizationHeader(
  authorizationHeader: string | string[] | undefined,
  verifier: IdentityTokenVerifier,
  accountResolver: IdentityAccountResolver =
    new FirebaseUidIdentityAccountResolver()
): Promise<AuthenticatedPrincipal> {
  const token = extractBearerToken(authorizationHeader);
  if (!token) {
    throw new AuthenticationRequiredError();
  }

  let identity: VerifiedIdentity;
  try {
    identity = await verifier.verifyIdToken(token);
  } catch (error) {
    if (error instanceof InvalidIdentityTokenError) {
      throw new AuthenticationRequiredError();
    }
    throw error;
  }

  const userId = await accountResolver.resolveUserId(identity);
  if (typeof userId !== "string" || userId.trim().length === 0) {
    throw new Error("Identity account resolution returned an invalid user ID.");
  }

  return {userId, identity};
}
