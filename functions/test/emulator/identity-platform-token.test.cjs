const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");
const {test} = require("node:test");
const {initializeApp, getApps} = require("firebase-admin/app");
const {getAuth} = require("firebase-admin/auth");

const {
  GoogleIdentityPlatformTokenVerifier,
} = require("../../lib/auth/identityTokenVerifier");
const {
  authenticateBearerAuthorizationHeader,
} = require("../../lib/auth/bearerAuthentication");

const emulatorHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;

test(
  "Firebase Admin verifies an Auth Emulator ID token through the GIP adapter",
  {skip: !emulatorHost},
  async () => {
    assert.match(
      emulatorHost,
      /^(127\.0\.0\.1|localhost|\[::1\]):[0-9]+$/,
      "Authentication emulator must be a local loopback endpoint"
    );

    const projectId = "demo-estatia-ci";
    const app = getApps().find((candidate) =>
      candidate.options.projectId === projectId
    ) ?? initializeApp({projectId});
    const endpoint = "http://" + emulatorHost +
      "/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake-api-key";
    const email = "identity-" + randomUUID() + "@example.test";
    const password = "Emulator-Only-" + randomUUID();
    let idToken;
    let localId;

    const signUpResponse = await fetch(endpoint, {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({
        email,
        password,
        returnSecureToken: true,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const signUpBody = await signUpResponse.json();

    assert.equal(
      signUpResponse.status,
      200,
      "Auth Emulator sign-up failed: " + JSON.stringify(signUpBody)
    );
    idToken = signUpBody.idToken;
    localId = signUpBody.localId;
    assert.equal(typeof idToken, "string");
    assert.equal(typeof localId, "string");

    try {
      const verifier = new GoogleIdentityPlatformTokenVerifier({
        checkRevoked: true,
      });
      const identity = await verifier.verifyIdToken(idToken);
      assert.equal(identity.provider, "google-identity-platform");
      assert.equal(identity.subject, localId);
      assert.equal(
        identity.issuer,
        "https://securetoken.google.com/" + projectId
      );

      const principal = await authenticateBearerAuthorizationHeader(
        "Bearer " + idToken,
        verifier
      );
      assert.equal(principal.userId, localId);
    } finally {
      await fetch(
        "http://" + emulatorHost +
        "/identitytoolkit.googleapis.com/v1/accounts:delete?key=fake-api-key",
        {
          method: "POST",
          headers: {"Content-Type": "application/json"},
          body: JSON.stringify({idToken}),
          signal: AbortSignal.timeout(15_000),
        }
      );
      // Keep the initialized Admin app alive for other emulator test modules.
      void app;
    }
  }
);
