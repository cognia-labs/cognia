export type SiteProvider = "cloudflare"

export type SiteLifecycle = "active" | "taken-down" | "deleting" | "deleted"

/**
 * Where a Site's privileged work runs.
 *
 * Intentionally a one-member union today. ADR-0084 makes the execution target
 * explicit precisely so credentials cannot be silently forwarded by the
 * process-wide remote-host transport, and the machinery for more than one
 * target is already load-bearing: `executionTargetKey` indexes
 * `siteOperations`, and recovery takes over interrupted work per target rather
 * than per Site. A remote target is a credential-locality decision, not a type
 * change, so this stays one member until that decision is made — and
 * `types/sites.test.ts` pins it so widening the union is deliberate.
 *
 * The `new-site-dialog` labels this inert rather than hiding it, so the seam is
 * visible where the choice would be made.
 */
export type SiteExecutionTarget = { kind: "local" }

export interface SiteAuthoringPolicy {
  ownerAccountId: string
  editorAccountIds: string[]
  deployerAccountIds: string[]
}

export type SiteVisitorPolicy =
  | { mode: "private" }
  | { mode: "identities"; emails: string[] }
  | { mode: "domains"; domains: string[] }
  | { mode: "organization"; organizationId: string }
  | { mode: "public" }

export interface CloudflareSiteProviderConfig {
  accountId: string
  workerName: string
  zoneId?: string
  accessTeamName?: string
}

/**
 * What this host knows about the Site's provider credential.
 *
 * Never any part of the token. The console previously had no way to ask "is a
 * credential configured here", so the connect step derived its state from
 * whether a provider resource existed — and a Site with a verified token but
 * nothing provisioned yet read as "not started".
 *
 * `executionTargetKey` is load-bearing: the token lives in this machine's
 * keyring, so a state recorded on another host must not read as configured
 * here.
 */
export interface SiteProviderTokenState {
  executionTargetKey: string
  status: "verified" | "rejected"
  verifiedAt?: number
  lastFailureAt?: number
}

/**
 * Every way into the Worker, as it stood before a takedown closed any of them.
 *
 * Written once, before the first provider write. Restore used to read what the
 * takedown had left in the ledger, so a takedown that was retried after closing
 * `workers.dev` recorded "it was off" and restore brought the Site back with
 * its only entry shut.
 */
export interface SiteClosedEntries {
  takenAt: number
  workersDev: { enabled: boolean; previewsEnabled: boolean }
  domains: Array<{ hostname: string; zoneId: string; ownership: SiteResourceOwnership }>
  routes: Array<{ zoneId: string; pattern: string; ownership: SiteResourceOwnership }>
}

export interface SiteProjectRow {
  id: string
  name: string
  projectId: string
  sourceRoot: string
  sourceSubpath: string
  executionTarget: SiteExecutionTarget
  executionTargetKey: string
  provider: SiteProvider
  providerConfig: CloudflareSiteProviderConfig
  authoringPolicy: SiteAuthoringPolicy
  visitorPolicy: SiteVisitorPolicy
  /** Set by `saveProviderToken` and by a rejected provider call. Non-indexed. */
  providerTokenState?: SiteProviderTokenState
  /** What a takedown closed and restore must reopen. Absent while the Site serves. */
  closedEntries?: SiteClosedEntries
  lifecycle: SiteLifecycle
  createdAt: number
  updatedAt: number
}

/**
 * What to do with one secret when saving an environment revision.
 *
 * `saveEnvironment` replaces the whole variable set and rebuilt `secretRefs`
 * from only the newly typed secrets, while the editor could never seed itself
 * with values it cannot read back from the keyring. So changing a single
 * variable silently dropped every configured secret from the new revision, and
 * the deployed worker lost them on the next publish. Carrying a reference
 * forward is safe: `credentialId` is revision-scoped and old keyring entries
 * are never deleted, so an earlier revision stays redeployable too.
 */
export type SiteSecretEdit =
  /**
   * Reuse a stored reference verbatim. `credentialId` names the exact value the
   * editor was showing: keeping "whatever the newest revision has" silently
   * swapped the value when another window saved in between.
   */
  | { key: string; action: "keep"; credentialId: string }
  /** Store a new value under a new revision-scoped credential id. */
  | { key: string; action: "set"; value: string }
  /** Drop the key from the new revision. The old keyring entry stays. */
  | { key: string; action: "remove" }

export interface SiteSecretReference {
  key: string
  credentialId: string
  revision: string
}

export interface SiteEnvironmentRevisionRow {
  id: string
  siteId: string
  sequence: number
  variables: Record<string, string>
  secretRefs: SiteSecretReference[]
  createdAt: number
}

export interface SiteSourceSnapshot {
  commitSha: string
  dirty: boolean
  lockfileDigest: string
  /** Repository-relative path of the lockfile the digest is of. Absent when none was found. */
  lockfilePath?: string
  inputDigest: string
}

export interface SiteBindingSnapshot {
  /**
   * Narrowed to what the stack can actually produce.
   *
   * This union previously also listed `kv`, `service`, and
   * `analytics-engine`. None of them was reachable: `parseSiteHostingManifest`
   * rejects any other kind, `provisionBindings` has no branch for them, and
   * `SiteResourceKind` has no matching resource — so no stored row could ever
   * contain one. `manifest.test.ts` pins the two sets equal, so adding KV means
   * changing both together rather than leaving the type claiming a capability
   * that does not exist.
   */
  kind: "d1" | "r2"
  /** The variable the Worker reads (`env.DB`). Says nothing about which resource it is. */
  name: string
  /**
   * The database or bucket behind it, by provider name.
   *
   * Matching on the variable alone kept a version on the old database after the
   * manifest pointed the same variable at a new one.
   */
  resourceName: string
  /** Set for an adopted or shared resource, which the manifest names by id. */
  resourceId?: string
}

/** What Cloudflare answers for a path that matches no uploaded asset. */
export type SiteAssetNotFoundHandling = "404-page" | "single-page-application"

export interface SiteBuildSnapshot {
  command: string
  runtime: string
  packageManager: string
  compatibilityDate: string
  compatibilityFlags: string[]
  /**
   * Cloudflare route patterns (`example.com/api/*`) this version publishes on,
   * from `cloudflare.routes` in the hosting manifest. Empty means the Worker is
   * reachable only on its `workers.dev` name and any attached custom domains.
   */
  routes: string[]
  bindings: SiteBindingSnapshot[]
  /** From `cloudflare.notFoundHandling`. Absent means a plain 404. */
  notFoundHandling?: SiteAssetNotFoundHandling
  /**
   * Network hosts the install and build phases were allowed to reach.
   *
   * Part of the build's provenance, not decoration: two versions built from the
   * same commit with different network allowances are not the same build. Absent
   * on versions written before this was recorded.
   */
  installNetworkHosts?: string[]
  buildNetworkHosts?: string[]
  /**
   * The toolchain the confined build actually ran, as `node --version` and
   * `<package manager> --version` reported it inside the sandbox.
   *
   * `runtime` and `packageManager` above are what was asked for; nothing used
   * to check them, so a version could say `node@24` after a build on Node 20.
   * A build whose measured major differs from the request now fails.
   */
  toolchain?: { runtime: string; packageManager: string }
}

export type SiteVersionStatus = "building" | "ready" | "failed"

export interface SiteVersionRow {
  id: string
  siteId: string
  sequence: number
  status: SiteVersionStatus
  environmentRevisionId: string
  source: SiteSourceSnapshot
  build: SiteBuildSnapshot
  artifactDigest?: string
  /**
   * Byte size of the archive at {@link artifactDigest}, denormalized at
   * completion.
   *
   * The size and file count live on the `siteArtifacts` row next to the archive
   * bytes, and Dexie has no column projection — reading that row structured-
   * clones the whole zip. The versions tab was pulling megabytes per version to
   * render two integers. Absent on rows written before v202.
   */
  artifactSize?: number
  /** File count of the archive at {@link artifactDigest}. See {@link artifactSize}. */
  artifactFileCount?: number
  /**
   * When retention deleted this version's archive bytes.
   *
   * The version stays `ready` — it really did build, and its provenance is
   * still the record ADR-0084 wants — but it can no longer be uploaded, so the
   * console says so rather than offering a button that fails on a missing
   * archive. See `lib/sites/artifact-gc.ts`.
   */
  artifactCollectedAt?: number
  failureMessage?: string
  createdAt: number
  completedAt?: number
}

export interface SiteArtifactRow {
  /** Lowercase SHA-256 digest of the exact immutable archive bytes. */
  digest: string
  bytes: Uint8Array
  mediaType: "application/gzip" | "application/zip"
  size: number
  fileCount: number
  createdAt: number
}

export type SiteDeploymentStatus =
  "pending" | "deploying" | "active" | "failed" | "superseded" | "taken-down"

/**
 * What an anonymous visitor got from one entry point of a restricted Site.
 *
 * `protected`: Cloudflare Access answered (a redirect to the team's
 * `cloudflareaccess.com` login, or a 401/403) before the Worker could.
 * `exposed`: the Worker answered directly. `unverified`: no answer could be
 * read (DNS not propagated yet, a timeout, a wildcard route with no concrete
 * URL to try).
 */
export type SiteEntryOutcome = "protected" | "exposed" | "unverified"

export interface SiteEntryVerification {
  checkedAt: number
  /** The worst outcome across `entries`; `exposed` outranks `unverified`. */
  state: SiteEntryOutcome
  entries: Array<{ url: string; outcome: SiteEntryOutcome; status?: number }>
}

export interface SiteDeploymentRow {
  id: string
  siteId: string
  versionId: string
  environmentRevisionId: string
  status: SiteDeploymentStatus
  providerDeploymentId?: string
  productionUrl?: string
  failureMessage?: string
  /**
   * The anonymous probe of every entry point, for Sites whose visitor policy
   * is not `public`. Absent for public Sites.
   */
  entryVerification?: SiteEntryVerification
  createdAt: number
  updatedAt: number
}

export type SiteOperationType =
  | "build"
  | "provision"
  | "upload"
  | "deploy"
  | "access"
  | "environment"
  | "domain"
  | "takedown"
  | "restore"
  | "reconcile"
  | "purge"

export type SiteOperationStatus =
  "queued" | "running" | "waiting-reconcile" | "succeeded" | "failed" | "cancelled"

export interface SiteOperationRow {
  id: string
  siteId: string
  type: SiteOperationType
  executionTargetKey: string
  idempotencyKey: string
  inputDigest: string
  /** Sanitized non-secret input used to reconcile uncertain provider outcomes. */
  inputPayload?: unknown
  /** The version a `build` or `upload` works on. Settled together with the operation. */
  versionId?: string
  /** The deployment a `deploy` drives. Settled together with the operation. */
  deploymentId?: string
  /**
   * When the first provider write of this operation was about to be sent.
   *
   * An operation whose host stopped is only uncertain once this is set. Without
   * it nothing left the machine, so the operation simply failed.
   */
  providerWriteStartedAt?: number
  /**
   * Provider objects confirmed absent right before this operation created them
   * (`worker-route:<zone>:<pattern>`). Reconciliation may claim one of these as
   * Cognia's own; anything else it finds was there before.
   */
  creates?: string[]
  status: SiteOperationStatus
  attemptCount: number
  leaseOwner?: string
  leaseExpiresAt?: number
  providerRequestId?: string
  errorMessage?: string
  createdAt: number
  updatedAt: number
  completedAt?: number
}

/** The three stages a build passes through. */
export type SiteBuildPhase = "install" | "build" | "package"

export type SiteOperationEventType =
  | "queued"
  | "claimed"
  | "waiting-reconcile"
  | "succeeded"
  | "failed"
  | "cancelled"
  /**
   * Progress inside a running operation. A build is the only long operation in
   * the system, and until these existed a multi-minute one showed a spinner and
   * nothing else — `appendOperationEvent` fired only on lifecycle transitions.
   */
  | "phase-started"
  | "phase-succeeded"
  | "phase-failed"

export interface SiteOperationEventRow {
  id: string
  operationId: string
  sequence: number
  type: SiteOperationEventType
  message?: string
  providerRequestId?: string
  /** Set on the three `phase-*` types. Non-indexed. */
  phase?: SiteBuildPhase
  createdAt: number
}

/**
 * Captured output of one build phase.
 *
 * Its own table rather than a field on the version or a message on an event:
 * `listSiteVersions` is the console's hottest read and sits on the live-query
 * path, and `siteOperationEvents` is read to render a one-line sub-status.
 * Putting up to half a megabyte of build output in either would undo the work
 * that made those reads cheap. Here the bytes are read only when someone opens
 * the viewer.
 */
export interface SiteBuildLogRow {
  /** `${versionId}:${phase}` — one row per phase per version, rewritten on retry. */
  id: string
  versionId: string
  siteId: string
  operationId: string
  /** `package` spawns no process, so it never produces a row. */
  phase: Exclude<SiteBuildPhase, "package">
  argv: string[]
  exitCode: number
  durationSeconds: number
  timedOut: boolean
  /** The transport cap, the storage cap, or both, cut this output. */
  truncated: boolean
  stdout: string
  stderr: string
  /** Bytes actually stored after trimming, for the retention picture. */
  storedBytes: number
  createdAt: number
}

export type SiteResourceOwnership = "managed" | "adopted" | "shared"

export type SiteResourceKind =
  | "worker"
  | "worker-version"
  | "d1-database"
  | "r2-bucket"
  | "custom-domain"
  | "access-application"
  | "access-policy"
  | "secret"
  /** A zone route (`example.com/api/*`) that sends matching traffic to the Worker. */
  | "worker-route"

export type SiteResourceStatus = "active" | "deleting" | "deleted" | "orphaned"

export interface SiteResourceRow {
  id: string
  siteId: string
  provider: SiteProvider
  kind: SiteResourceKind
  providerResourceId: string
  /** Human-readable provider name (for example a bucket name or hostname). */
  displayName?: string
  /** Non-secret provider metadata needed to reconcile or restore this relationship. */
  metadata?: Record<string, string>
  ownership: SiteResourceOwnership
  status: SiteResourceStatus
  dependencies: string[]
  createdAt: number
  updatedAt: number
}
