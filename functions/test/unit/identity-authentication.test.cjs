const assert = require("node:assert/strict");
const {describe, it} = require("node:test");

const {
  AuthenticationRequiredError,
  FirebaseUidIdentityAccountResolver,
  authenticateBearerAuthorizationHeader,
  extractBearerToken,
} = require("../../lib/auth/bearerAuthentication");
const {
  GoogleIdentityPlatformTokenVerifier,
  InvalidIdentityTokenError,
} = require("../../lib/auth/identityTokenVerifier");

const claims = {
  uid: "firebase-user-123",
  sub: "firebase-user-123",
  iss: "https://securetoken.google.com/demo-estatia-ci",
  aud: "demo-estatia-ci",
  email: "user@privaterelay.appleid.com",
  email_verified: true,
};

describe("Google Identity Platform token verifier", () => {
  it("verifies through Firebase Admin and normalizes provider claims", async () => {
    let receivedToken;
    let receivedCheckRevoked;
    const verifier = new GoogleIdentityPlatformTokenVerifier({
      checkRevoked: true,
      verifyIdToken: async (token, checkRevoked) => {
        receivedToken = token;
        receivedCheckRevoked = checkRevoked;
        return claims;
      },
    });

    const identity = await verifier.verifyIdToken("signed-id-token");

    assert.equal(receivedToken, "signed-id-token");
    assert.equal(receivedCheckRevoked, true);
    assert.equal(identity.provider, "google-identity-platform");
    assert.equal(identity.issuer, claims.iss);
    assert.equal(identity.subject, claims.uid);
    assert.equal(identity.email, claims.email);
    assert.equal(identity.emailVerified, true);
  });

  it("does not pay the revocation-check round trip by default", async () => {
    let receivedCheckRevoked;
    const verifier = new GoogleIdentityPlatformTokenVerifier({
      verifyIdToken: async (_token, checkRevoked) => {
        receivedCheckRevoked = checkRevoked;
        return claims;
      },
    });

    await verifier.verifyIdToken("signed-id-token");
    assert.equal(receivedCheckRevoked, false);
  });

  it("rejects missing or inconsistent Firebase identity claims", async () => {
    const missingIssuer = new GoogleIdentityPlatformTokenVerifier({
      verifyIdToken: async () => ({
        ...claims,
        iss: "",
      }),
    });
    const mismatchedSubject = new GoogleIdentityPlatformTokenVerifier({
      verifyIdToken: async () => ({
        ...claims,
        sub: "different-user",
      }),
    });

    await assert.rejects(
      missingIssuer.verifyIdToken("token"),
      InvalidIdentityTokenError
    );
    await assert.rejects(
      mismatchedSubject.verifyIdToken("token"),
      InvalidIdentityTokenError
    );
  });

  it("normalizes invalid, expired, revoked, and disabled-token errors", async () => {
    const verifier = new GoogleIdentityPlatformTokenVerifier({
      verifyIdToken: async () => {
        const error = new Error("provider details must not reach clients");
        error.code = "auth/id-token-expired";
        throw error;
      },
    });

    await assert.rejects(
      verifier.verifyIdToken("expired-token"),
      InvalidIdentityTokenError
    );
  });

  it("preserves infrastructure errors instead of converting them to 401", async () => {
    const verifier = new GoogleIdentityPlatformTokenVerifier({
      verifyIdToken: async () => {
        const error = new Error("Auth service unavailable");
        error.code = "auth/internal-error";
        throw error;
      },
    });

    await assert.rejects(
      verifier.verifyIdToken("token"),
      /Auth service unavailable/
    );
  });
});

describe("bearer authentication boundary", () => {
  it("accepts one bearer credential and rejects ambiguous headers", () => {
    assert.equal(extractBearerToken("Bearer abc.def.ghi"), "abc.def.ghi");
    assert.equal(extractBearerToken("bearer abc.def.ghi"), "abc.def.ghi");
    assert.equal(extractBearerToken(undefined), undefined);
    assert.equal(extractBearerToken("Basic abc"), undefined);
    assert.equal(extractBearerToken("Bearer one two"), undefined);
    assert.equal(extractBearerToken("Bearer one, Bearer two"), undefined);
    assert.equal(extractBearerToken(["Bearer abc"]), undefined);
  });

  it("returns an internal account ID and never uses email as identity", async () => {
    const verifier = {
      verifyIdToken: async () => ({
        provider: "google-identity-platform",
        issuer: claims.iss,
        subject: claims.uid,
        email: claims.email,
        emailVerified: true,
      }),
    };

    const principal = await authenticateBearerAuthorizationHeader(
      "Bearer signed-id-token",
      verifier,
      new FirebaseUidIdentityAccountResolver()
    );

    assert.equal(principal.userId, claims.uid);
    assert.equal(principal.identity.subject, claims.uid);
    assert.equal(principal.identity.email, claims.email);
    assert.notEqual(principal.userId, claims.email);
  });

  it("rejects missing and invalid credentials with a generic 401 error", async () => {
    let calls = 0;
    const verifier = {
      verifyIdToken: async () => {
        calls += 1;
        throw new InvalidIdentityTokenError();
      },
    };

    await assert.rejects(
      authenticateBearerAuthorizationHeader(undefined, verifier),
      AuthenticationRequiredError
    );
    await assert.rejects(
      authenticateBearerAuthorizationHeader("Bearer bad-token", verifier),
      (error) => {
        assert.ok(error instanceof AuthenticationRequiredError);
        assert.equal(error.statusCode, 401);
        assert.equal(error.code, "unauthenticated");
        assert.doesNotMatch(error.message, /expired|revoked|signature|issuer/i);
        return true;
      }
    );
    assert.equal(calls, 1);
  });

  it("allows transient verifier errors to propagate as server failures", async () => {
    const verifier = {
      verifyIdToken: async () => {
        throw new Error("temporary auth dependency outage");
      },
    };

    await assert.rejects(
      authenticateBearerAuthorizationHeader("Bearer token", verifier),
      /temporary auth dependency outage/
    );
  });
});
