# ADR-0001: Google Cloud as Estatia's Primary Cloud Platform

- **Status:** Accepted
- **Date:** 2026-12-12
- **Decision owners:** Estatia engineering
- **Scope:** Primary cloud provider, first deployment model, regional starting point, and client/server integration boundaries.
- **Does not authorize:** Production cloud provisioning, production data migration, Firebase project deletion, or client releases.

## 1. Context

Estatia has three first-party clients (Android, iOS, and web) and a server-side backend. The intended architecture is for Estatia to own application identity, authorization, business rules, API contracts, and authoritative application data, while cloud services supply managed infrastructure capabilities.

The repository audit found the following current state:

| Repository | Observed state |
| --- | --- |
| [Estatia-Backend](https://github.com/harrykibet/Estatia-Backend) | TypeScript/Node.js 24 on Firebase Cloud Functions 2nd generation, Firebase Admin SDK, Firestore, and Google Cloud Secret Manager. The README and [backend engineering baseline](./backend-engineering-baseline.md) describe an incremental modular-monolith target and explicitly state that current modules include scaffolding and incomplete workflows. |
| [Estatia-Android](https://github.com/harrykibet/Estatia-Android) | Production dependency injection binds Firebase Auth, Firestore, Firebase Functions, Firebase Analytics/Crashlytics, Remote Config, and Firebase-backed data sources. AWS Amplify adapters are present but documented by the network module as legacy and not active production bindings. The root README's AWS Amplify technology list conflicts with the more specific network-module documentation and production DI wiring. |
| [Estatia-IOS](https://github.com/harrykibet/Estatia-IOS) | CoreNetwork and CoreAnalytics depend on Firebase SDK products. The app container wires Firebase authentication and a Firestore-backed home source. A REST authentication data source and an APIClient abstraction exist, but the inspected app container does not wire them as the active authentication path; its default API client is a no-op. Several other features currently use no-op data sources. |
| [Estatia-Web](https://github.com/harrykibet/Estatia-Web) | React/Vite client depends on the Firebase web SDK. `src/lib/firebase.js` initializes Firebase Authentication and Firestore using the same `firestore-72e4c` project selected by the backend's `.firebaserc`. Firebase Hosting is configured in `firebase.json`. The config values are public client configuration, not server credentials; provider-side restrictions still need review. |

The backend README records incomplete workflows and existing blockers, including the legacy Secret Manager callable boundary, Firestore/Storage authorization policy, and the M-Pesa payment lifecycle. The backend has no reviewed production deployment workflow by design. These issues remain release gates regardless of the cloud migration.

Firebase is not rejected because it cannot scale. The reason for this decision is to make the Estatia backend—not a client-facing Firebase product surface—the permanent authority for business behavior, access control, data ownership, and provider orchestration.

## 2. Decision

### 2.1 Primary cloud

**Google Cloud is the primary infrastructure provider for Estatia.**

Estatia will use one primary cloud for application compute, managed relational data, object storage, event delivery, secrets, encryption, networking, and operational telemetry. AWS is not being added as a second primary cloud. External providers remain permitted where they supply a product capability that should not be reimplemented (for example, mobile-money payment rails, Apple Push Notification service, or transactional email).

Cloud-provider selection is not permission to couple domain code to Google SDKs. Cloud products must be accessed through infrastructure adapters behind Estatia-owned application interfaces.

### 2.2 Initial region

Use **`africa-south1` (Johannesburg)** as the first regional deployment candidate, subject to pre-production latency, service-availability, data-residency, cost, and disaster-recovery validation.

Current Google Cloud documentation lists the region for Cloud Run, Cloud SQL for PostgreSQL, and Memorystore for Redis. Media CDN lists a Mombasa, Kenya point of presence as well as Johannesburg. A nearby CDN point of presence improves the potential delivery path for media, but does not prove end-to-end latency for every Kenyan ISP or mobile network.

Do not assume every Google Cloud product is available in `africa-south1`. In particular, the current Transcoder API location list does **not** include Johannesburg or another African region. The initial media-processing design must therefore be validated separately; a containerized worker (for example, a Cloud Run Job using a reviewed FFmpeg build) is a candidate for regional processing, not an unconditional choice.

Relevant provider documentation:
- [Cloud Run locations](https://cloud.google.com/run/docs/locations)
- [Cloud SQL for PostgreSQL region availability](https://cloud.google.com/sql/docs/postgres/region-availability-overview)
- [Memorystore for Redis regions](https://cloud.google.com/memorystore/docs/redis/regions)
- [Media CDN cache locations](https://cloud.google.com/media-cdn/docs/locations)
- [Transcoder API locations](https://cloud.google.com/transcoder/docs/locations)

### 2.3 Initial application runtime

The backend will evolve from Firebase Functions into a **containerized modular monolith** with explicit domain, application, infrastructure, and transport boundaries.

Use **Cloud Run** as the initial container runtime for the versioned HTTPS API and suitable stateless/background workloads. Use Cloud Run Jobs or separately deployed worker services for bounded asynchronous work where appropriate. Use Pub/Sub or Cloud Tasks only when the workflow genuinely needs asynchronous delivery, fan-out, retries, or scheduled execution.

**Do not provision GKE as the first migration step.** Revisit GKE when measured requirements justify cluster-level capabilities, such as persistent high-throughput worker pools, custom scheduling, specialized node pools, service-mesh/sidecar requirements, daemon-level agents, or operational controls that Cloud Run cannot satisfy economically or technically. A GKE adoption must have its own capacity, availability, security, and cost design.

This is a deliberate refinement of the earlier GKE-first target: the current backend is still an incomplete Functions-based modular monolith, and its own engineering baseline says not to introduce Kubernetes solely to match a future-state diagram.

### 2.4 Data and infrastructure service direction

| Capability | Direction | Boundary |
| --- | --- | --- |
| Authoritative application database | Cloud SQL for PostgreSQL | Only backend services access the database. Clients use versioned Estatia APIs. |
| Object storage | Cloud Storage | Backend authorizes uploads and creates narrowly scoped, short-lived signed upload/download capabilities. Clients transfer file bytes directly when appropriate. |
| Media delivery | Media CDN or Cloud CDN, selected by workload | Clients receive Estatia-owned media URLs; CDN delivery does not grant authority to mutate media metadata or application records. |
| Event delivery | Pub/Sub | Backend publishes validated domain events; consumers are idempotent and do not trust client-supplied event claims. |
| Task execution | Cloud Tasks and/or Cloud Run Jobs | Use for bounded retryable work and batch processing; select per workflow rather than adding both by default. |
| Cache | Memorystore for Redis, when justified | Cache is not authoritative storage. Cache invalidation and consistency remain application responsibilities. |
| Analytics warehouse | BigQuery, in a later phase | Do not make it a transactional application database. |
| Secrets and encryption | Secret Manager and Cloud KMS | Runtime identities receive least-privilege access; secrets are never returned to clients. |
| Observability | Cloud Logging, Monitoring, Trace and Error Reporting | Structured logs, correlation IDs, metrics, traces, alerting, and retention policies are established before production launch. |
| Container artifacts | Artifact Registry | CI publishes immutable image digests; deployment promotes verified artifacts. |

PostgreSQL becomes the intended source of truth for application data. Firestore remains in place during a controlled migration until each data domain has a verified replacement, data reconciliation, client cutover, rollback plan, and retention decision. No blind database or document-model rewrite is authorized by this ADR.

### 2.5 Client/server boundary

The default client connection is the Estatia API. Direct client connections to a provider are allowed only for deliberately approved flows:

1. Interactive sign-in with an identity provider, followed by backend token verification and Estatia session/account authorization.
2. Direct media upload to Cloud Storage using a narrowly scoped, short-lived signed URL, and media download through the configured CDN or access-controlled delivery URL.
3. Push-notification registration and reception (FCM on Android; APNs/FCM delivery as appropriate on iOS), while notification decisions and send credentials remain server-side.
4. Client crash reporting and explicitly approved client telemetry.
5. Platform SDKs such as Maps when the feature requires them, with provider keys restricted to the relevant app identity, domain, API, and quota.

Clients must not connect directly to PostgreSQL, Redis, internal workers, Pub/Sub, Secret Manager, or privileged cloud APIs. Clients must not use Firestore as a parallel writable source of truth after the relevant domain has migrated to the Estatia API.

The backend is the **application control plane**, not a holder of unrestricted cloud-administrator credentials. Cloud infrastructure is provisioned and changed by separately authorized Terraform/OpenTofu and CI/CD identities. Runtime service identities have only the permissions required for their deployed workload.

### 2.6 Firebase disposition

Firebase products are evaluated individually; the migration is not an instruction to remove every Firebase-branded SDK.

| Existing Firebase capability | Target treatment |
| --- | --- |
| Cloud Functions | Replace application functions with the Estatia HTTP API and separately deployed background workers on the chosen GCP runtime. |
| Firestore | Migrate authoritative application data domain by domain to Cloud SQL/PostgreSQL; clients stop performing direct application-data reads/writes after each cutover. |
| Firebase Storage | Move object ownership to Cloud Storage with backend-issued signed upload/download access and CDN delivery. |
| Firebase Authentication | Keep as a temporary compatibility provider during migration. Evaluate Google Cloud Identity Platform versus a provider-neutral OIDC design in a separate identity ADR. Identity Platform is an enterprise CIAM option but is an evolution of Firebase Authentication and retains Firebase-branded SDK compatibility; it is not equivalent to eliminating all Firebase SDK dependencies. |
| Firebase Cloud Messaging | May remain as the Android push delivery service. The backend owns notification decisions and server credentials; clients register and receive. iOS push still follows APNs delivery requirements. |
| Remote Config | Replace business-critical and security-sensitive decisions with backend-owned policy. Non-secret presentation configuration may be served through a narrow, cacheable Estatia configuration endpoint. |
| Analytics / Crashlytics / Performance | May remain temporarily as client telemetry while data-governance, cost, retention, and observability requirements are assessed. Backend telemetry is centralized in Google Cloud operations services. |

No client credential, Firebase Admin credential, service-account key, payment secret, or cloud-administrator credential may be embedded in an application bundle.

## 3. Alternatives considered

### AWS as primary cloud

AWS is technically capable and remains a valid alternative. Android contains legacy Amplify/Cognito/S3/AppSync adapters, but the audited production graph explicitly binds Firebase rather than AWS. Choosing AWS would therefore not remove the need to migrate clients away from direct backend-provider coupling. GCP is preferred for this project because the current backend already uses Google Cloud Secret Manager, the existing project is on Google infrastructure, the platform uses Google identity/maps services, and the Johannesburg region plus Mombasa Media CDN point of presence are useful for the initial East African deployment hypothesis.

### Firebase-first client architecture

Rejected as the target architecture—not because it cannot scale, but because direct client access to multiple backend data/services makes business authorization, data ownership, portability, and cross-platform API consistency harder to centralize.

### Multi-cloud active-active architecture

Rejected for the initial platform. It would add identity, networking, data replication, observability, deployment, and incident-response complexity before there is a measured availability or geographic requirement that justifies it.

### GKE from day one

Deferred. GKE remains available as a future compute platform, but the current backend does not yet demonstrate a need for cluster-level orchestration. Cloud Run provides a container deployment path in the selected regional candidate while the modular monolith and API contracts mature.

## 4. Consequences

### Positive

- Android, iOS, and web share one Estatia-owned API and consistent authorization model.
- Business rules, persistence, and privileged workflows are centralized.
- Infrastructure services can be replaced behind backend-owned adapters without changing domain behavior.
- Media bytes can be transferred and delivered without proxying every byte through application API instances.
- The architecture has a path from a modular monolith to separately scaled workers and, if justified, GKE workloads.

### Costs and responsibilities

- Estatia must implement and operate API authentication, resource authorization, validation, rate limiting, idempotency, audit trails, migrations, backups, restore tests, incident response, and service-level objectives.
- Moving from Firestore to PostgreSQL requires explicit relational modeling, query/index design, transaction analysis, and migration/reconciliation tools.
- Provider-specific availability, limits, quotas, pricing, data location, and network egress must be verified for each selected service.
- A single-primary-cloud choice reduces operational complexity but increases concentration risk; backup/export, disaster recovery, and an exit strategy are still required.

## 5. Migration sequence and acceptance gates

1. **Contract and inventory:** Publish versioned API contracts for authentication/session, profiles, properties/feed, interactions, payments, media, and notifications. Inventory every direct Firebase call, callable function, collection, storage path, security rule, and client dependency across all three clients.
2. **Backend foundation:** Establish environment separation (development, staging, production), container build, Cloud Run deployment design, configuration/secrets, workload identity, structured telemetry, health checks, and deployment rollback. Keep application code provider-neutral outside infrastructure adapters.
3. **Data and media:** Define the PostgreSQL schema and migrations; build Firestore export, import, reconciliation, dual-read/controlled cutover, and rollback plans where needed. Implement signed Cloud Storage upload/download and CDN delivery.
4. **Client migration:** Implement the same API contracts in Android, iOS, and web; migrate feature slices rather than switching every feature simultaneously. Preserve temporary compatibility paths only with explicit removal criteria.
5. **Operational readiness:** Verify backups and restores, RPO/RTO, alerting, quotas, budget alerts, security review, rate limits, load tests, Kenyan mobile-network latency, and failure-mode behavior before production cutover.
6. **Scale evaluation:** Review real traffic, latency, concurrency, worker duration, queue depth, cost, and operational burden before deciding whether to introduce GKE, additional regions, or specialized data services.

Production provisioning and data cutover require separate reviewed changes and are not authorized by this architecture decision alone.

## 6. Open decisions

The following require separate decisions or validated design work:

- Identity: Identity Platform versus another OIDC/CIAM provider and Estatia session/token lifecycle.
- PostgreSQL schema, ownership model, tenancy boundaries, and Firestore migration strategy.
- Media privacy classes, upload constraints, transcoding location, and CDN signed-delivery policy.
- Event contracts, delivery guarantees, idempotency, and queue retention.
- Regional disaster-recovery location, RPO/RTO, and cross-region data handling.
- Client analytics/crash telemetry provider and data-retention policy.
- GCP organization/project layout, billing controls, quotas, and environment isolation.

## 7. Revisit conditions

Revisit this ADR if service availability in the selected region changes materially, Kenya latency measurements fail the product SLO, data-residency obligations require another region, a workload requires GKE-specific capabilities, or cost/availability evidence supports another primary provider.

---

## Repository evidence reviewed

- Android: `core/network/README.md`, `ProdDataSourcesModule.kt`, `FirebaseAuthService.kt`, `FirestoreUsers.kt`, and `IAuthRemoteDataSource.kt`.
- iOS: `AppDIContainer.swift`, `AuthFirebaseRemoteDataSource.swift`, `AuthRestRemoteDataSource.swift`, `AuthRemoteDataSource.swift`, and the CoreNetwork/CoreAnalytics package manifests.
- Backend: `README.md`, `docs/architecture/backend-engineering-baseline.md`, `functions/package.json`, `firebase.json`, `functions/src/index.ts`, and the auth/properties/notifications module entry points.
- Web: `README.md`, `package.json`, `src/lib/firebase.js`, and `firebase.json`.
