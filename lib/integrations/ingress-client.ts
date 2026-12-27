import {
  explicitHostPersonalSinkContext,
  unverifiedPersonalSinkContext,
} from "@/lib/execution/personal-sink"
import { collectPages, type Page, type PageRequest } from "@/lib/tauri/companion-paging"
import { TimeoutError, withTimeout } from "@cognia/primitives/with-timeout"
import { createDiagnostic } from "@cognia/diagnostics"
import { detectPlatform } from "@/lib/platform/detect"
import { transport } from "@/lib/tauri"
import Dexie from "dexie"
import { captureDatabaseScope, getDb, type DatabaseScopeSnapshot } from "@/lib/db/schema"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { sweepExpiredSyncLeases } from "@/lib/db/sync-leases"
import { withSyncLease, type SyncLease } from "@/lib/external-services/sync-lease"
import { dispatchDiagnostic } from "@/lib/diagnostics/bus"
import { appendIntegrationAudit, getIntegrationIngressEndpoint } from "@/lib/db/integrations"
import { publishIntegrationEvent } from "./events"
import { githubDeliveryAccount, type UnclaimedGithubDelivery } from "./github-app-endpoint"
import {
  getIntegrationEventNormalizer,
  getRegisteredIntegration,
  subscribeIntegrationRegistry,
} from "./registry"
import type {
  IntegrationIngressDeadLetter,
  IntegrationIngressDeadLetterDetail,
  IntegrationIngressVerification,
  IntegrationIngressEndpoint,
  IntegrationVerifiedDelivery,
} from "@cognia/plugin-contract/types/plugin/plugin-integration"

interface IngressRouteInput {
  routeId: string
  pluginId: string
  integrationId: string
  accountId: string
  subscriptionId?: string
  path: string
  verification: IntegrationIngressVerification & { secretHandle: string }
  deliveryIdHeader?: string
  eventTypeHeader?: string
  enabled: boolean
}

/** A spooled delivery this Host holds until it settles it with the token. */
interface ClaimedDelivery extends IntegrationVerifiedDelivery {
  claimToken: string
  /** Epoch milliseconds; the Host's own clock. */
  claimExpiresAt: number
}

type IngressDeliveryStage = "startup" | "route" | "normalize" | "publish" | "acknowledge"

function reportIngressFailure(
  delivery: Pick<IntegrationVerifiedDelivery, "routeId" | "deliveryId">,
  stage: IngressDeliveryStage,
  error: unknown
): void {
  dispatchDiagnostic(
    createDiagnostic("serverError", {
      source: "connector",
      message: error instanceof Error ? error.message : String(error),
      meta: {
        extra: {
          stage,
          routeId: delivery.routeId,
          deliveryId: delivery.deliveryId,
        },
      },
    }),
    { kind: "background" },
    // Route setup and acknowledgements are Host transport; plugin handlers may echo run output.
    stage === "normalize" || stage === "publish"
      ? unverifiedPersonalSinkContext("integration ingress handler error has no retained producer")
      : explicitHostPersonalSinkContext("background-service")
  )
}

function supportsIntegrationExecution(): boolean {
  const platform = detectPlatform()
  return platform === "tauri" || platform === "headless"
}

/** Ordinary disable/reload keeps the encrypted spool; terminal access removal purges it. */
export async function unregisterIngress(
  endpoint: Pick<IntegrationIngressEndpoint, "routeId">,
  options: { purge?: boolean } = {}
): Promise<void> {
  if (!supportsIntegrationExecution()) return
  await transport.call("integration_ingress_unregister", {
    routeId: endpoint.routeId,
    ...(options.purge ? { purge: true } : {}),
  })
  registeredRoutes.delete(endpoint.routeId)
}

/** Resolve the local/tunnel URL for a registered Integration ingress route. */
export async function getIntegrationIngressPublicUrl(routeId: string): Promise<string | undefined> {
  if (!supportsIntegrationExecution()) return undefined
  return transport
    .call<string | null>("integration_ingress_get_url", { routeId })
    .then((value) => value ?? undefined)
}

/**
 * One run at a time. A call while one is going makes it run once more when it
 * is done, and its promise covers that second run, so a caller always sees the
 * effect of what it changed before it called.
 */
function singleFlight<T>(run: () => Promise<T>): () => Promise<T> {
  let running: Promise<T> | undefined
  let again = false
  const loop = async (): Promise<T> => {
    try {
      for (;;) {
        again = false
        const outcome = await run().then(
          (value) => ({ value }),
          (error: unknown) => ({ error })
        )
        if (again) continue
        if ("error" in outcome) throw outcome.error
        return outcome.value
      }
    } finally {
      running = undefined
    }
  }
  return () => {
    if (running) again = true
    else running = loop()
    return running
  }
}

/** The accounts of this database by the route they receive at. Several can share one endpoint. */
async function accountsByRoute(): Promise<Map<string, IntegrationAccountRow[]>> {
  const routes = new Map<string, IntegrationAccountRow[]>()
  for (const account of await getDb().integrationAccounts.toArray()) {
    const routeId = account.ingressEndpoint?.routeId
    if (routeId) routes.set(routeId, [...(routes.get(routeId) ?? []), account])
  }
  return routes
}

/** Whether a person left this account and its endpoint switched on. */
function receives(account: IntegrationAccountRow): boolean {
  return account.enabled && account.ingressEndpoint?.enabled === true
}

/** Whether a delivery for this account can be handled at this moment. */
function canHandle(account: IntegrationAccountRow): boolean {
  return (
    receives(account) &&
    getIntegrationEventNormalizer(account.pluginId, account.integrationId) !== undefined
  )
}

/**
 * The account a delivery belongs to, out of the ones that share its endpoint.
 * `undefined` when none of them is meant.
 */
function resolveDeliveryAccount(
  delivery: ClaimedDelivery,
  sharing: readonly IntegrationAccountRow[]
): IntegrationAccountRow | UnclaimedGithubDelivery | undefined {
  return githubDeliveryAccount(delivery, sharing) ?? sharing.find(canHandle) ?? sharing[0]
}

/** Settle a delivery about an installation nobody added here: on record, and done. */
async function ignoreDelivery(
  delivery: ClaimedDelivery,
  { unclaimedInstallation }: UnclaimedGithubDelivery,
  { pluginId, integrationId }: IntegrationAccountRow
): Promise<void> {
  await appendIntegrationAudit({
    pluginId,
    integrationId,
    kind: "github.delivery.unclaimed",
    outcome: "skipped",
    detail: {
      installationId: unclaimedInstallation,
      deliveryId: delivery.deliveryId,
      event: delivery.eventType,
    },
  })
  await transport.call<boolean>("integration_ingress_ack", {
    routeId: delivery.routeId,
    deliveryId: delivery.deliveryId,
    claimToken: delivery.claimToken,
  })
}

/** What the listener should have for a route, or `undefined` while no loaded plugin defines it. */
function routeInput(
  routeId: string,
  sharing: readonly IntegrationAccountRow[]
): IngressRouteInput | undefined {
  // A receiving account decides first: a paused one may hold an older secret.
  for (const account of [...sharing].sort((a, b) => Number(receives(b)) - Number(receives(a)))) {
    const ingress = getRegisteredIntegration(account.pluginId, account.integrationId)?.definition
      .ingress
    if (!ingress) continue
    return {
      routeId,
      pluginId: account.pluginId,
      integrationId: account.integrationId,
      accountId: account.id,
      path: routeId,
      verification: {
        ...ingress.verification,
        secretHandle: account.ingressEndpoint!.secretHandle,
      },
      deliveryIdHeader: ingress.deliveryIdHeader,
      eventTypeHeader: ingress.eventTypeHeader,
      // A paused route stays registered: the listener then answers that it is
      // disabled, and takes nothing in.
      enabled: sharing.some(receives),
    }
  }
  return undefined
}

/** Some routes could not be brought in line. The next sync tries those again. */
export class IngressRouteSyncError extends Error {
  constructor(readonly failures: ReadonlyMap<string, unknown>) {
    const reasons = [...failures.values()].map((error) =>
      error instanceof Error ? error.message : String(error)
    )
    super(`Integration ingress routes failed: ${[...new Set(reasons)].join("; ")}`)
    this.name = "IngressRouteSyncError"
  }
}

/** What the listener last accepted for each route, as sent. */
const registeredRoutes = new Map<string, string>()

/**
 * Bring the listener's routes in line with the accounts and the loaded plugins.
 * Only what differs is sent, so a route that failed is tried again by the next
 * call while the others keep working. Rejects when a route could not be
 * brought in line; otherwise answers how many routes there are.
 */
export const syncIntegrationIngressRoutes = singleFlight(async (): Promise<number> => {
  if (!supportsIntegrationExecution()) return 0
  const wanted = new Map<string, IngressRouteInput>()
  for (const [routeId, sharing] of await accountsByRoute()) {
    const input = routeInput(routeId, sharing)
    if (input) wanted.set(routeId, input)
  }
  const failures = new Map<string, unknown>()
  for (const routeId of [...registeredRoutes.keys()]) {
    if (wanted.has(routeId)) continue
    await unregisterIngress({ routeId }).catch((error) => failures.set(routeId, error))
  }
  for (const [routeId, input] of wanted) {
    const sent = JSON.stringify(input)
    if (registeredRoutes.get(routeId) === sent) continue
    try {
      await transport.call("integration_ingress_register", { input })
      registeredRoutes.set(routeId, sent)
    } catch (error) {
      registeredRoutes.delete(routeId)
      failures.set(routeId, error)
    }
  }
  if (failures.size > 0) throw new IngressRouteSyncError(failures)
  return wanted.size
})

const INGRESS_PAGE_SIZE = 100
/** Time one delivery may take. A plugin that never answers must not hold up the queue. */
export const INGRESS_DELIVERY_TIMEOUT_MS = 60_000
/** A long backlog is worked off in slices, so the interface stays responsive. */
const DRAIN_SLICE_MS = 5_000
const DRAIN_REST_MS = 500

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Hand a delivery back. `release`: it was never tried, so it keeps its attempts. */
async function giveBack(delivery: ClaimedDelivery, release: boolean): Promise<void> {
  await transport.call<boolean>("integration_ingress_nack", {
    routeId: delivery.routeId,
    deliveryId: delivery.deliveryId,
    claimToken: delivery.claimToken,
    ...(release ? { release: true } : {}),
  })
}

/** Turn one delivery into stored events. Nothing is stored once `signal` has aborted. */
async function publishDelivery(
  delivery: ClaimedDelivery,
  account: IntegrationAccountRow,
  signal: AbortSignal,
  lease: SyncLease | undefined,
  enter: (stage: IngressDeliveryStage) => void
): Promise<void> {
  const normalizer = getIntegrationEventNormalizer(account.pluginId, account.integrationId)
  if (!normalizer) throw new Error("Integration ingress normalizer is unavailable")
  enter("normalize")
  // The claim is the Host's; plugin code gets the delivery alone.
  const { claimToken: _token, claimExpiresAt: _expiry, ...verified } = delivery
  const normalized = await normalizer(verified, {
    pluginId: account.pluginId,
    integrationId: account.integrationId,
    accountId: account.id,
  })
  signal.throwIfAborted()
  enter("publish")
  if (lease) await lease.commit([], async () => undefined)
  for (const event of Array.isArray(normalized) ? normalized : [normalized]) {
    if (lease) await publishIntegrationEvent(account.pluginId, event, { syncLease: lease })
    else await publishIntegrationEvent(account.pluginId, event)
  }
}

/** Handle one claimed delivery and settle it. Resolves to whether it was handled. */
async function processDelivery(
  delivery: ClaimedDelivery,
  account: IntegrationAccountRow | undefined,
  lease?: SyncLease
): Promise<boolean> {
  let stage: IngressDeliveryStage = "route"
  const giveUp = new AbortController()
  try {
    if (!account) {
      throw new Error(
        `Integration ingress route "${delivery.routeId}" has no account for this event`
      )
    }
    await withTimeout(
      publishDelivery(delivery, account, giveUp.signal, lease, (next) => {
        stage = next
      }),
      INGRESS_DELIVERY_TIMEOUT_MS,
      `Integration ingress ${account.integrationId}`
    )
    stage = "acknowledge"
    if (lease) await lease.commit([], async () => undefined)
    return await transport.call<boolean>("integration_ingress_ack", {
      routeId: delivery.routeId,
      deliveryId: delivery.deliveryId,
      claimToken: delivery.claimToken,
    })
  } catch (error) {
    giveUp.abort(error)
    // A drain that lost its connection lease must not settle anything.
    if (lease?.signal.aborted) throw error
    if (lease) await lease.commit([], async () => undefined)
    reportIngressFailure(delivery, stage, error)
    await giveBack(delivery, false)
    if (error instanceof TimeoutError) throw error
    return false
  }
}

/**
 * Work through one account's share of a page in order. What cannot be handled
 * now goes back untried: an account paused meanwhile, a plugin that left, a
 * claim about to end, the rest of the page after a plugin stopped answering.
 */
async function processLane(
  lane: ReadonlyArray<{ delivery: ClaimedDelivery; account: IntegrationAccountRow | undefined }>,
  scope: DatabaseScopeSnapshot,
  lease?: SyncLease
): Promise<number> {
  let handled = 0
  let stopped = false
  for (const { delivery, account } of lane) {
    const inTime = delivery.claimExpiresAt - Date.now() > INGRESS_DELIVERY_TIMEOUT_MS
    if (stopped || !inTime || !scope.isActive() || (account && !canHandle(account))) {
      await giveBack(delivery, true)
      continue
    }
    try {
      if (await processDelivery(delivery, account, lease)) handled += 1
    } catch (error) {
      if (!(error instanceof TimeoutError)) throw error
      stopped = true
    }
  }
  return handled
}

/** Accounts work side by side, so a slow one delays only itself. */
async function processPage(
  page: readonly ClaimedDelivery[],
  routes: ReadonlyMap<string, IntegrationAccountRow[]>
): Promise<number> {
  const scope = captureDatabaseScope()
  type Entry = { delivery: ClaimedDelivery; account: IntegrationAccountRow | undefined }
  const lanes = new Map<string, { connectionId?: string; entries: Entry[] }>()
  for (const delivery of page) {
    const sharing = routes.get(delivery.routeId) ?? []
    const account = resolveDeliveryAccount(delivery, sharing)
    if (account && "unclaimedInstallation" in account) {
      await ignoreDelivery(delivery, account, sharing[0]).catch((error: unknown) =>
        reportIngressFailure(delivery, "acknowledge", error)
      )
      continue
    }
    const connectionId = account?.connectionId
    const key = connectionId ?? account?.id ?? delivery.routeId
    const lane = lanes.get(key) ?? { connectionId, entries: [] }
    lane.entries.push({ delivery, account })
    lanes.set(key, lane)
  }
  const outcomes = await Promise.allSettled(
    [...lanes.values()].map(async ({ connectionId, entries }) => {
      if (!connectionId) return processLane(entries, scope)
      const handled = await withSyncLease(connectionId, "ingress", (lease) =>
        processLane(entries, scope, lease)
      )
      if (handled !== null) return handled
      // The connection is busy or gone; its deliveries wait for the next pass.
      for (const { delivery } of entries) await giveBack(delivery, true)
      return 0
    })
  )
  const failed = outcomes.find((outcome) => outcome.status === "rejected")
  if (failed) throw failed.reason
  return outcomes.reduce(
    (sum, outcome) => sum + (outcome.status === "fulfilled" ? outcome.value : 0),
    0
  )
}

/**
 * Handle every waiting delivery that can be handled now. Deliveries of paused
 * accounts and of plugins that are not loaded are never claimed. One drain
 * runs at a time; a wake during it makes it look once more.
 */
export const drainIntegrationIngress = singleFlight(async (): Promise<number> => {
  if (!supportsIntegrationExecution()) return 0
  await sweepExpiredSyncLeases()
  let handled = 0
  let sliceStart = Date.now()
  for (;;) {
    const routes = await accountsByRoute()
    const routeIds = [...routes].filter(([, sharing]) => sharing.some(canHandle)).map(([id]) => id)
    if (routeIds.length === 0) return handled
    const page = await transport.call<ClaimedDelivery[]>("integration_ingress_poll", {
      routeIds,
      limit: INGRESS_PAGE_SIZE,
    })
    handled += await processPage(page, routes)
    if (page.length < INGRESS_PAGE_SIZE) return handled
    if (Date.now() - sliceStart < DRAIN_SLICE_MS) {
      await pause(0)
    } else {
      await pause(DRAIN_REST_MS)
      sliceStart = Date.now()
    }
  }
})

/** A dead letter with what a person needs to decide about it. */
export interface IngressDeadLetter extends IntegrationIngressDeadLetter {
  /** `bodyMissing`: the stored content is gone, so only the sender can deliver it again. */
  reason: "attemptsExhausted" | "bodyMissing"
  /** Epoch milliseconds: when it was set aside, and when it is deleted. */
  failedAt: number
  expiresAt: number
}

export interface IngressDeadLetterPage extends Page<IngressDeadLetter> {
  /** All dead letters of the account's endpoint. */
  total: number
  /** Events of the endpoint that still wait. */
  waiting: number
}

export type IngressRequeueOutcome = "requeued" | "notFound" | "queueFull" | "bodyMissing"

async function accountRoute(pluginId: string, accountId: string): Promise<string | undefined> {
  return (await getIntegrationIngressEndpoint(pluginId, accountId))?.routeId
}

async function requireAccountRoute(
  pluginId: string,
  accountId: string,
  routeId: string
): Promise<void> {
  if ((await accountRoute(pluginId, accountId)) !== routeId) {
    throw new Error(`Integration ingress route "${routeId}" does not belong to account`)
  }
}

/** One page of an account's dead letters, the newest failure first. */
export async function listIntegrationIngressDeadletterPage(
  pluginId: string,
  accountId: string,
  request: PageRequest = {}
): Promise<IngressDeadLetterPage> {
  const routeId = supportsIntegrationExecution()
    ? await accountRoute(pluginId, accountId)
    : undefined
  if (!routeId) return { items: [], total: 0, waiting: 0 }
  return transport.call<IngressDeadLetterPage>("integration_ingress_deadletters", {
    routeId,
    ...request,
  })
}

/** Every dead letter of an account. The Host keeps a bounded number, so this ends. */
export async function listIntegrationIngressDeadletters(
  pluginId: string,
  accountId: string
): Promise<IntegrationIngressDeadLetter[]> {
  return collectPages((pageToken) =>
    listIntegrationIngressDeadletterPage(pluginId, accountId, { pageSize: 500, pageToken })
  )
}

/** Try a dead letter again. The answer says why it stayed when it did. */
export async function retryIntegrationIngressDeadletter(
  pluginId: string,
  accountId: string,
  routeId: string,
  deliveryId: string
): Promise<IngressRequeueOutcome> {
  if (!supportsIntegrationExecution()) return "notFound"
  await requireAccountRoute(pluginId, accountId, routeId)
  const outcome = await transport.call<IngressRequeueOutcome>("integration_ingress_requeue", {
    routeId,
    deliveryId,
  })
  if (outcome === "requeued") drainInBackground("requeue")
  return outcome
}

export async function requeueIntegrationIngressDeadletter(
  pluginId: string,
  accountId: string,
  routeId: string,
  deliveryId: string
): Promise<boolean> {
  return (
    (await retryIntegrationIngressDeadletter(pluginId, accountId, routeId, deliveryId)) ===
    "requeued"
  )
}

export async function getIntegrationIngressDeadletter(
  pluginId: string,
  accountId: string,
  routeId: string,
  deliveryId: string
): Promise<IntegrationIngressDeadLetterDetail | undefined> {
  if (!supportsIntegrationExecution()) return undefined
  await requireAccountRoute(pluginId, accountId, routeId)
  return transport.call<IntegrationIngressDeadLetterDetail | undefined>(
    "integration_ingress_deadletter",
    { routeId, deliveryId }
  )
}

/** Backstop for a missed wake: a delivery waiting out its backoff, a route the
 * listener refused, or a wake raised while the webview was reloading. */
export const INGRESS_DRAIN_INTERVAL_MS = 30_000
/** A plugin reload leaves the registry and comes back within one tick or two;
 * its route must not be taken down in between. */
export const REGISTRY_SETTLE_MS = 1_000

function drainInBackground(origin: string): void {
  void drainIntegrationIngress().catch((error) =>
    reportIngressFailure({ routeId: "runtime", deliveryId: origin }, "route", error)
  )
}

/**
 * Install the ingress runtime. It returns at once; everything it starts runs
 * and fails on its own.
 *
 *  - The wake subscription comes first: a delivery accepted before it exists
 *    would wait for the next timer.
 *  - Routes follow the account table and the plugin registry, whoever changes
 *    them (the hub, a plugin, a sync, a teardown), and the timer tries again
 *    what the listener refused.
 *  - The timer also drains: a delivery handed back has nothing to wake it once
 *    its backoff passes.
 */
export function installIntegrationIngressRuntime(): () => void {
  if (!supportsIntegrationExecution()) return () => undefined
  let settleTimer: ReturnType<typeof setTimeout> | undefined
  let reported: string | undefined
  const follow = async (origin: string) => {
    try {
      await syncIntegrationIngressRoutes()
      reported = undefined
    } catch (error) {
      // The timer tries again every round; say it once per distinct failure.
      const message = error instanceof Error ? error.message : String(error)
      if (message !== reported) {
        reportIngressFailure({ routeId: "runtime", deliveryId: origin }, "startup", error)
      }
      reported = message
    }
    drainInBackground(origin)
  }
  const unsubscribeWake = transport.subscribe("integration:delivery-available", () =>
    drainInBackground("subscription")
  )
  const accounts = Dexie.liveQuery(async () => {
    const rows = await getDb().integrationAccounts.toArray()
    return JSON.stringify(rows.map((row) => [row.id, receives(row), row.ingressEndpoint]))
  }).subscribe({
    next: (() => {
      let last: string | undefined
      return (current: string) => {
        if (current !== last) void follow("accounts")
        last = current
      }
    })(),
    error: (error: unknown) =>
      reportIngressFailure({ routeId: "runtime", deliveryId: "accounts" }, "startup", error),
  })
  const unsubscribeRegistry = subscribeIntegrationRegistry(() => {
    clearTimeout(settleTimer)
    settleTimer = setTimeout(() => void follow("plugins"), REGISTRY_SETTLE_MS)
  })
  const timer = setInterval(() => void follow("interval"), INGRESS_DRAIN_INTERVAL_MS)
  return () => {
    clearInterval(timer)
    clearTimeout(settleTimer)
    unsubscribeRegistry()
    accounts.unsubscribe()
    unsubscribeWake()
    // The next runtime may be another account's; let it state its routes anew.
    registeredRoutes.clear()
  }
}

/**
 * Remove an account for good: its route and everything queued on it, its
 * events and subscriptions, its credential. Actions are cancelled; a write
 * whose outcome is unknown stays on record.
 *
 * The write that records the removal also switches the account off, so nothing
 * arrives any more and a restart at any later step goes on with the rest.
 * Resolves to `false` while a step is still owed; the Host tries it again.
 */
export async function deleteIntegrationAccount(
  pluginId: string,
  accountId: string
): Promise<boolean> {
  const { queueAccessTeardown, runAccessTeardown } =
    await import("@/lib/external-services/access-teardown")
  const target = { kind: "integration-account" as const, pluginId, accountId }
  const db = getDb()
  const queued = await db.transaction(
    "rw",
    db.integrationAccounts,
    db.integrationAudit,
    async () => {
      const account = await db.integrationAccounts.get(accountId)
      if (!account || account.pluginId !== pluginId) return false
      const endpoint = account.ingressEndpoint
      await db.integrationAccounts.update(accountId, {
        enabled: false,
        ...(endpoint ? { ingressEndpoint: { ...endpoint, enabled: false } } : {}),
      })
      await queueAccessTeardown(target, { removeAccounts: true })
      return true
    }
  )
  if (!queued) return true
  return (await runAccessTeardown(target)).failed.length === 0
}
