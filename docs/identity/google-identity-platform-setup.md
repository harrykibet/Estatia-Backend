# Google Identity Platform setup for Estatia

This guide describes the console and client configuration needed to activate the accepted initial identity architecture. It does not authorize production changes. Perform setup in a dedicated development project first and record the project ID and app identifiers in the environment's approved configuration.

## 1. Enable Identity Platform

1. Select the intended GCP/Firebase project.
2. Enable Identity Platform for that project.
3. Confirm that the Firebase project used by iOS, Android, web, and the backend is the same project for the environment.
4. Keep separate development, staging, and production project configuration. Do not copy production credentials into local development or CI.

## 2. Configure Sign in with Apple for iOS

1. In the Apple Developer account, enable the Sign in with Apple capability for the Estatia iOS App ID.
2. In the Google Cloud console, open Identity Platform > Identity Providers and add Apple.
3. Choose the iOS platform and enter the exact Estatia iOS Bundle ID.
4. Add only the required authorized domains for the environment.
5. Save the provider and verify the configuration against the official Identity Platform iOS guide.
6. In the iOS app, use the Firebase Authentication-compatible SDK with the Apple provider. Complete the Apple sign-in flow and obtain the Firebase Authentication ID token from the resulting signed-in user.

If Estatia sends email through Apple's private relay, configure the relay service as required by Apple and Identity Platform. Treat a private relay email as an optional contact address, not a permanent account identifier. Obtain the consent required before linking anonymized Apple identity data to other personally identifying credentials.

Official guide: https://docs.cloud.google.com/identity-platform/docs/ios/apple

## 3. Configure Android and web providers

Enable only the sign-in methods that are part of the product's reviewed user experience. Google sign-in is optional; it is not required for every user. Email/password and phone authentication can be enabled independently. Keep the provider list consistent with the methods implemented and tested by each client.

## 4. Client-to-API token exchange

There is no custom token exchange endpoint in this design.

1. The client completes sign-in through the GIP-compatible Firebase Authentication SDK.
2. The SDK obtains or refreshes the Firebase Authentication ID token for the authenticated user.
3. The client sends that ID token to the Estatia API using the Authorization: Bearer header over HTTPS.
4. The backend verifies it using Firebase Admin Authentication.
5. The backend derives the authenticated identity from verified claims; it ignores any client-supplied UID, account ID, role, verification status, or ownership claim.

Do not send a Google OAuth access token, Firebase custom token, Apple authorization code, or raw Apple identity token to Estatia API routes.

## 5. Backend configuration

The backend must initialize Firebase Admin against the correct Firebase project. On supported Google Cloud runtimes, use the workload's attached service identity/Application Default Credentials and restrict its IAM permissions. The configured project ID must match the ID token's audience and issuer. Do not bundle service-account keys into app binaries, commit service-account JSON, or expose private credentials to clients.

Use the default token verification policy for ordinary requests. Enable revocation checks for operations whose risk justifies the additional call to the Authentication service. Never log Authorization headers or token payloads.

## 6. Local and CI verification

Use the Authentication Emulator for automated tests. Emulator-issued tokens are for local/emulator testing only and must never be accepted by a production project or service. The backend emulator test uses the reserved demo-estatia-ci project and a loopback Auth Emulator endpoint.

Before enabling a provider in production, verify Apple sign-in, account linking, cancellation, private-relay email handling, sign-out, token refresh, disabled-user behavior, account recovery, and cross-device account consistency on the actual client platforms.

## Current status

The backend code provides the token-verification and account-mapping boundary. This repository change does not enable GIP in a cloud project, configure Apple Developer credentials, implement new iOS/Android/web sign-in screens, or deploy any production service.
