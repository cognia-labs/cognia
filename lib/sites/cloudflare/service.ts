/**
 * Cloudflare Pages/Workers deployment service (`CloudflareSitesService`) for
 * Cognia Sites.
 *
 * Orchestrates queued site operations, version uploads, environment revisions,
 * deployment state transitions, and provider error handling against local DB
 * state.
 */
import { nanoid } from "nanoid"

import { canonicalStringify } from "@/lib/data/migrate"
import {
  assertSiteMetadataDeletable,
  beginSiteProviderWrite,
  cancelSiteOperation,
  claimSiteResourceDeletion,
  completeSiteOperation,
  createSiteEnvironmentRevision,
  deleteSiteProjectMetadata,
  failSiteOperation,
  findRestorableSiteDeployment,
  forgetSiteClosedDomain,
  forgetSiteResource,
  getSiteDeployment,
  getSiteEnvironmentRevision,
  getSiteOperation,
  getSiteProject,
  getSiteResource,
  getSiteVersion,
  hasSiteArtifact,
  listInterruptedSiteOperations,
  listSiteDeployments,
  listSiteEnvironmentRevisions,
  listSiteOperations,
  listSiteResources,
  markSiteDeploymentAccepted,
  markSiteDeploymentActive,
  markSiteOperationForReconcile,
  recordSiteClosedEntries,
  recordSiteResource,
  recordSiteRestore,
  recordSiteTakedown,
  setLiveSiteProductionUrl,
  setSiteDeploymentEntryVerification,
  setSiteLifecycle,
  setSiteProviderTokenState,
  setSiteResourceStatus,
  startSiteOperation,
  takeOverSiteOperation,
  updateSiteVisitorPolicy,
} from "@/lib/db/sites"
import { createLocalKeyringStore, type KeyringStore } from "@/lib/credentials/keyring-store"
import { sha256Hex } from "@/lib/share/hash"
import { writeTextFile } from "@/lib/file/file-operations"
import { assertSiteAuthoringCapability } from "@/lib/sites/authoring-policy"
import { pickActiveDeployment } from "@/lib/sites/console-model"
import {
  parseSiteWorkerAnalytics,
  parseSiteWorkerLogs,
  type SiteAnalyticsView,
  type SiteLogsView,
} from "./observability-parse"
import { SITE_ASSETS_BINDING, type SiteHostingManifest } from "@/lib/sites/manifest"
import type {
  SiteBindingSnapshot,
  SiteClosedEntries,
  SiteDeploymentRow,
  SiteEntryVerification,
  SiteEnvironmentRevisionRow,
  SiteOperationRow,
  SiteOperationType,
  SiteProjectRow,
  SiteResourceKind,
  SiteResourceOwnership,
  SiteResourceRow,
  SiteSecretEdit,
  SiteSecretReference,
  SiteVersionRow,
  SiteVisitorPolicy,
} from "@cognia/plugin-contract/types/sites"
import {
  CloudflareSitesClient,
  CloudflareSitesError,
  CloudflareSitesTransportError,
  type CloudflareSitesClientOptions,
  type CloudflareWorker,
  type CloudflareWorkerDomain,
  type CloudflareWorkerRoute,
  type CloudflareWorkerVersion,
} from "./client"
import {
  cloudflareAccessPolicyMatches,
  compileCloudflareAccessPolicy,
  type CloudflareAccessPolicySpec,
} from "./access-policy"
import { probeSiteEntries, routeProbeUrl } from "./entry-probe"
import { productionUrlFor } from "./production-url"
import {
  uploadCloudflareWorkerVersion,
  type CloudflareVersionUploadInput,
  type CloudflareVersionUploadResult,
} from "./version-uploader"

type CloudflareClient = Pick<
  CloudflareSitesClient,
  | "verifyToken"
  | "createD1Database"
  | "findD1Databases"
  | "deleteD1Database"
  | "createR2Bucket"
  | "hasR2Bucket"
  | "deleteR2Bucket"
  | "listVersions"
  | "getWorker"
  | "createDeployment"
  | "listDeployments"
  | "listDomains"
  | "attachDomain"
  | "detachDomain"
  | "setWorkersDev"
  | "getWorkersSubdomain"
  | "listWorkerRoutes"
  | "createWorkerRoute"
  | "deleteWorkerRoute"
  | "createAccessApplication"
  | "getAccessApplication"
  | "listAccessApplications"
  | "updateAccessApplication"
  | "deleteAccessApplication"
  | "listAccessPolicies"
  | "createAccessPolicy"
  | "updateAccessPolicy"
  | "deleteAccessPolicy"
  | "queryWorkerLogs"
  | "queryWorkerAnalytics"
  | "deleteWorker"
>

interface CloudflareSitesServiceDeps {
  keyring: KeyringStore
  createClient: (options: CloudflareSitesClientOptions) => CloudflareClient
  uploadVersion: (input: CloudflareVersionUploadInput) => Promise<CloudflareVersionUploadResult>
  writeText: (path: string, contents: string) => Promise<void>
  probeEntries: (input: {
    urls: readonly string[]
    unprobeable: readonly string[]
    now: number
  }) => Promise<SiteEntryVerification>
  now: () => number
  newId: (prefix: string) => string
  leaseOwner: string
  actorAccountId: string
}

export interface SiteVersionUploadPaths {
  wranglerBinaryPath: string
  /** As detection reported it; gates the secret flags `uploadVersion` passes. */
  wranglerVersion?: string | null
  stagingRoot: string
  configPath: string
  entryPath: string
  assetsPath?: string
}

function defaultDeps(keyring?: KeyringStore): CloudflareSitesServiceDeps {
  return {
    keyring: keyring ?? createLocalKeyringStore("cognia-sites"),
    createClient: (options) => new CloudflareSitesClient(options),
    uploadVersion: uploadCloudflareWorkerVersion,
    writeText: writeTextFile,
    probeEntries: (input) => probeSiteEntries(input),
    now: Date.now,
    newId: (prefix) => `${prefix}_${nanoid()}`,
    leaseOwner: `sites-window-${nanoid()}`,
    actorAccountId: "local-user",
  }
}

/**
 * The provider refused the mutation outright, so none of it happened.
 * Wrangler exiting non-zero without reporting a saved version is one.
 */
export class SiteProviderRejection extends Error {
  constructor(message: string) {
    super(message)
    this.name = "SiteProviderRejection"
  }
}

/**
 * The action knows exactly where the provider ended up, even though writes
 * landed: it closed the entries it found exposed, or it saved a version it
 * then refused to record. The operation fails; there is nothing to reconcile.
 *
 * `apply` records what did happen, together with the failure.
 */
export class SiteOperationSettled extends Error {
  readonly apply?: () => Promise<unknown>

  constructor(message: string, apply?: () => Promise<unknown>) {
    super(message)
    this.name = "SiteOperationSettled"
    this.apply = apply
  }
}

/**
 * How an action sends anything that changes provider state.
 *
 * Whether a failed operation is `failed` or `waiting-reconcile` depends on
 * what was SENT, not on the type of the last error. Classifying by error type
 * read a 403 from the post-deploy subdomain lookup as "the deploy failed"
 * after Cloudflare had accepted it, and read a JavaScript error right after a
 * successful upload as uncertain only by the accident of it being a
 * `TypeError`. Every provider write goes through `mutate`; an error once any
 * write may have applied is uncertain unless the action says otherwise.
 */
export interface ProviderWrites {
  /** `creates` names what this call creates and the action just found absent. */
  mutate<T>(call: () => Promise<T>, creates?: string): Promise<T>
  /**
   * Whether this operation, in this attempt or an interrupted one, found the
   * object absent and then set out to create it. Only then may it be claimed
   * as Cognia's own.
   */
  created(key: string): boolean
}

/**
 * What an operation does at the provider. It returns the local half of its
 * result, which is recorded in the same transaction that finishes it.
 */
type OperationAction<T> = (provider: ProviderWrites) => Promise<() => Promise<T>>

const nothingToRecord = async (): Promise<void> => undefined

function definitelyRejected(error: unknown): boolean {
  if (error instanceof SiteProviderRejection) return true
  return (
    error instanceof CloudflareSitesError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 429
  )
}

function providerNotFound(error: unknown): boolean {
  return error instanceof CloudflareSitesError && error.status === 404
}

/** A DELETE whose target is already gone has done its job. */
async function deleteIfPresent(call: () => Promise<unknown>): Promise<void> {
  try {
    await call()
  } catch (error) {
    if (!providerNotFound(error)) throw error
  }
}

function providerTokenKey(siteId: string): string {
  return `provider:${siteId}:cloudflare`
}

function resourceId(siteId: string, kind: SiteResourceKind, providerId: string): string {
  return `${siteId}:${kind}:${encodeURIComponent(providerId)}`
}

function workerResourceId(site: SiteProjectRow): string {
  return resourceId(site.id, "worker", site.providerConfig.workerName)
}

function versionTag(versionId: string): string {
  return `cognia-${versionId}`
}

function routeKey(zoneId: string, pattern: string): string {
  return `worker-route:${zoneId}:${pattern}`
}

function domainKey(hostname: string): string {
  return `custom-domain:${hostname}`
}

const BINDING_RESOURCE = {
  d1: "d1-database",
  r2: "r2-bucket",
} as const satisfies Record<SiteBindingSnapshot["kind"], SiteResourceKind>

/**
 * The provider object a binding names: by id when the manifest gives one, else
 * the database or bucket Cognia created under that name.
 */
function bindingResource(
  binding: Pick<SiteBindingSnapshot, "kind" | "resourceName" | "resourceId">,
  resources: readonly SiteResourceRow[]
): SiteResourceRow | undefined {
  return resources.find(
    (row) =>
      row.kind === BINDING_RESOURCE[binding.kind] &&
      row.status === "active" &&
      (binding.resourceId
        ? row.providerResourceId === binding.resourceId
        : row.ownership === "managed" && row.displayName === binding.resourceName)
  )
}

function operationPayload(operation: SiteOperationRow): Record<string, unknown> {
  return operation.inputPayload && typeof operation.inputPayload === "object"
    ? (operation.inputPayload as Record<string, unknown>)
    : {}
}

function objectId(value: unknown, label: string): string {
  if (!value || typeof value !== "object") throw new Error(`${label} response is invalid`)
  const id =
    (value as { id?: unknown; uuid?: unknown }).id ??
    (value as { id?: unknown; uuid?: unknown }).uuid
  if (typeof id !== "string" || !id.trim()) throw new Error(`${label} response has no id`)
  return id
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function accessPolicy(value: unknown): CloudflareAccessPolicySpec & { id?: string } {
  if (!value || typeof value !== "object") throw new Error("Cloudflare Access policy is invalid")
  const row = value as Record<string, unknown>
  if (typeof row.name !== "string" || row.decision !== "allow" || !Array.isArray(row.include)) {
    throw new Error("Cloudflare Access policy is invalid")
  }
  return {
    ...(typeof row.id === "string" ? { id: row.id } : {}),
    name: row.name,
    decision: "allow",
    include: row.include as CloudflareAccessPolicySpec["include"],
  }
}

function accessApplicationName(site: SiteProjectRow): string {
  return `${site.name} — Cognia Sites`
}

/**
 * One Access application bound to the Worker itself.
 *
 * The previous application protected the single hostname typed into the
 * console. Every other way into the Worker — its `workers.dev` name, a second
 * Custom Domain, a route, a version preview — stayed open, and "private" was
 * the default. A `worker` destination (Cloudflare, 2026-08) covers all of them,
 * including domains and routes attached later.
 */
function accessApplicationBody(site: SiteProjectRow, workerId: string): Record<string, unknown> {
  return {
    type: "self_hosted",
    name: accessApplicationName(site),
    destinations: [{ type: "worker", worker_id: workerId }],
    session_duration: "24h",
    auto_redirect_to_identity: false,
  }
}

function coversWorker(application: unknown, workerId: string): boolean {
  if (!application || typeof application !== "object") return false
  const destinations = (application as { destinations?: unknown }).destinations
  return (
    Array.isArray(destinations) &&
    destinations.some(
      (destination) =>
        !!destination &&
        typeof destination === "object" &&
        (destination as { type?: unknown }).type === "worker" &&
        (destination as { worker_id?: unknown }).worker_id === workerId
    )
  )
}

function restrictedPolicy(policy: SiteVisitorPolicy): boolean {
  return compileCloudflareAccessPolicy(policy).applicationRequired
}

/** Kinds that live inside the Worker and disappear when it is deleted. */
const CONTAINED_IN_WORKER: ReadonlySet<SiteResourceKind> = new Set(["secret", "worker-version"])

interface ProviderRoute extends CloudflareWorkerRoute {
  zoneId: string
}

/** Every way into the Worker, as Cloudflare lists it now. */
interface SiteEntries {
  worker?: CloudflareWorker
  domains: CloudflareWorkerDomain[]
  routes: ProviderRoute[]
  /** Looked up only while `workers.dev` is open. */
  workersDevUrl?: string
}

interface RoutePlan {
  zoneId?: string
  create: string[]
  existing: Array<{ route: CloudflareWorkerRoute; ownership: SiteResourceOwnership }>
  /** Ledger rows this version no longer wants, and the live route each still names, if any. */
  remove: Array<{ row: SiteResourceRow; live?: ProviderRoute }>
}

/** What a deployment changes about the entries, decided before it is sent. */
interface EntryPlan {
  routes: RoutePlan
  /** A Worker with no other entry is unreachable; `workers.dev` is the one it always has. */
  opensWorkersDev: boolean
  previewsEnabled: boolean
  productionUrl?: string
}

async function requiredSite(siteId: string): Promise<SiteProjectRow> {
  const site = await getSiteProject(siteId)
  if (!site || site.lifecycle === "deleted" || site.lifecycle === "deleting") {
    throw new Error("active site project not found")
  }
  if ((site.executionTarget as { kind?: unknown }).kind !== "local") {
    throw new Error("Sites provider operations require the selected local execution host")
  }
  return site
}

export class CloudflareSitesService {
  private readonly deps: CloudflareSitesServiceDeps

  constructor(deps?: Partial<CloudflareSitesServiceDeps>) {
    this.deps = { ...defaultDeps(deps?.keyring), ...deps }
  }

  private async client(
    siteId: string,
    allowDeleting = false
  ): Promise<{ site: SiteProjectRow; client: CloudflareClient }> {
    const site = allowDeleting ? await getSiteProject(siteId) : await requiredSite(siteId)
    if (!site || site.lifecycle === "deleted") throw new Error("Site project not found")
    if ((site.executionTarget as { kind?: unknown }).kind !== "local") {
      throw new Error("Sites provider operations require the selected local execution host")
    }
    const token = await this.deps.keyring.load(providerTokenKey(siteId))
    if (!token) throw new Error("Cloudflare provider token is not configured on this host")
    const client = this.deps.createClient({
      token,
      onUnauthorized: () => void this.recordTokenRejection(site),
    })
    return { site, client }
  }

  private recordTokenRejection(site: SiteProjectRow): Promise<void> {
    return setSiteProviderTokenState(site.id, {
      executionTargetKey: site.executionTargetKey,
      status: "rejected",
      lastFailureAt: this.deps.now(),
    })
  }

  /**
   * How long an operation may hold its lease before recovery may reclaim it.
   *
   * Uploading a large artifact through wrangler routinely exceeds ten minutes,
   * which was the previous value for everything. A lease shorter than the work
   * it protects is not a safety mechanism: recovery sees `running` with an
   * expired lease, terminates it, and the live call then fails at
   * `completeSiteOperation` on a lease-owner mismatch — with the provider-side
   * effect already applied. The long operations get a window that actually
   * covers them; everything else keeps the tighter one so a genuinely dead
   * claim is reclaimed promptly.
   */
  private leaseMsFor(type: SiteOperationType): number {
    return type === "build" || type === "upload" ? 60 * 60 * 1000 : 10 * 60 * 1000
  }

  /**
   * How many times this kind of change has already succeeded for the Site.
   *
   * Part of the idempotency key for repeatable intents. `takedown:<site>` and
   * `access:<site>:<policy>` were fixed, so the second takedown after a
   * restore — or re-applying a policy to repair drift — matched the first
   * success and returned without calling Cloudflare. Two clicks of the same
   * intent still read the same count and dedupe.
   */
  private async epoch(siteId: string, type: SiteOperationType): Promise<number> {
    return (await listSiteOperations(siteId)).filter(
      (operation) => operation.type === type && operation.status === "succeeded"
    ).length
  }

  /**
   * Run one durable operation from start to finish.
   *
   * The Site's interrupted operations are settled first. A click used to find
   * an earlier attempt still `running` under a lease that had run out, take it
   * over and send the same upload again without asking what the first one did.
   */
  private async runOperation<T>(input: {
    site: SiteProjectRow
    type: SiteOperationType
    idempotencyKey: string
    /** Stored with the operation; what reconciliation reads. */
    payload: unknown
    /**
     * What makes two submissions the same request, when that is less than the
     * payload. Anything computed from the provider's current state belongs in
     * the payload only: it may differ on the next attempt at the same thing.
     */
    identity?: unknown
    requiresActive?: boolean
    versionId?: string
    deployment?: { id: string; siteId: string; versionId: string; environmentRevisionId: string }
    signal?: AbortSignal
    action: OperationAction<T>
    replay?: () => Promise<T>
  }): Promise<T> {
    input.signal?.throwIfAborted()
    await this.settleInterrupted(input.site)
    const { operation, started } = await startSiteOperation({
      id: this.deps.newId("siteop"),
      siteId: input.site.id,
      type: input.type,
      executionTargetKey: input.site.executionTargetKey,
      idempotencyKey: input.idempotencyKey,
      inputDigest: await sha256Hex(canonicalStringify(input.identity ?? input.payload)),
      inputPayload: input.payload,
      requiresActive: input.requiresActive,
      versionId: input.versionId,
      deployment: input.deployment,
      leaseOwner: this.deps.leaseOwner,
      leaseMs: this.leaseMsFor(input.type),
      now: this.deps.now(),
    })
    if (!started) {
      if (input.replay) return input.replay()
      throw new Error("Site operation already succeeded; refresh the current Site state")
    }
    return this.runClaimed(operation, input.action, { signal: input.signal })
  }

  /** Carry out an operation this service holds, and close it one way or another. */
  private async runClaimed<T>(
    operation: SiteOperationRow,
    action: OperationAction<T>,
    options: { signal?: AbortSignal; reconciling?: boolean } = {}
  ): Promise<T> {
    const held = { operationId: operation.id, leaseOwner: this.deps.leaseOwner }
    const created = new Set(operation.creates)
    let started = false
    // An earlier attempt's outcome is what is being reconciled, so it stays
    // uncertain until the action returns.
    let mayHaveApplied = options.reconciling === true
    const provider: ProviderWrites = {
      mutate: async (call, creates) => {
        // Cancelling stops an operation that has sent nothing. Past the first
        // write, stopping half-way is what would do the damage.
        if (!started) options.signal?.throwIfAborted()
        await beginSiteProviderWrite({
          ...held,
          leaseMs: this.leaseMsFor(operation.type),
          ...(creates ? { creates: [creates] } : {}),
          now: this.deps.now(),
        })
        started = true
        if (creates) created.add(creates)
        try {
          const value = await call()
          mayHaveApplied = true
          return value
        } catch (error) {
          if (!definitelyRejected(error)) mayHaveApplied = true
          throw error
        }
      },
      created: (key) => created.has(key),
    }
    try {
      const record = await action(provider)
      return await completeSiteOperation({ ...held, apply: record, now: this.deps.now() })
    } catch (error) {
      const failure = {
        ...held,
        message: errorMessage(error),
        ...(error instanceof CloudflareSitesError && error.requestId
          ? { providerRequestId: error.requestId }
          : {}),
        now: this.deps.now(),
      }
      if (error instanceof SiteOperationSettled) {
        await failSiteOperation({ ...failure, apply: error.apply })
      } else if (mayHaveApplied) {
        await markSiteOperationForReconcile(failure)
      } else {
        await failSiteOperation(failure)
      }
      throw error
    }
  }

  /**
   * Verify a token and store it.
   *
   * The recorded state describes the STORED token. A second token that
   * Cloudflare refuses is not stored, so it says nothing about the one that
   * is; and a check that never got an answer is not a refusal.
   */
  async saveProviderToken(siteId: string, token: string): Promise<void> {
    const site = await requiredSite(siteId)
    assertSiteAuthoringCapability(site.authoringPolicy, this.deps.actorAccountId, "manage")
    if (!token.trim()) throw new Error("Cloudflare provider token is required")
    const refuse = async (error: Error): Promise<never> => {
      if (!(await this.deps.keyring.load(providerTokenKey(site.id)))) {
        await this.recordTokenRejection(site)
      }
      throw error
    }
    let verification: { status: string }
    try {
      verification = await this.deps.createClient({ token }).verifyToken()
    } catch (error) {
      if (error instanceof Error && definitelyRejected(error)) return refuse(error)
      throw error
    }
    if (verification.status !== "active") {
      return refuse(new Error("Cloudflare provider token is not active"))
    }
    await this.deps.keyring.save(providerTokenKey(site.id), token)
    // The console has no other way to ask "is a credential configured on this
    // host" — the keyring cannot be enumerated and the token must never come
    // back out for a UI check.
    await setSiteProviderTokenState(site.id, {
      executionTargetKey: site.executionTargetKey,
      status: "verified",
      verifiedAt: this.deps.now(),
    })
  }

  /**
   * Write a new environment revision.
   *
   * `secrets` is a list of edits, not a value map, because the editor cannot
   * seed itself from the keyring: a secret's value is unreadable by design. The
   * previous shape took only newly typed values, so saving a variable change
   * dropped every configured secret from the new revision and the next publish
   * pushed a worker without them. A `keep` names the stored value to carry
   * forward — `credentialId` is revision-scoped and old entries are never
   * deleted while the Site exists, so every revision stays resolvable.
   */
  async saveEnvironment(input: {
    siteId: string
    variables: Record<string, string>
    secrets: readonly SiteSecretEdit[]
  }): Promise<SiteEnvironmentRevisionRow> {
    const site = await requiredSite(input.siteId)
    assertSiteAuthoringCapability(site.authoringPolicy, this.deps.actorAccountId, "edit")
    const edits = input.secrets.filter((edit) => edit.action !== "remove")
    const variableKeys = Object.keys(input.variables)
    const secretKeys = edits.map((edit) => edit.key)
    const keys = [...variableKeys, ...secretKeys]
    if (new Set(keys).size !== keys.length)
      throw new Error("environment key cannot be both plain and secret")
    if (keys.some((key) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))) {
      throw new Error("environment keys must be JavaScript identifiers")
    }

    const stored = (await listSiteEnvironmentRevisions(site.id)).flatMap((row) => row.secretRefs)
    const revisionId = this.deps.newId("siteenv")

    const secretRefs: SiteSecretReference[] = []
    const minted: Array<{ credentialId: string; value: string }> = []
    for (const edit of [...edits].sort((left, right) => left.key.localeCompare(right.key))) {
      if (edit.action === "keep") {
        const existing = stored.find(
          (ref) => ref.key === edit.key && ref.credentialId === edit.credentialId
        )
        if (!existing) throw new Error(`no stored secret to keep for ${edit.key}`)
        secretRefs.push(existing)
        continue
      }
      const credentialId = `${mintedCredentialPrefix(site.id, revisionId)}${edit.key}`
      secretRefs.push({ key: edit.key, credentialId, revision: this.deps.newId("secret") })
      minted.push({ credentialId, value: edit.value })
    }

    try {
      return await this.runOperation({
        site,
        type: "environment",
        idempotencyKey: `environment:${site.id}:${revisionId}`,
        payload: {
          revisionId,
          variables: input.variables,
          secretKeys: secretKeys.sort(),
          secretRefs,
        },
        action: async () => {
          for (const credential of minted) {
            await this.deps.keyring.save(credential.credentialId, credential.value)
          }
          return () =>
            createSiteEnvironmentRevision({
              id: revisionId,
              siteId: site.id,
              variables: input.variables,
              secretRefs,
              now: this.deps.now(),
            })
        },
      })
    } catch (error) {
      await Promise.all(minted.map(({ credentialId }) => this.deps.keyring.delete(credentialId)))
      throw error
    }
  }

  /**
   * Settle what a stopped host left behind, for the owner.
   *
   * Reads the Site even while it is `deleting`: a purge interrupted by the
   * host stopping is exactly the operation that needs recovering, and
   * refusing that lifecycle left the Site wedged in `deleting` for good.
   */
  async recoverInterruptedOperations(siteId: string): Promise<number> {
    const site = await getSiteProject(siteId)
    if (!site || site.lifecycle === "deleted") throw new Error("Site project not found")
    if ((site.executionTarget as { kind?: unknown }).kind !== "local") {
      throw new Error("Sites provider operations require the selected local execution host")
    }
    assertSiteAuthoringCapability(site.authoringPolicy, this.deps.actorAccountId, "manage")
    return this.settleInterrupted(site)
  }

  /**
   * An interrupted operation is uncertain only if it had started writing to
   * the provider. Everything else failed: nothing left this machine, and its
   * local half is recorded in one transaction with its success.
   */
  private async settleInterrupted(site: SiteProjectRow): Promise<number> {
    const held = { leaseOwner: this.deps.leaseOwner, now: this.deps.now() }
    let settled = 0
    for (const { id } of await listInterruptedSiteOperations({
      executionTargetKey: site.executionTargetKey,
      siteId: site.id,
      now: this.deps.now(),
    })) {
      const operation = await takeOverSiteOperation({
        ...held,
        operationId: id,
        leaseMs: this.leaseMsFor("reconcile"),
      })
      if (!operation) continue
      settled += 1
      if (operation.providerWriteStartedAt !== undefined) {
        await markSiteOperationForReconcile({
          ...held,
          operationId: id,
          message: "Desktop host stopped during a provider mutation",
        })
        continue
      }
      if (operation.type === "environment") await this.discardSecretDrafts(site, operation)
      await failSiteOperation({
        ...held,
        operationId: id,
        message:
          operation.type === "build"
            ? "Build was interrupted; create a new immutable Site version"
            : "The desktop host stopped before this operation changed anything",
      })
    }
    return settled
  }

  /**
   * Remove the secret values an interrupted environment save had stored.
   *
   * Only those minted for its own revision (their id carries the revision's
   * prefix): the payload also lists values kept from earlier revisions, which
   * those revisions still point at.
   */
  private async discardSecretDrafts(
    site: SiteProjectRow,
    operation: SiteOperationRow
  ): Promise<void> {
    const { revisionId, secretRefs } = operationPayload(operation)
    if (typeof revisionId !== "string" || !Array.isArray(secretRefs)) return
    // Older hosts saved the revision and closed the operation separately, so an
    // interrupted save can have a revision that already uses these values.
    if (await getSiteEnvironmentRevision(revisionId)) return
    const prefix = mintedCredentialPrefix(site.id, revisionId)
    await Promise.all(
      (secretRefs as Array<Partial<SiteSecretReference>>).map(({ credentialId }) =>
        credentialId?.startsWith(prefix) ? this.deps.keyring.delete(credentialId) : undefined
      )
    )
  }

  async provisionBindings(
    siteId: string,
    bindings: SiteHostingManifest["cloudflare"]["bindings"],
    options: { signal?: AbortSignal } = {}
  ): Promise<SiteResourceRow[]> {
    const { site, client } = await this.client(siteId)
    assertSiteAuthoringCapability(site.authoringPolicy, this.deps.actorAccountId, "deploy")
    for (const binding of bindings) {
      if (binding.ownership !== "managed" && !binding.providerResourceId) {
        throw new Error(`adopted/shared binding ${binding.name} requires a provider resource id`)
      }
      if (binding.ownership === "managed" && binding.providerResourceId) {
        throw new Error(
          `managed binding ${binding.name} is created by Cognia; declare an existing resource as adopted or shared`
        )
      }
    }
    const output: SiteResourceRow[] = []
    for (const { kind, resourceName, ownership, providerResourceId } of bindings) {
      // What is provisioned is the database or bucket. Which variable reads it
      // is the version's business, so two bindings may name one resource and
      // renaming a variable provisions nothing.
      const wanted = { kind, resourceName, ownership, resourceId: providerResourceId }
      const find = async () => bindingResource(wanted, await listSiteResources(site.id))
      const present = await find()
      if (present) {
        output.push(present)
        continue
      }
      output.push(
        await this.runOperation({
          site,
          type: "provision",
          idempotencyKey: `provision:${site.id}:${kind}:${providerResourceId ?? resourceName}:${ownership}`,
          payload: wanted,
          signal: options.signal,
          replay: async () => {
            const existing = await find()
            if (!existing)
              throw new Error("completed Site binding operation has no resource record")
            return existing
          },
          action: async (provider) => {
            if (providerResourceId) {
              return () => this.recordBinding(site, wanted, providerResourceId)
            }
            // A managed resource is one Cognia created. Creating it under a
            // name the account already uses would either fail or — after an
            // uncertain create — let reconciliation claim someone else's
            // database by that name. The name must be free first.
            if (await this.findBindingAtProvider(site, client, wanted)) {
              throw new Error(
                `${resourceName} already exists in this Cloudflare account; declare it adopted or shared with its id`
              )
            }
            const account = site.providerConfig.accountId
            const providerId = await provider.mutate(
              async () =>
                kind === "d1"
                  ? objectId(
                      await client.createD1Database(account, { name: resourceName }),
                      "Cloudflare D1"
                    )
                  : ((await client.createR2Bucket(account, { name: resourceName })).name ??
                    resourceName),
              `${BINDING_RESOURCE[kind]}:${resourceName}`
            )
            return () => this.recordBinding(site, wanted, providerId)
          },
        })
      )
    }
    return output
  }

  /** The provider's id for the database or bucket of that name, if the account has one. */
  private async findBindingAtProvider(
    site: SiteProjectRow,
    client: CloudflareClient,
    binding: Pick<SiteBindingSnapshot, "kind" | "resourceName">
  ): Promise<string | undefined> {
    const account = site.providerConfig.accountId
    if (binding.kind === "r2") {
      return (await client.hasR2Bucket(account, binding.resourceName))
        ? binding.resourceName
        : undefined
    }
    return (await client.findD1Databases(account, binding.resourceName)).find((row) => row.uuid)
      ?.uuid
  }

  private recordBinding(
    site: SiteProjectRow,
    binding: Pick<SiteBindingSnapshot, "kind" | "resourceName"> & {
      ownership: SiteResourceOwnership
    },
    providerId: string
  ): Promise<SiteResourceRow> {
    const kind = BINDING_RESOURCE[binding.kind]
    return recordSiteResource({
      id: resourceId(site.id, kind, providerId),
      siteId: site.id,
      provider: "cloudflare",
      kind,
      providerResourceId: providerId,
      displayName: binding.resourceName,
      ownership: binding.ownership,
      dependencies: [],
      status: "active",
      now: this.deps.now(),
    })
  }

  private async loadSecrets(
    environment: SiteEnvironmentRevisionRow
  ): Promise<Record<string, string>> {
    const values: Record<string, string> = {}
    for (const reference of environment.secretRefs) {
      const value = await this.deps.keyring.load(reference.credentialId)
      if (value === null) throw new Error(`secret ${reference.key} is unavailable on this host`)
      values[reference.key] = value
    }
    return values
  }

  /**
   * The D1/R2 resources THIS version binds.
   *
   * The version snapshot names its databases and buckets. Resolving them by
   * the variable they are bound to kept a version on the old database after the
   * manifest had pointed that variable at a new one.
   */
  private versionBindings(
    version: SiteVersionRow,
    resources: readonly SiteResourceRow[]
  ): Array<{ name: string; row: SiteResourceRow }> {
    return version.build.bindings.map((binding) => {
      const row = bindingResource(binding, resources)
      if (!row) {
        throw new Error(
          `${binding.resourceName} (bound as ${binding.name}) is not provisioned on this Site`
        )
      }
      return { name: binding.name, row }
    })
  }

  /**
   * The Worker's ledger row, created before the first upload touches it.
   *
   * `managed` only when this upload creates the Worker. A Site pointed at a
   * Worker that already existed records it `adopted`, so purge leaves it
   * standing. Recorded before the provider call so a retry and reconciliation
   * read the same answer instead of re-probing a Worker the upload created.
   */
  private async ensureWorkerRecord(
    site: SiteProjectRow,
    client: CloudflareClient
  ): Promise<{ id: string; isNew: boolean }> {
    const id = workerResourceId(site)
    if (await getSiteResource(id)) return { id, isNew: false }
    const ownership = (await this.readWorker(site, client)) ? "adopted" : "managed"
    await recordSiteResource({
      id,
      siteId: site.id,
      provider: "cloudflare",
      kind: "worker",
      providerResourceId: site.providerConfig.workerName,
      displayName: site.providerConfig.workerName,
      ownership,
      dependencies: [],
      now: this.deps.now(),
    })
    return { id, isNew: true }
  }

  /** Saved versions back to the newest one an upload with this tag created. */
  private versionsBackTo(
    site: SiteProjectRow,
    client: CloudflareClient,
    tag: string
  ): Promise<CloudflareWorkerVersion[]> {
    return client.listVersions(
      site.providerConfig.accountId,
      site.providerConfig.workerName,
      (version) =>
        version.annotations?.["workers/tag"] === tag &&
        version.annotations?.["workers/triggered_by"] !== "secret"
    )
  }

  /**
   * The provider version a Cognia version became, or `undefined` while
   * Cloudflare does not list it yet.
   *
   * The output file names the uploaded version. When the upload also had to
   * drop secrets, the version to record is the newer one `versions secret
   * bulk` created. That command edits the Worker's NEWEST version, whoever
   * saved it, so the result is this version's only when it sits directly on
   * top of the upload; anything in between belongs to someone else.
   */
  private async uploadedVersionId(
    site: SiteProjectRow,
    client: CloudflareClient,
    tag: string,
    expectSecretChange: boolean,
    reported?: string
  ): Promise<string | undefined> {
    if (reported && !expectSecretChange) return reported
    const versions = await this.versionsBackTo(site, client, tag)
    const index = versions.findIndex((version) => version.annotations?.["workers/tag"] === tag)
    const newest = versions[index]
    if (!newest || !expectSecretChange) return newest?.id
    if (newest.annotations?.["workers/triggered_by"] !== "secret") return undefined
    const base = versions[index + 1]
    if (base?.annotations?.["workers/tag"] !== tag || (reported && base.id !== reported)) {
      throw new SiteOperationSettled(
        "Another upload changed the Worker while its old secrets were being removed; upload this version again."
      )
    }
    return newest.id
  }

  /**
   * Hand the version to wrangler and decide what its exit means.
   *
   * A non-zero exit without a reported version used to count as a refusal, but
   * wrangler can also fail after Cloudflare saved the version. Only Cloudflare
   * can tell the two apart, so it is asked.
   */
  private async sendVersion(
    site: SiteProjectRow,
    client: CloudflareClient,
    input: CloudflareVersionUploadInput
  ): Promise<CloudflareVersionUploadResult> {
    const upload = await this.deps.uploadVersion(input)
    if (upload.timedOut) {
      throw new CloudflareSitesTransportError("Cloudflare version upload timed out")
    }
    if (upload.exitCode === 0) return upload
    const message = upload.stderr || "Cloudflare version upload failed"
    if (upload.versionId) throw new Error(message)
    let saved: boolean
    try {
      saved = (await this.versionsBackTo(site, client, input.tag)).some(
        (version) => version.annotations?.["workers/tag"] === input.tag
      )
    } catch (error) {
      if (!providerNotFound(error)) {
        throw new CloudflareSitesTransportError(
          `${message} (and Cloudflare could not confirm whether the version was saved)`,
          { cause: error }
        )
      }
      saved = false
    }
    if (saved) throw new Error(message)
    throw new SiteProviderRejection(message)
  }

  private async recordUpload(
    site: SiteProjectRow,
    version: SiteVersionRow,
    providerId: string,
    input: {
      workerTag?: string
      bindingIds: string[]
      secretKeys: string[]
      removedSecrets: string[]
    }
  ): Promise<void> {
    const recorded = await getSiteResource(workerResourceId(site))
    if (!recorded) throw new Error("Site upload has no Worker record")
    const worker = await recordSiteResource({
      id: recorded.id,
      siteId: site.id,
      provider: "cloudflare",
      kind: "worker",
      providerResourceId: recorded.providerResourceId,
      displayName: recorded.displayName,
      metadata: {
        ...recorded.metadata,
        ...(input.workerTag ? { workerTag: input.workerTag } : {}),
      },
      ownership: recorded.ownership,
      dependencies: input.bindingIds,
      status: "active",
      now: this.deps.now(),
    })
    await recordSiteResource({
      id: resourceId(site.id, "worker-version", providerId),
      siteId: site.id,
      provider: "cloudflare",
      kind: "worker-version",
      providerResourceId: providerId,
      displayName: version.id,
      metadata: { artifactDigest: version.artifactDigest! },
      ownership: "managed",
      dependencies: [worker.id, ...input.bindingIds],
      now: this.deps.now(),
    })
    // The ledger of secrets is "what the Worker's latest version carries",
    // which is what the next upload inherits and must remove from.
    for (const key of input.secretKeys) {
      await recordSiteResource({
        id: resourceId(site.id, "secret", key),
        siteId: site.id,
        provider: "cloudflare",
        kind: "secret",
        providerResourceId: key,
        displayName: key,
        ownership: worker.ownership,
        dependencies: [],
        status: "active",
        now: this.deps.now(),
      })
    }
    for (const key of input.removedSecrets) {
      const row = await getSiteResource(resourceId(site.id, "secret", key))
      if (row) await setSiteResourceStatus(row.id, "deleted", this.deps.now())
    }
  }

  async uploadVersion(
    siteId: string,
    versionId: string,
    paths: SiteVersionUploadPaths,
    options: { signal?: AbortSignal } = {}
  ): Promise<string> {
    const { site, client } = await this.client(siteId)
    assertSiteAuthoringCapability(site.authoringPolicy, this.deps.actorAccountId, "deploy")
    const version = await getSiteVersion(versionId)
    if (
      !version ||
      version.siteId !== site.id ||
      version.status !== "ready" ||
      !version.artifactDigest
    ) {
      throw new Error("ready Site version not found")
    }
    if (!(await hasSiteArtifact(version.artifactDigest)))
      throw new Error("Site version artifact not found")
    const environment = await getSiteEnvironmentRevision(version.environmentRevisionId)
    if (!environment) throw new Error("Site environment revision not found")
    const resources = await listSiteResources(site.id)
    const bindings = this.versionBindings(version, resources)
    const config = {
      $schema: "node_modules/wrangler/config-schema.json",
      name: site.providerConfig.workerName,
      main: paths.entryPath,
      compatibility_date: version.build.compatibilityDate,
      compatibility_flags: version.build.compatibilityFlags,
      // No `routes`: `versions upload` never applies triggers, so a route
      // written here was configuration that did nothing. Deploy attaches the
      // version's routes through the zone routes API.
      vars: environment.variables,
      d1_databases: bindings
        .filter(({ row }) => row.kind === "d1-database")
        .map(({ name, row }) => ({
          binding: name,
          database_name: row.displayName,
          database_id: row.providerResourceId,
        })),
      r2_buckets: bindings
        .filter(({ row }) => row.kind === "r2-bucket")
        .map(({ name, row }) => ({ binding: name, bucket_name: row.providerResourceId })),
      // The directory is `--assets`. The binding is what `env.ASSETS` in the
      // Worker reads: without it every path that is not a file answered 500.
      ...(paths.assetsPath
        ? {
            assets: {
              binding: SITE_ASSETS_BINDING,
              ...(version.build.notFoundHandling
                ? { not_found_handling: version.build.notFoundHandling }
                : {}),
            },
          }
        : {}),
    }
    await this.deps.writeText(paths.configPath, JSON.stringify(config, null, 2))
    const secrets = await this.loadSecrets(environment)
    const secretKeys = Object.keys(secrets).sort()
    const removedSecrets = resources
      .filter((row) => row.kind === "secret" && row.status === "active")
      .map((row) => row.providerResourceId)
      .filter((key) => !Object.hasOwn(secrets, key))
      .sort()
    const bindingIds = bindings.map(({ row }) => row.id)
    const tag = versionTag(version.id)
    return this.runOperation({
      site,
      type: "upload",
      idempotencyKey: `upload:${site.id}:${version.id}:${version.artifactDigest}`,
      payload: {
        versionId,
        artifactDigest: version.artifactDigest,
        config,
        tag,
        secretKeys,
        removedSecrets,
        bindingIds,
      },
      // A version is immutable, so its id and archive say what is asked for.
      // Which secrets must go depends on what was uploaded since.
      identity: { versionId, artifactDigest: version.artifactDigest },
      versionId,
      signal: options.signal,
      replay: async () => {
        const existing = (await listSiteResources(site.id)).find(
          (row) => row.kind === "worker-version" && row.displayName === version.id
        )
        if (!existing) throw new Error("completed Site upload has no provider version record")
        return existing.providerResourceId
      },
      action: async (provider) => {
        const token = await this.deps.keyring.load(providerTokenKey(site.id))
        if (!token) throw new Error("Cloudflare provider token is not configured on this host")
        const worker = await this.ensureWorkerRecord(site, client)
        let result: CloudflareVersionUploadResult
        try {
          result = await provider.mutate(() =>
            this.sendVersion(site, client, {
              ...paths,
              workerName: site.providerConfig.workerName,
              accountId: site.providerConfig.accountId,
              apiToken: token,
              tag,
              message: `Cognia Sites version ${version.sequence}`,
              compatibilityDate: version.build.compatibilityDate,
              compatibilityFlags: version.build.compatibilityFlags,
              secrets,
              removedSecrets,
            })
          )
        } catch (error) {
          // Refused, so the Worker this row stands for was never created.
          if (worker.isNew && definitelyRejected(error)) await forgetSiteResource(worker.id)
          throw error
        }
        if (result.secretRemoval) {
          if (result.secretRemoval.timedOut) {
            throw new CloudflareSitesTransportError(
              "Removing old secrets from the version timed out"
            )
          }
          if (result.secretRemoval.exitCode !== 0) {
            throw new SiteOperationSettled(
              `Cloudflare saved the version but did not remove ${removedSecrets.join(", ")}: ${
                result.secretRemoval.stderr || "wrangler failed"
              }. The version was not recorded; upload again.`
            )
          }
        }
        const providerId = await this.uploadedVersionId(
          site,
          client,
          tag,
          removedSecrets.length > 0,
          result.versionId
        )
        if (!providerId) {
          throw new Error("Cloudflare accepted the upload but the saved version is not yet visible")
        }
        return async () => {
          await this.recordUpload(site, version, providerId, {
            ...(result.workerTag ? { workerTag: result.workerTag } : {}),
            bindingIds,
            secretKeys,
            removedSecrets,
          })
          return providerId
        }
      },
    })
  }

  /* ------------------------------------------------------------- entries */

  private async readWorker(
    site: SiteProjectRow,
    client: CloudflareClient
  ): Promise<CloudflareWorker | undefined> {
    try {
      return await client.getWorker(site.providerConfig.accountId, site.providerConfig.workerName)
    } catch (error) {
      if (providerNotFound(error)) return undefined
      throw error
    }
  }

  /** The Worker's immutable ID, which a Worker-scoped Access destination names. */
  private async workerId(
    site: SiteProjectRow,
    client: CloudflareClient
  ): Promise<string | undefined> {
    const tag = (await getSiteResource(workerResourceId(site)))?.metadata?.workerTag
    if (tag) return tag
    return (await this.readWorker(site, client))?.id
  }

  private async workersDevUrl(site: SiteProjectRow, client: CloudflareClient): Promise<string> {
    const { subdomain } = await client.getWorkersSubdomain(site.providerConfig.accountId)
    return `https://${site.providerConfig.workerName}.${subdomain}.workers.dev`
  }

  /** The Worker a hostname is attached to, if it is a Custom Domain at all. */
  private async domainAt(
    site: SiteProjectRow,
    client: CloudflareClient,
    hostname: string
  ): Promise<CloudflareWorkerDomain | undefined> {
    return (await client.listDomains(site.providerConfig.accountId, { hostname })).find(
      (domain) => domain.hostname === hostname
    )
  }

  /** Routes sending traffic to this Worker in the Site's zone and every zone it recorded routes in. */
  private async providerRoutes(
    site: SiteProjectRow,
    client: CloudflareClient
  ): Promise<ProviderRoute[]> {
    const zones = new Set<string>()
    if (site.providerConfig.zoneId) zones.add(site.providerConfig.zoneId)
    for (const row of await listSiteResources(site.id)) {
      if (row.kind === "worker-route" && row.metadata?.zoneId) zones.add(row.metadata.zoneId)
    }
    const routes: ProviderRoute[] = []
    for (const zoneId of zones) {
      for (const route of await client.listWorkerRoutes(zoneId)) {
        if (route.script === site.providerConfig.workerName) routes.push({ ...route, zoneId })
      }
    }
    return routes
  }

  /**
   * Every way into the Worker right now: ledger or not, and nobody else's.
   *
   * The provider's own lists are the inventory. A domain or route is this
   * Site's to close or delete only while it points at this Worker, so every
   * removal picks its target from here rather than from a recorded id.
   */
  private async readEntries(site: SiteProjectRow, client: CloudflareClient): Promise<SiteEntries> {
    const worker = await this.readWorker(site, client)
    if (!worker) return { domains: [], routes: [] }
    const { accountId, workerName } = site.providerConfig
    const [domains, routes, workersDevUrl] = await Promise.all([
      client.listDomains(accountId, { service: workerName }),
      this.providerRoutes(site, client),
      worker.subdomain?.enabled ? this.workersDevUrl(site, client) : undefined,
    ])
    return {
      worker,
      domains: domains.filter((domain) => domain.service === workerName),
      routes,
      ...(workersDevUrl ? { workersDevUrl } : {}),
    }
  }

  /**
   * Visitor access, as Cloudflare holds it now.
   *
   * Returns why it is NOT in force, or `undefined` when it is (or the policy
   * is public). Read before any traffic moves: a restricted Site whose
   * protection cannot be confirmed does not get published (ADR-0084: "an
   * unverifiable or bypassed policy fails closed for restricted Sites").
   */
  private async accessNotInForce(
    site: SiteProjectRow,
    client: CloudflareClient,
    policy: SiteVisitorPolicy
  ): Promise<string | undefined> {
    const desired = compileCloudflareAccessPolicy(policy)
    if (!desired.applicationRequired) return undefined
    const workerId = await this.workerId(site, client)
    if (!workerId) return "the Worker does not exist yet"
    const application = (await listSiteResources(site.id)).find(
      (row) => row.kind === "access-application" && row.status === "active"
    )
    if (!application) return "no Cloudflare Access application protects this Worker"
    let remote: unknown
    try {
      remote = await client.getAccessApplication(
        site.providerConfig.accountId,
        application.providerResourceId
      )
    } catch (error) {
      if (providerNotFound(error)) return "its Cloudflare Access application was deleted"
      throw error
    }
    if (!coversWorker(remote, workerId)) {
      return "its Cloudflare Access application does not cover the Worker"
    }
    const policies = (
      await client.listAccessPolicies(site.providerConfig.accountId, application.providerResourceId)
    ).map(accessPolicy)
    if (!cloudflareAccessPolicyMatches(desired, policies)) {
      return "its Cloudflare Access policies differ from the Site's visitor policy"
    }
    return undefined
  }

  /** What an anonymous visitor gets at every entry that is open right now. */
  private async verifyEntries(
    site: SiteProjectRow,
    client: CloudflareClient
  ): Promise<SiteEntryVerification> {
    const { workersDevUrl, domains, routes } = await this.readEntries(site, client)
    const urls = new Set([
      ...(workersDevUrl ? [`${workersDevUrl}/`] : []),
      ...domains.map((domain) => `https://${domain.hostname}/`),
    ])
    const unprobeable: string[] = []
    for (const { pattern } of routes) {
      const url = routeProbeUrl(pattern)
      if (url) urls.add(url)
      else unprobeable.push(pattern)
    }
    return this.deps.probeEntries({ urls: [...urls], unprobeable, now: this.deps.now() })
  }

  /**
   * Stop every way in: `workers.dev`, version previews, every Custom Domain and
   * every route pointing at the Worker.
   *
   * What was open is recorded on the Site before the first of them is closed,
   * and a retry adds to that record instead of replacing it. Restore reopens
   * exactly that set. A domain or route that was never in the ledger is added
   * to it (`adopted`, `orphaned`), so the console can show it while it is
   * closed.
   */
  private async closeEntries(
    site: SiteProjectRow,
    client: CloudflareClient,
    provider: ProviderWrites
  ): Promise<void> {
    const { accountId, workerName } = site.providerConfig
    const { worker, domains, routes } = await this.readEntries(site, client)
    if (!worker) return
    const ledger = await listSiteResources(site.id)
    const known = (kind: SiteResourceKind, providerId: string) =>
      ledger.find((row) => row.kind === kind && row.providerResourceId === providerId)
    const workersDev = {
      enabled: worker.subdomain?.enabled === true,
      previewsEnabled: worker.subdomain?.previews_enabled === true,
    }
    const closed = await recordSiteClosedEntries(site.id, {
      takenAt: this.deps.now(),
      workersDev,
      domains: domains.map((domain) => ({
        hostname: domain.hostname,
        zoneId: domain.zone_id ?? "",
        ownership: known("custom-domain", domain.id)?.ownership ?? "adopted",
      })),
      routes: routes.map((route) => ({
        zoneId: route.zoneId,
        pattern: route.pattern,
        ownership: known("worker-route", route.id)?.ownership ?? "adopted",
      })),
    })

    if (workersDev.enabled || workersDev.previewsEnabled) {
      await provider.mutate(() =>
        client.setWorkersDev(accountId, workerName, { enabled: false, previewsEnabled: false })
      )
    }
    for (const domain of domains) {
      await provider.mutate(() => deleteIfPresent(() => client.detachDomain(accountId, domain.id)))
      await this.recordDomain(site, domain, {
        ownership: known("custom-domain", domain.id)?.ownership ?? "adopted",
        status: "orphaned",
      })
    }
    for (const route of routes) {
      await provider.mutate(() =>
        deleteIfPresent(() => client.deleteWorkerRoute(route.zoneId, route.id))
      )
      await this.recordRoute(site, route, {
        ownership: known("worker-route", route.id)?.ownership ?? "adopted",
        status: "orphaned",
      })
    }
    // A ledger row the provider no longer lists was closed by an earlier
    // attempt, or removed elsewhere. Only the first kind comes back.
    for (const row of ledger.filter((candidate) => candidate.status === "active")) {
      const listed =
        row.kind === "custom-domain"
          ? domains.some((domain) => domain.id === row.providerResourceId)
          : row.kind === "worker-route"
            ? routes.some((route) => route.id === row.providerResourceId)
            : true
      if (listed) continue
      const reopens =
        row.kind === "custom-domain"
          ? closed.domains.some((domain) => domain.hostname === row.displayName)
          : closed.routes.some((route) => route.pattern === row.metadata?.pattern)
      await setSiteResourceStatus(row.id, reopens ? "orphaned" : "deleted", this.deps.now())
    }
  }

  /**
   * Reopen what the takedown closed: that set, no more and no less.
   *
   * Returns the entries that are open afterwards. Refuses before opening
   * anything when a domain or route went to another Worker in the meantime.
   */
  private async reopenEntries(
    site: SiteProjectRow,
    client: CloudflareClient,
    provider: ProviderWrites
  ): Promise<{ productionUrl?: string }> {
    const closed = site.closedEntries
    // No Worker existed when the Site went down, so there was nothing to close.
    if (!closed) return {}
    const { accountId, workerName } = site.providerConfig
    const domains: Array<SiteClosedEntries["domains"][number] & { live?: CloudflareWorkerDomain }> =
      []
    for (const domain of closed.domains) {
      const live = await this.domainAt(site, client, domain.hostname)
      if (live && live.service !== workerName) {
        throw new Error(`${domain.hostname} now serves Worker ${live.service}`)
      }
      domains.push({ ...domain, live })
    }
    const zones = new Map<string, CloudflareWorkerRoute[]>()
    const routes: Array<SiteClosedEntries["routes"][number] & { live?: CloudflareWorkerRoute }> = []
    for (const route of closed.routes) {
      const listed = zones.get(route.zoneId) ?? (await client.listWorkerRoutes(route.zoneId))
      zones.set(route.zoneId, listed)
      const live = listed.find((row) => row.pattern === route.pattern)
      if (live && live.script !== workerName) {
        throw new Error(`Route ${route.pattern} now serves Worker ${live.script ?? "(none)"}`)
      }
      routes.push({ ...route, live })
    }
    const workersDevUrl = closed.workersDev.enabled
      ? await this.workersDevUrl(site, client)
      : undefined

    const { enabled, previewsEnabled } = closed.workersDev
    if (enabled || previewsEnabled) {
      await provider.mutate(() =>
        client.setWorkersDev(accountId, workerName, { enabled, previewsEnabled })
      )
    }
    for (const { hostname, zoneId, ownership, live } of domains) {
      const attached =
        live ??
        (await provider.mutate(() =>
          client.attachDomain(accountId, { zoneId, hostname, workerName })
        ))
      await this.retireClosedRow(site, "custom-domain", (row) => row.displayName === hostname)
      await this.recordDomain(
        site,
        { id: attached.id, hostname, zone_id: zoneId },
        { ownership, status: "active" }
      )
    }
    for (const { zoneId, pattern, ownership, live } of routes) {
      const route =
        live ??
        (await provider.mutate(() =>
          client.createWorkerRoute(zoneId, { pattern, script: workerName })
        ))
      await this.retireClosedRow(
        site,
        "worker-route",
        (row) => row.metadata?.zoneId === zoneId && row.metadata?.pattern === pattern
      )
      await this.recordRoute(
        site,
        { id: route.id, pattern, zoneId },
        { ownership, status: "active" }
      )
    }
    return {
      productionUrl: productionUrlFor({
        hostnames: domains.map((domain) => domain.hostname),
        routePatterns: routes.map((route) => route.pattern),
        workersDevUrl,
      }),
    }
  }

  /** A reopened entry is a new provider object; the row of the old one is history. */
  private async retireClosedRow(
    site: SiteProjectRow,
    kind: SiteResourceKind,
    matches: (row: SiteResourceRow) => boolean
  ): Promise<void> {
    for (const row of await listSiteResources(site.id)) {
      if (row.kind === kind && row.status === "orphaned" && matches(row)) {
        await setSiteResourceStatus(row.id, "deleted", this.deps.now())
      }
    }
  }

  private recordDomain(
    site: SiteProjectRow,
    domain: { id: string; hostname: string; zone_id?: string },
    state: { ownership: SiteResourceOwnership; status: SiteResourceRow["status"] }
  ): Promise<SiteResourceRow> {
    return recordSiteResource({
      id: resourceId(site.id, "custom-domain", domain.id),
      siteId: site.id,
      provider: "cloudflare",
      kind: "custom-domain",
      providerResourceId: domain.id,
      displayName: domain.hostname,
      metadata: { zoneId: domain.zone_id ?? "" },
      dependencies: [workerResourceId(site)],
      now: this.deps.now(),
      ...state,
    })
  }

  /**
   * The entry check found a restricted Site answering anonymous visitors: close
   * every entry, and return what to record about it.
   */
  private async closeExposedEntries(
    site: SiteProjectRow,
    client: CloudflareClient,
    provider: ProviderWrites,
    deploymentId: string,
    entryVerification: SiteEntryVerification
  ): Promise<{ message: string; record: () => Promise<void> }> {
    const exposed = entryVerification.entries
      .filter((entry) => entry.outcome === "exposed")
      .map((entry) => entry.url)
    const message = `Cloudflare Access did not stop anonymous visitors at ${exposed.join(
      ", "
    )}; Cognia took the Site down`
    await this.closeEntries(site, client, provider)
    return {
      message,
      record: () =>
        recordSiteTakedown({
          siteId: site.id,
          exposed: { deploymentId, entryVerification, message },
          now: this.deps.now(),
        }),
    }
  }

  /* -------------------------------------------------------------- routes */

  private recordRoute(
    site: SiteProjectRow,
    route: { id: string; pattern: string; zoneId: string },
    state: { ownership: SiteResourceOwnership; status: SiteResourceRow["status"] }
  ): Promise<SiteResourceRow> {
    return recordSiteResource({
      id: resourceId(site.id, "worker-route", route.id),
      siteId: site.id,
      provider: "cloudflare",
      kind: "worker-route",
      providerResourceId: route.id,
      displayName: route.pattern,
      metadata: { zoneId: route.zoneId, pattern: route.pattern },
      dependencies: [workerResourceId(site)],
      now: this.deps.now(),
      ...state,
    })
  }

  /**
   * What a deployment of this version does to the Worker's entries, read before
   * anything changes.
   *
   * A pattern already routed to a different Worker refuses the deploy: taking
   * it over would cut that Worker's traffic. A pattern that already reaches
   * this Worker is `adopted`, unless the ledger or this very operation shows
   * Cognia created it. Recording it as `managed` made the next version that
   * dropped the pattern delete somebody else's route.
   */
  private async planEntries(
    site: SiteProjectRow,
    client: CloudflareClient,
    provider: ProviderWrites,
    patterns: readonly string[]
  ): Promise<EntryPlan> {
    const { workerName, zoneId } = site.providerConfig
    const wanted = [...new Set(patterns)]
    if (wanted.length > 0 && !zoneId) {
      throw new Error("This version publishes routes; set the Site's Cloudflare zone id first")
    }
    const entries = await this.readEntries(site, client)
    const ledger = (await listSiteResources(site.id)).filter((row) => row.kind === "worker-route")
    const inZone = wanted.length > 0 && zoneId ? await client.listWorkerRoutes(zoneId) : []
    const create: string[] = []
    const existing: RoutePlan["existing"] = []
    for (const pattern of wanted) {
      const route = inZone.find((candidate) => candidate.pattern === pattern)
      if (!route) {
        create.push(pattern)
        continue
      }
      if (route.script !== workerName) {
        throw new Error(
          `Route ${pattern} already sends traffic to Worker ${route.script ?? "(none)"}`
        )
      }
      existing.push({
        route,
        ownership:
          ledger.find((row) => row.providerResourceId === route.id)?.ownership ??
          (provider.created(routeKey(zoneId!, pattern)) ? "managed" : "adopted"),
      })
    }
    const remove = ledger
      .filter(
        (row) =>
          row.status === "active" &&
          row.ownership === "managed" &&
          !wanted.includes(row.metadata?.pattern ?? "")
      )
      .map((row) => ({
        row,
        live: entries.routes.find((route) => route.id === row.providerResourceId),
      }))

    const routePatterns = [
      ...entries.routes
        .filter((route) => !remove.some(({ live }) => live?.id === route.id))
        .map((route) => route.pattern),
      ...create,
    ]
    const opensWorkersDev =
      !entries.workersDevUrl && entries.domains.length === 0 && routePatterns.length === 0
    return {
      routes: { ...(zoneId ? { zoneId } : {}), create, existing, remove },
      opensWorkersDev,
      previewsEnabled: entries.worker?.subdomain?.previews_enabled === true,
      productionUrl: productionUrlFor({
        hostnames: entries.domains.map((domain) => domain.hostname),
        routePatterns,
        workersDevUrl: opensWorkersDev
          ? await this.workersDevUrl(site, client)
          : entries.workersDevUrl,
      }),
    }
  }

  private async applyEntries(
    site: SiteProjectRow,
    client: CloudflareClient,
    provider: ProviderWrites,
    plan: EntryPlan
  ): Promise<void> {
    const { accountId, workerName } = site.providerConfig
    const { zoneId, create, existing, remove } = plan.routes
    for (const { row, live } of remove) {
      if (live) {
        await provider.mutate(() =>
          deleteIfPresent(() => client.deleteWorkerRoute(live.zoneId, live.id))
        )
      }
      await setSiteResourceStatus(row.id, "deleted", this.deps.now())
    }
    if (zoneId) {
      for (const { route, ownership } of existing) {
        await this.recordRoute(site, { ...route, zoneId }, { ownership, status: "active" })
      }
      for (const pattern of create) {
        const route = await provider.mutate(
          () => client.createWorkerRoute(zoneId, { pattern, script: workerName }),
          routeKey(zoneId, pattern)
        )
        await this.recordRoute(
          site,
          { id: objectId(route, "Cloudflare route"), pattern, zoneId },
          { ownership: "managed", status: "active" }
        )
      }
    }
    if (plan.opensWorkersDev) {
      await provider.mutate(() =>
        client.setWorkersDev(accountId, workerName, {
          enabled: true,
          previewsEnabled: plan.previewsEnabled,
        })
      )
    }
  }

  /* ------------------------------------------------------------- deploy */

  /**
   * Everything after Cloudflare accepted a deployment: attach the version's
   * routes, open an entry when there is none, and check — for a restricted
   * Site — that every entry actually stops an anonymous visitor.
   *
   * Shared with reconciliation, which finishes the same steps for a deployment
   * whose first attempt stopped half-way.
   */
  private async finishDeployment(
    site: SiteProjectRow,
    client: CloudflareClient,
    provider: ProviderWrites,
    deployment: { id: string; providerDeploymentId: string },
    plan: EntryPlan
  ): Promise<() => Promise<SiteDeploymentRow>> {
    await this.applyEntries(site, client, provider, plan)
    const entryVerification = restrictedPolicy(site.visitorPolicy)
      ? await this.verifyEntries(site, client)
      : undefined
    if (entryVerification?.state === "exposed") {
      const closed = await this.closeExposedEntries(
        site,
        client,
        provider,
        deployment.id,
        entryVerification
      )
      throw new SiteOperationSettled(closed.message, closed.record)
    }
    return () =>
      markSiteDeploymentActive({
        deploymentId: deployment.id,
        providerDeploymentId: deployment.providerDeploymentId,
        productionUrl: plan.productionUrl,
        ...(entryVerification ? { entryVerification } : {}),
        now: this.deps.now(),
      })
  }

  async deployVersion(
    siteId: string,
    versionId: string,
    options: { signal?: AbortSignal } = {}
  ): Promise<SiteDeploymentRow> {
    const { site, client } = await this.client(siteId)
    assertSiteAuthoringCapability(site.authoringPolicy, this.deps.actorAccountId, "deploy")
    const version = await getSiteVersion(versionId)
    if (!version || version.siteId !== site.id || version.status !== "ready") {
      throw new Error("ready Site version not found")
    }
    const versionResource = (await listSiteResources(site.id)).find(
      (row) =>
        row.kind === "worker-version" && row.displayName === version.id && row.status === "active"
    )
    if (!versionResource) throw new Error("Site version must be uploaded before deployment")
    const deployment = {
      id: this.deps.newId("sitedeploy"),
      siteId: site.id,
      versionId: version.id,
      environmentRevisionId: version.environmentRevisionId,
    }
    return this.runOperation({
      site,
      type: "deploy",
      idempotencyKey: `deploy:${site.id}:${version.id}:${deployment.id}`,
      payload: { ...deployment, providerVersionId: versionResource.providerResourceId },
      deployment,
      signal: options.signal,
      action: async (provider) => {
        // Everything that can refuse the deploy is read first, so a refusal
        // leaves production exactly as it was.
        const accessGap = await this.accessNotInForce(site, client, site.visitorPolicy)
        if (accessGap) {
          throw new Error(
            `Visitor access is not in force: ${accessGap}. Apply the Site's visitor policy before publishing it.`
          )
        }
        const plan = await this.planEntries(site, client, provider, version.build.routes)
        const accepted = await provider.mutate(() =>
          client.createDeployment(site.providerConfig.accountId, site.providerConfig.workerName, {
            versionId: versionResource.providerResourceId,
            message: `Cognia Sites version ${version.sequence}`,
          })
        )
        await markSiteDeploymentAccepted({
          deploymentId: deployment.id,
          providerDeploymentId: accepted.id,
          now: this.deps.now(),
        })
        return this.finishDeployment(
          site,
          client,
          provider,
          { id: deployment.id, providerDeploymentId: accepted.id },
          plan
        )
      },
    })
  }

  /**
   * Ask every entry of a restricted, live Site what an anonymous visitor gets.
   *
   * The deploy-time check can come back `unverified` (a domain still
   * propagating). Exposure found later is closed at once, as a journaled
   * takedown under the same production lock — leaving a restricted Site open
   * is never the safe default, so this runs under `deploy`, not `manage`.
   */
  async recheckEntries(siteId: string): Promise<SiteEntryVerification> {
    const { site, client } = await this.client(siteId)
    assertSiteAuthoringCapability(site.authoringPolicy, this.deps.actorAccountId, "deploy")
    if (!restrictedPolicy(site.visitorPolicy)) {
      throw new Error("only a restricted Site is checked for anonymous access")
    }
    const active = pickActiveDeployment(await listSiteDeployments(site.id))
    if (!active) throw new Error("this Site has no live deployment to check")
    const verification = await this.verifyEntries(site, client)
    if (verification.state !== "exposed") {
      await setSiteDeploymentEntryVerification(active.id, verification, this.deps.now())
      return verification
    }
    await this.runOperation({
      site,
      type: "takedown",
      idempotencyKey: `takedown:${site.id}:${await this.epoch(site.id, "takedown")}`,
      payload: { siteId: site.id },
      replay: nothingToRecord,
      action: async (provider) =>
        (await this.closeExposedEntries(site, client, provider, active.id, verification)).record,
    })
    return verification
  }

  /** Why visitor access is not in force for the Site right now, if it is not. */
  async visitorAccessGap(siteId: string): Promise<string | undefined> {
    const { site, client } = await this.client(siteId)
    assertSiteAuthoringCapability(site.authoringPolicy, this.deps.actorAccountId, "deploy")
    return this.accessNotInForce(site, client, site.visitorPolicy)
  }

  async reconcileVisitorAccess(
    siteId: string,
    policy: SiteVisitorPolicy,
    options: { signal?: AbortSignal } = {}
  ): Promise<SiteProjectRow> {
    const { site, client } = await this.client(siteId)
    assertSiteAuthoringCapability(site.authoringPolicy, this.deps.actorAccountId, "manage")
    const epoch = await this.epoch(site.id, "access")
    return this.runOperation({
      site,
      type: "access",
      idempotencyKey: `access:${site.id}:${epoch}:${await sha256Hex(canonicalStringify(policy))}`,
      payload: { policy },
      signal: options.signal,
      replay: async () => {
        const current = await getSiteProject(site.id)
        if (!current) throw new Error("site project not found")
        return current
      },
      action: (provider) => this.applyVisitorAccess(site, client, provider, policy),
    })
  }

  /**
   * Bring Cloudflare Access to the wanted policy, from wherever it is now.
   *
   * Repeating it is safe, so reconciliation simply finishes the job. It used to
   * only look, and an update that had stopped between two policies could never
   * converge on its own.
   */
  private async applyVisitorAccess(
    site: SiteProjectRow,
    client: CloudflareClient,
    provider: ProviderWrites,
    policy: SiteVisitorPolicy
  ): Promise<() => Promise<SiteProjectRow>> {
    const desired = compileCloudflareAccessPolicy(policy)
    const { accountId } = site.providerConfig
    const resources = await listSiteResources(site.id)
    const application = resources.find(
      (row) => row.kind === "access-application" && row.status === "active"
    )
    const saved = () => updateSiteVisitorPolicy(site.id, policy, this.deps.now())
    if (!desired.applicationRequired) {
      if (application?.ownership !== "managed") return saved
      await provider.mutate(() =>
        deleteIfPresent(() =>
          client.deleteAccessApplication(accountId, application.providerResourceId)
        )
      )
      return async () => {
        for (const row of resources.filter(
          (candidate) => candidate.kind === "access-policy" && candidate.status === "active"
        )) {
          await setSiteResourceStatus(row.id, "deleted", this.deps.now())
        }
        await setSiteResourceStatus(application.id, "deleted", this.deps.now())
        return saved()
      }
    }

    const workerId = await this.workerId(site, client)
    if (!workerId) {
      throw new Error("Upload a version first: Cloudflare Access protects an existing Worker")
    }
    const body = accessApplicationBody(site, workerId)
    let appId = application?.providerResourceId
    if (!appId) {
      // A create whose answer was lost: find the application by what it protects.
      const created = (await client.listAccessApplications(accountId)).find(
        (candidate) =>
          coversWorker(candidate, workerId) &&
          (candidate as { name?: unknown }).name === accessApplicationName(site)
      )
      appId = created ? objectId(created, "Cloudflare Access application") : undefined
    }
    if (appId) {
      const id = appId
      await provider.mutate(() => client.updateAccessApplication(accountId, id, body))
    } else {
      appId = objectId(
        await provider.mutate(() => client.createAccessApplication(accountId, body)),
        "Cloudflare Access application"
      )
    }
    const id = appId
    const appResource = await this.recordAccessApplication(site, id, workerId, application)
    const readPolicies = async () =>
      (await client.listAccessPolicies(accountId, id)).map(accessPolicy)
    const actual = await readPolicies()
    const wanted = desired.policies
    for (let index = 0; index < Math.max(actual.length, wanted.length); index += 1) {
      const current = actual[index]
      const next = wanted[index]
      if (current && next) {
        await provider.mutate(() =>
          client.updateAccessPolicy(accountId, id, current.id ?? "", { ...next })
        )
      } else if (next) {
        await provider.mutate(() => client.createAccessPolicy(accountId, id, { ...next }))
      } else if (current?.id) {
        const policyId = current.id
        await provider.mutate(() =>
          deleteIfPresent(() => client.deleteAccessPolicy(accountId, id, policyId))
        )
      }
    }
    const remote = await client.getAccessApplication(accountId, id)
    const verified = await readPolicies()
    if (!coversWorker(remote, workerId) || !cloudflareAccessPolicyMatches(desired, verified)) {
      throw new Error("Cloudflare Access has not converged")
    }
    return async () => {
      await this.recordAccessPolicies(site, appResource.id, verified)
      return saved()
    }
  }

  private async recordAccessApplication(
    site: SiteProjectRow,
    appId: string,
    workerId: string,
    existing?: SiteResourceRow
  ): Promise<SiteResourceRow> {
    return recordSiteResource({
      id: existing?.id ?? resourceId(site.id, "access-application", appId),
      siteId: site.id,
      provider: "cloudflare",
      kind: "access-application",
      providerResourceId: appId,
      displayName: site.providerConfig.workerName,
      metadata: { workerId },
      ownership: existing?.ownership ?? "managed",
      dependencies: [],
      now: this.deps.now(),
    })
  }

  private async recordAccessPolicies(
    site: SiteProjectRow,
    appResourceId: string,
    verified: Array<CloudflareAccessPolicySpec & { id?: string }>
  ): Promise<void> {
    const verifiedIds = new Set<string>()
    for (const policy of verified) {
      if (!policy.id) throw new Error("Cloudflare Access policy has no provider id")
      verifiedIds.add(policy.id)
      await recordSiteResource({
        id: resourceId(site.id, "access-policy", policy.id),
        siteId: site.id,
        provider: "cloudflare",
        kind: "access-policy",
        providerResourceId: policy.id,
        displayName: policy.name,
        ownership: "managed",
        dependencies: [appResourceId],
        status: "active",
        now: this.deps.now(),
      })
    }
    for (const policyResource of (await listSiteResources(site.id)).filter(
      (row) => row.kind === "access-policy" && row.status === "active"
    )) {
      if (!verifiedIds.has(policyResource.providerResourceId)) {
        await setSiteResourceStatus(policyResource.id, "deleted", this.deps.now())
      }
    }
  }

  /** The address of the live deployment once its Custom Domains are these. */
  private urlWithDomains(entries: SiteEntries, hostnames: readonly string[]): string | undefined {
    return productionUrlFor({
      hostnames,
      routePatterns: entries.routes.map((route) => route.pattern),
      workersDevUrl: entries.workersDevUrl,
    })
  }

  async addDomain(siteId: string, hostname: string, zoneId?: string): Promise<SiteResourceRow> {
    const { site, client } = await this.client(siteId)
    assertSiteAuthoringCapability(site.authoringPolicy, this.deps.actorAccountId, "manage")
    const zone = zoneId ?? site.providerConfig.zoneId
    if (!zone) throw new Error("Cloudflare zone id is required for a custom domain")
    const normalized = hostname.trim().toLowerCase()
    if (!normalized || normalized.includes(":") || normalized.includes("/"))
      throw new Error("custom domain hostname is invalid")
    const domainHistory = (await listSiteResources(site.id)).filter(
      (row) => row.kind === "custom-domain" && row.displayName === normalized
    )
    const activeDomain = domainHistory.find((row) => row.status === "active")
    if (activeDomain) return activeDomain
    return this.runOperation({
      site,
      type: "domain",
      // The zone is part of the request: a mistyped one is refused, and the
      // corrected one is a different request, not the same one with new input.
      idempotencyKey: `domain:add:${site.id}:${zone}:${normalized}:${domainHistory.length}`,
      payload: { hostname: normalized, zoneId: zone },
      // Attaching a domain opens it at once, so a Site that is down stays down.
      requiresActive: true,
      replay: async () => {
        const existing = (await listSiteResources(site.id)).find(
          (row) =>
            row.kind === "custom-domain" &&
            row.displayName === normalized &&
            row.status === "active"
        )
        if (!existing) throw new Error("completed Site domain operation has no resource record")
        return existing
      },
      action: async (provider) => {
        const entries = await this.readEntries(site, client)
        const current = await this.domainAt(site, client, normalized)
        if (current && current.service !== site.providerConfig.workerName) {
          throw new Error(`${normalized} already serves Worker ${current.service}`)
        }
        const attached =
          current ??
          (await provider.mutate(
            () =>
              client.attachDomain(site.providerConfig.accountId, {
                zoneId: zone,
                hostname: normalized,
                workerName: site.providerConfig.workerName,
              }),
            domainKey(normalized)
          ))
        return this.domainAdded(
          site,
          entries,
          { id: attached.id, hostname: normalized, zone_id: current?.zone_id ?? zone },
          current ? "adopted" : "managed"
        )
      },
    })
  }

  private domainAdded(
    site: SiteProjectRow,
    entries: SiteEntries,
    domain: { id: string; hostname: string; zone_id?: string },
    ownership: SiteResourceOwnership
  ): () => Promise<SiteResourceRow> {
    const hostnames = new Set(entries.domains.map((row) => row.hostname)).add(domain.hostname)
    return async () => {
      const row = await this.recordDomain(site, domain, { ownership, status: "active" })
      await setLiveSiteProductionUrl(
        site.id,
        this.urlWithDomains(entries, [...hostnames]),
        this.deps.now()
      )
      return row
    }
  }

  async removeDomain(siteId: string, resourceRowId: string): Promise<void> {
    const { site, client } = await this.client(siteId)
    assertSiteAuthoringCapability(site.authoringPolicy, this.deps.actorAccountId, "manage")
    const resource = await getSiteResource(resourceRowId)
    if (!resource || resource.siteId !== site.id || resource.kind !== "custom-domain") {
      throw new Error("Site custom domain not found")
    }
    await this.runOperation({
      site,
      type: "domain",
      idempotencyKey: `domain:remove:${site.id}:${resource.id}`,
      payload: { resourceId: resource.id },
      replay: nothingToRecord,
      action: (provider) => this.detachSiteDomain(site, client, provider, resource),
    })
  }

  /**
   * Detach a domain that still leads to this Worker.
   *
   * A hostname that has since gone to another Worker is that Worker's: only the
   * ledger row goes. Removing it also takes it off the list a restore reopens.
   */
  private async detachSiteDomain(
    site: SiteProjectRow,
    client: CloudflareClient,
    provider: ProviderWrites,
    resource: SiteResourceRow
  ): Promise<() => Promise<void>> {
    const entries = await this.readEntries(site, client)
    const targets = entries.domains.filter(
      (domain) =>
        domain.id === resource.providerResourceId || domain.hostname === resource.displayName
    )
    for (const domain of targets) {
      await provider.mutate(() =>
        deleteIfPresent(() => client.detachDomain(site.providerConfig.accountId, domain.id))
      )
    }
    const hostnames = entries.domains
      .filter((domain) => !targets.includes(domain))
      .map((domain) => domain.hostname)
    return async () => {
      await setSiteResourceStatus(resource.id, "deleted", this.deps.now())
      if (resource.displayName) await forgetSiteClosedDomain(site.id, resource.displayName)
      await setLiveSiteProductionUrl(
        site.id,
        this.urlWithDomains(entries, hostnames),
        this.deps.now()
      )
    }
  }

  /**
   * Worker (and, with a zone and a hostname, zone) analytics for a window.
   *
   * Parsed at this boundary rather than returned as `unknown`: the console had
   * no way to render a number it could not name, so it rendered the payload.
   */
  async analytics(siteId: string, from: string, to: string): Promise<SiteAnalyticsView> {
    const { site, client } = await this.client(siteId)
    assertSiteAuthoringCapability(site.authoringPolicy, this.deps.actorAccountId, "view")
    const domains = (await listSiteResources(site.id)).filter(
      (row) => row.kind === "custom-domain" && row.status === "active" && row.displayName
    )
    const deployments = await listSiteDeployments(site.id)
    const hostname =
      domains[0]?.displayName ??
      (() => {
        try {
          return deployments[0]?.productionUrl
            ? new URL(deployments[0].productionUrl).hostname
            : undefined
        } catch {
          return undefined
        }
      })()
    return parseSiteWorkerAnalytics(
      await client.queryWorkerAnalytics(site.providerConfig.accountId, {
        workerName: site.providerConfig.workerName,
        from,
        to,
        zoneId: site.providerConfig.zoneId,
        hostname,
      })
    )
  }

  async logs(siteId: string, from: number, to: number, errorsOnly = false): Promise<SiteLogsView> {
    const { site, client } = await this.client(siteId)
    assertSiteAuthoringCapability(site.authoringPolicy, this.deps.actorAccountId, "view")
    return parseSiteWorkerLogs(
      await client.queryWorkerLogs(site.providerConfig.accountId, {
        workerName: site.providerConfig.workerName,
        from,
        to,
        errorsOnly,
      })
    )
  }

  async takeDown(siteId: string): Promise<void> {
    const { site, client } = await this.client(siteId)
    assertSiteAuthoringCapability(site.authoringPolicy, this.deps.actorAccountId, "manage")
    if (site.lifecycle === "taken-down") return
    await this.runOperation({
      site,
      type: "takedown",
      idempotencyKey: `takedown:${site.id}:${await this.epoch(site.id, "takedown")}`,
      payload: { siteId: site.id },
      replay: nothingToRecord,
      action: async (provider) => {
        await this.closeEntries(site, client, provider)
        return () => recordSiteTakedown({ siteId: site.id, now: this.deps.now() })
      },
    })
  }

  /**
   * Put a taken-down Site back as it was.
   *
   * Entries reopen as they were before the takedown, the deployment that was
   * serving is marked live again, and a restricted Site gets the same
   * fail-closed treatment as a publish: protection confirmed first, every
   * entry checked after.
   */
  async restore(siteId: string): Promise<void> {
    const { site, client } = await this.client(siteId)
    assertSiteAuthoringCapability(site.authoringPolicy, this.deps.actorAccountId, "manage")
    if (site.lifecycle !== "taken-down") throw new Error("only a taken-down Site can be restored")
    await this.runOperation({
      site,
      type: "restore",
      idempotencyKey: `restore:${site.id}:${await this.epoch(site.id, "restore")}`,
      payload: { siteId: site.id },
      replay: nothingToRecord,
      action: (provider) => this.restoreEntriesAndTraffic(site, client, provider),
    })
  }

  /**
   * Everything a restore needs to know is read before anything opens, and the
   * Site, its deployment and its entry check change together at the end. The
   * lifecycle used to flip first, so a restore that stopped right after was
   * reported as finished with its deployment still marked down.
   */
  private async restoreEntriesAndTraffic(
    site: SiteProjectRow,
    client: CloudflareClient,
    provider: ProviderWrites
  ): Promise<() => Promise<void>> {
    const accessGap = await this.accessNotInForce(site, client, site.visitorPolicy)
    if (accessGap) {
      throw new Error(
        `Cannot restore a restricted Site: ${accessGap}. Apply its visitor policy first.`
      )
    }
    const { accountId, workerName } = site.providerConfig
    const serving = (await this.readWorker(site, client))
      ? (await client.listDeployments(accountId, workerName))[0]
      : undefined
    const deployment = serving && (await findRestorableSiteDeployment(site.id, serving.id))
    const { productionUrl } = await this.reopenEntries(site, client, provider)
    const entryVerification = restrictedPolicy(site.visitorPolicy)
      ? await this.verifyEntries(site, client)
      : undefined
    if (entryVerification?.state === "exposed") {
      // Whatever Cloudflare serves is exposed, whether Cognia deployed it or not.
      const exposed = await this.closeExposedEntries(
        site,
        client,
        provider,
        deployment?.id ?? "",
        entryVerification
      )
      throw new SiteOperationSettled(exposed.message, exposed.record)
    }
    return () =>
      recordSiteRestore({
        siteId: site.id,
        deploymentId: deployment?.id,
        productionUrl,
        entryVerification,
        now: this.deps.now(),
      })
  }

  /**
   * Abandon an operation whose outcome will not be confirmed.
   *
   * The journal's "abandon" button called the DB writer directly — no role
   * check, so anyone who could see the Site could do it — and cleared a LIVE
   * lease. It is the owner's call now, refused while the holder is still
   * running, and what the operation was driving is settled with it.
   */
  async abandonOperation(siteId: string, operationId: string): Promise<SiteOperationRow> {
    const site = await getSiteProject(siteId)
    if (!site) throw new Error("Site project not found")
    assertSiteAuthoringCapability(site.authoringPolicy, this.deps.actorAccountId, "manage")
    const operation = await getSiteOperation(operationId)
    if (!operation || operation.siteId !== site.id) throw new Error("Site operation not found")
    return cancelSiteOperation({
      operationId,
      message: "Abandoned by the Site owner; the provider outcome was not confirmed",
      now: this.deps.now(),
    })
  }

  /**
   * Forget a Site and everything this machine kept for it.
   *
   * Its keyring entries go first: they can only be found through its rows, so
   * once those are gone a leftover token or secret can never be cleaned up. A
   * failure here leaves the rows, and trying again finishes.
   */
  async deleteSite(siteId: string): Promise<void> {
    const site = await getSiteProject(siteId)
    if (!site) return
    assertSiteAuthoringCapability(site.authoringPolicy, this.deps.actorAccountId, "manage")
    await assertSiteMetadataDeletable(site.id)
    const credentialIds = new Set(
      (await listSiteEnvironmentRevisions(site.id)).flatMap((revision) =>
        revision.secretRefs.map((reference) => reference.credentialId)
      )
    ).add(providerTokenKey(site.id))
    for (const credentialId of credentialIds) await this.deps.keyring.delete(credentialId)
    await deleteSiteProjectMetadata(site.id)
  }

  /**
   * Delete one managed resource. A 404 means an earlier attempt already did,
   * so repeating a purge after a lost response finishes instead of sticking
   * in `deleting`. A domain or route is deleted only while it still leads to
   * this Worker.
   */
  private async deleteManagedResource(
    site: SiteProjectRow,
    client: CloudflareClient,
    provider: ProviderWrites,
    resource: SiteResourceRow,
    entries: SiteEntries
  ): Promise<void> {
    const { accountId, workerName } = site.providerConfig
    const id = resource.providerResourceId
    const remove = (call: () => Promise<unknown>) => provider.mutate(() => deleteIfPresent(call))
    switch (resource.kind) {
      case "custom-domain":
        if (entries.domains.some((domain) => domain.id === id)) {
          await remove(() => client.detachDomain(accountId, id))
        }
        break
      case "worker-route": {
        const route = entries.routes.find((candidate) => candidate.id === id)
        if (route) await remove(() => client.deleteWorkerRoute(route.zoneId, route.id))
        break
      }
      case "access-policy": {
        const appId = resource.dependencies[0]
          ? (await getSiteResource(resource.dependencies[0]))?.providerResourceId
          : undefined
        if (appId) await remove(() => client.deleteAccessPolicy(accountId, appId, id))
        break
      }
      case "access-application":
        await remove(() => client.deleteAccessApplication(accountId, id))
        break
      case "worker":
        await remove(() => client.deleteWorker(accountId, workerName))
        break
      case "d1-database":
        await remove(() => client.deleteD1Database(accountId, id))
        break
      case "r2-bucket":
        await remove(() => client.deleteR2Bucket(accountId, id))
        break
      case "secret":
      case "worker-version":
        // Contained in the Worker; see `purgeManagedResources`.
        break
    }
  }

  /**
   * Delete what this Site owns, dependents first, and hand over the rest.
   *
   * Secrets and saved versions live inside the Worker and go with it, so they
   * are not deleted one by one. Deleting versions individually used a path the
   * Scripts API does not have, and the version currently deployed cannot be
   * deleted at all — either refusal blocked the Worker behind it.
   *
   * A database or bucket another Site still uses is kept, and its row says who
   * keeps it (`claimSiteResourceDeletion`).
   */
  private async purgeManagedResources(
    site: SiteProjectRow,
    client: CloudflareClient,
    provider: ProviderWrites
  ): Promise<void> {
    for (const resource of (await listSiteResources(site.id)).filter(
      (row) => row.ownership !== "managed" && row.status !== "deleted"
    )) {
      // The provider object remains intact. `orphaned` preserves that fact in
      // the purge report until the user separately deletes Cognia metadata.
      await setSiteResourceStatus(resource.id, "orphaned", this.deps.now())
    }

    const entries = await this.readEntries(site, client)
    const retained = new Set<string>()
    const live = async () =>
      (await listSiteResources(site.id)).filter(
        (row) =>
          row.ownership === "managed" &&
          row.status !== "deleted" &&
          !retained.has(row.id) &&
          !CONTAINED_IN_WORKER.has(row.kind)
      )
    let remaining = await live()
    while (remaining.length > 0) {
      const purgeable = remaining.filter(
        (resource) => !remaining.some((other) => other.dependencies.includes(resource.id))
      )
      if (purgeable.length === 0) {
        throw new Error("Site resource dependency graph cannot be purged")
      }
      for (const resource of purgeable) {
        const { claimed } = await claimSiteResourceDeletion(resource.id, this.deps.now())
        if (!claimed) {
          retained.add(resource.id)
          continue
        }
        await this.deleteManagedResource(site, client, provider, resource, entries)
        await setSiteResourceStatus(resource.id, "deleted", this.deps.now())
      }
      remaining = await live()
    }

    const worker = await getSiteResource(workerResourceId(site))
    const workerGone = worker?.ownership === "managed" && worker.status === "deleted"
    for (const resource of (await listSiteResources(site.id)).filter(
      (row) => CONTAINED_IN_WORKER.has(row.kind) && row.status !== "deleted"
    )) {
      await setSiteResourceStatus(
        resource.id,
        workerGone || !worker ? "deleted" : "orphaned",
        this.deps.now()
      )
    }
  }

  /**
   * Starting a purge moves the Site to `deleting` and refuses while anything
   * else is unfinished; ending it moves the Site to `deleted`, or back to
   * `taken-down`. Each happens in the transaction that records the operation,
   * so the Site is never left in `deleting` with no purge behind it.
   */
  async purge(siteId: string): Promise<void> {
    const { site, client } = await this.client(siteId)
    assertSiteAuthoringCapability(site.authoringPolicy, this.deps.actorAccountId, "manage")
    if (site.lifecycle !== "taken-down") throw new Error("Site must be taken down before purge")
    const attempt = (await listSiteOperations(site.id)).filter(
      (operation) => operation.type === "purge"
    ).length
    await this.runOperation({
      site,
      type: "purge",
      idempotencyKey: `purge:${site.id}:${attempt}`,
      payload: { siteId: site.id, attempt },
      action: async (provider) => {
        await this.purgeManagedResources(site, client, provider)
        return () => setSiteLifecycle(site.id, "deleted", this.deps.now())
      },
    })
  }

  /**
   * Resolve every operation waiting on an uncertain provider outcome.
   *
   * Wrapped in an operation of its own. `SiteOperationType` has always carried
   * `"reconcile"` and nothing ever queued one, so reconciliation did real
   * provider round-trips that left no durable trace: a crash mid-reconcile was
   * invisible, and the result was only visible if you happened to be on the
   * operations tab. Now it appears in the journal, feeds recovery, and
   * notifies like everything else.
   *
   * The idempotency key carries a nonce on purpose. `startSiteOperation`
   * returns the existing row for a repeated key and `runOperation` then throws
   * "already succeeded" — a fixed key would make reconciliation a thing you can
   * do exactly once per Site, forever.
   */
  async reconcile(siteId: string): Promise<{ resolved: number; remaining: number }> {
    const { site, client } = await this.client(siteId, true)
    assertSiteAuthoringCapability(site.authoringPolicy, this.deps.actorAccountId, "manage")
    return this.runOperation({
      site,
      type: "reconcile",
      idempotencyKey: `reconcile:${site.id}:${this.deps.newId("run")}`,
      payload: { siteId: site.id },
      action: async () => {
        const outcome = await this.reconcileWaiting(site.id, client)
        return async () => outcome
      },
    })
  }

  /**
   * Work through the waiting operations one at a time, each under its own
   * lease, exactly as if it were being carried out: its writes are tracked,
   * and its result is recorded with its completion.
   */
  private async reconcileWaiting(
    siteId: string,
    client: CloudflareClient
  ): Promise<{ resolved: number; remaining: number }> {
    const waiting = (await listSiteOperations(siteId)).filter(
      (operation) => operation.status === "waiting-reconcile"
    )
    let resolved = 0
    for (const { id, type } of waiting) {
      const operation = await takeOverSiteOperation({
        operationId: id,
        leaseOwner: this.deps.leaseOwner,
        leaseMs: this.leaseMsFor(type),
        now: this.deps.now(),
      })
      const site = await getSiteProject(siteId)
      // Another window is on it, or already settled it.
      if (!operation || !site) continue
      try {
        await this.runClaimed(
          operation,
          (provider) => this.reconcileOne(site, client, provider, operation),
          { reconciling: true }
        )
        resolved += 1
      } catch (error) {
        // Settled: the provider state is known and is not what was asked for,
        // so the operation ended failed with the reason. Anything else goes
        // back to waiting, and the caller can retry once Cloudflare converges.
        if (error instanceof SiteOperationSettled) resolved += 1
      }
    }
    return { resolved, remaining: waiting.length - resolved }
  }

  private reconcileOne(
    site: SiteProjectRow,
    client: CloudflareClient,
    provider: ProviderWrites,
    operation: SiteOperationRow
  ): Promise<() => Promise<unknown>> {
    const payload = operationPayload(operation)
    switch (operation.type) {
      case "provision":
        return this.reconcileProvision(site, client, provider, payload)
      case "upload":
        return this.reconcileUpload(site, client, payload)
      case "deploy":
        return this.reconcileDeploy(site, client, provider, operation)
      case "domain":
        return this.reconcileDomain(site, client, provider, payload)
      case "access":
        return this.applyVisitorAccess(
          site,
          client,
          provider,
          (payload as { policy: SiteVisitorPolicy }).policy
        )
      case "takedown":
        return this.closeEntries(site, client, provider).then(
          () => () => recordSiteTakedown({ siteId: site.id, now: this.deps.now() })
        )
      case "restore":
        return this.restoreEntriesAndTraffic(site, client, provider)
      case "purge":
        return this.purgeManagedResources(site, client, provider).then(
          () => () => setSiteLifecycle(site.id, "deleted", this.deps.now())
        )
      default:
        throw new Error(`Site operation type cannot be reconciled: ${operation.type}`)
    }
  }

  private async reconcileProvision(
    site: SiteProjectRow,
    client: CloudflareClient,
    provider: ProviderWrites,
    payload: Record<string, unknown>
  ): Promise<() => Promise<unknown>> {
    const { kind, resourceName } = payload
    if ((kind !== "d1" && kind !== "r2") || typeof resourceName !== "string") {
      throw new Error("Site provision reconciliation payload is invalid")
    }
    const providerId = await this.findBindingAtProvider(site, client, { kind, resourceName })
    // Claiming by name is sound only because the name was free when this
    // operation set out to create it.
    if (!providerId || !provider.created(`${BINDING_RESOURCE[kind]}:${resourceName}`)) {
      throw new Error("Cloudflare binding has not converged")
    }
    return () => this.recordBinding(site, { kind, resourceName, ownership: "managed" }, providerId)
  }

  private async reconcileUpload(
    site: SiteProjectRow,
    client: CloudflareClient,
    payload: Record<string, unknown>
  ): Promise<() => Promise<unknown>> {
    const versionId = typeof payload.versionId === "string" ? payload.versionId : ""
    const version = await getSiteVersion(versionId)
    if (!version || version.siteId !== site.id || !version.artifactDigest) {
      throw new Error("Site upload reconciliation version is invalid")
    }
    const strings = (value: unknown) =>
      Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []
    const removedSecrets = strings(payload.removedSecrets)
    const tag = versionTag(version.id)
    const providerId = await this.uploadedVersionId(site, client, tag, removedSecrets.length > 0)
    if (!providerId) {
      if (
        removedSecrets.length > 0 &&
        (await this.versionsBackTo(site, client, tag)).some(
          (row) => row.annotations?.["workers/tag"] === tag
        )
      ) {
        throw new SiteOperationSettled(
          `Cloudflare saved the version but ${removedSecrets.join(", ")} was never removed from it; upload it again.`
        )
      }
      throw new Error("Cloudflare version has not converged")
    }
    return () =>
      this.recordUpload(site, version, providerId, {
        bindingIds: strings(payload.bindingIds),
        secretKeys: strings(payload.secretKeys),
        removedSecrets,
      })
  }

  /**
   * Settle a deployment whose outcome was not seen.
   *
   * Cloudflare documents the FIRST deployment in the list as the one serving
   * traffic. Matching any deployment that ever contained the version marked a
   * historical deployment — or a 10 % split — as live.
   */
  private async reconcileDeploy(
    site: SiteProjectRow,
    client: CloudflareClient,
    provider: ProviderWrites,
    operation: SiteOperationRow
  ): Promise<() => Promise<unknown>> {
    const { providerVersionId } = operationPayload(operation)
    const local = operation.deploymentId
      ? await getSiteDeployment(operation.deploymentId)
      : undefined
    const version = local && (await getSiteVersion(local.versionId))
    if (!version) throw new Error("Site deployment reconciliation payload is invalid")
    const deployments = await client.listDeployments(
      site.providerConfig.accountId,
      site.providerConfig.workerName
    )
    const current = deployments[0]
    const servesVersion =
      current?.versions.length === 1 &&
      current.versions[0].version_id === providerVersionId &&
      current.versions[0].percentage === 100
    const isOurs = local.providerDeploymentId
      ? current?.id === local.providerDeploymentId
      : servesVersion
    if (current && isOurs) {
      return this.finishDeployment(
        site,
        client,
        provider,
        { id: local.id, providerDeploymentId: current.id },
        await this.planEntries(site, client, provider, version.build.routes)
      )
    }
    if (deployments.some((deployment) => deployment.id === local.providerDeploymentId)) {
      throw new SiteOperationSettled(
        "A later deployment replaced this one before Cognia confirmed it"
      )
    }
    throw new Error("Cloudflare deployment has not converged")
  }

  private async reconcileDomain(
    site: SiteProjectRow,
    client: CloudflareClient,
    provider: ProviderWrites,
    payload: Record<string, unknown>
  ): Promise<() => Promise<unknown>> {
    if (typeof payload.hostname === "string") {
      const { hostname } = payload
      const domain = await this.domainAt(site, client, hostname)
      if (!domain) throw new Error("Cloudflare custom domain has not converged")
      if (domain.service !== site.providerConfig.workerName) {
        throw new SiteOperationSettled(
          `${hostname} serves Worker ${domain.service}; Cognia did not attach it`
        )
      }
      return this.domainAdded(
        site,
        await this.readEntries(site, client),
        domain,
        provider.created(domainKey(hostname)) ? "managed" : "adopted"
      )
    }
    const resource =
      typeof payload.resourceId === "string" ? await getSiteResource(payload.resourceId) : undefined
    if (!resource) throw new Error("Site domain resource not found")
    return this.detachSiteDomain(site, client, provider, resource)
  }
}

function mintedCredentialPrefix(siteId: string, revisionId: string): string {
  return `environment:${siteId}:${revisionId}:`
}
