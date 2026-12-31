/**
 * Outbound delivery runner.
 *
 * Core delivery primitives:
 *   - Per-adapter circuit breaker: trips when failure rate in a sliding window
 *     exceeds the threshold; re-opens after cooldown. While open, due jobs are
 *     DEFERRED (retry after the cooldown ends) — never dead-lettered for the
 *     breaker alone — and breaker deferrals don't consume attempts.
 *   - Per-adapter token bucket: rate limits outbound send attempts (checked
 *     after the atomic claim so a lost claim never wastes a token; a
 *     rate-limit deferral un-claims and refunds the attempt).
 *   - Exponential back-off with jitter: `min(60 000, 1000 * 2^attempts) + jitter`,
 *     backed by the shared `computeBackoffDelay` from `@cognia/primitives`.
 *   - Idempotency dedupe: an in-memory LRU short-circuits retries when the
 *     platform already acked, backed by row-level delivery evidence
 *     (`platformMessageId` + the indexed `idempotencyKey` column) so a
 *     rebooted runner doesn't re-send what a prior session delivered.
 *   - Dead-letter after 5 attempts.
 *   - Stale-claim recovery: `sending` rows orphaned by a crash (claimed but
 *     never settled) are flipped back to `failed` after a 5-minute grace,
 *     on startup and every five minutes thereafter.
 *
 * Ordering and concurrency:
 *   - Per-conversation FIFO: each bounded due batch resolves the true
 *     `orderSeq` head before entering a lane. A lane advances only after its
 *     current head becomes terminal, in bursts capped at the due-batch size;
 *     deferred heads block later siblings. Cross-conversation sends run in
 *     parallel behind the shared platform-send semaphore.
 *
 * Usage:
 *   const controller = new AbortController()
 *   startOutboundRunner({ adapters, signal: controller.signal }).catch(console.error)
 *   // later:
 *   controller.abort()
 */

import Dexie from "dexie"
import * as personalSinkHost from "@/lib/execution/personal-sink"
import {
  personalDisclosureContextForJob,
  commitPersonalDisclosureHistory,
} from "@/lib/execution/personal-disclosure"
import { attachPersonalDisclosure, finishPersonalDisclosureDelivery } from "./personal-disclosure"
import { validateOutboundFeatures } from "./outbound-features"
import { resolveOutboundAssetSegments } from "./outbound-deliverables"
import type { AdapterSendOptions } from "@cognia/plugin-contract/types/connectors/adapter"
import type { PlatformAdapter } from "@cognia/plugin-contract/types/connectors/index"
import { createMutex, computeBackoffDelay } from "@cognia/primitives"
import { isInQuietRange, msUntilQuietRangeEnd } from "@/lib/notifications/policy/quiet-hours"
import { placeMessage } from "./message-placement"
import { connectorVendor } from "./vendor-contribution"
import { movedApprovalClosed } from "./hitl/moved-approval"
import {
  checkConnectorPersonalSink,
  narrowPersonalDelivery,
  sendPersonalDeliveryNotice,
} from "./personal-delivery"
import {
  checkPersonalSink,
  withPersonalSinkAttempt,
  recordPersonalSinkReceipt,
} from "@/lib/execution/personal-sink"
import {
  CONNECTION_OFF_ERROR,
  KEPT_AS_RECORD_ERROR,
  listWaitingAiReplies,
  listUnsettledCardIds,
  expirePendingReceipts,
  deleteOutboundJob,
  listDueConversationHeads,
  peekNextWakeAt,
  heldBy as holdsOutboundClaim,
  readOutboundJobCardLifecycle,
  subscribeOutboundEnqueued,
  subscribePendingCardSettlement,
  markSending,
  markSent,
  markAwaitingDeliveryReceipt,
  holdOutboundForAuthorization,
  markFailed,
  markDeliveryUnknown,
  markDeadlettered,
  OutboundSourceChangedError,
  unclaimSending,
  recoverStaleSendingJobs,
  recordNotFoundOnPlatform,
  resolveUnknownDelivery,
  listAwaitingDeliveryVerdict,
  reconcileOutboundJobExecutions,
  chosenIdempotencyKey,
  findDeliveredByIdempotencyKey,
  findNextActiveOutboundSibling,
  isActiveOutboundRow,
  isOutboundTerminal,
  listActiveReroutes,
  recordOutboundHookRan,
  OUTBOUND_DUE_BATCH_SIZE,
  updateOutboundAuthorization,
} from "@/lib/db/outbound-jobs"
import { isOwnedElsewhere } from "@/lib/placement/ownership"
import { offPeriodHold, queuedAt, type OffPeriodHold } from "./off-period"
import { resolveInboxSuppression } from "./policy-resolve"
import { transitionIntent } from "@/lib/db/notification-delivery"
import { cancelTimersFor } from "@/lib/db/notification-timers"
import {
  ConnectorDeliveryDeniedError,
  enqueueGoverned as enqueueOutbound,
  noticeStandingOf,
} from "@/lib/connectors/delivery-gateway"
import { getDb } from "@/lib/db/schema"
import { getAdapterInstance } from "@/lib/db/adapter-instances"
import type {
  AdapterInstanceRow,
  ConversationOverrideRow,
  OutboundJobRow,
} from "@/lib/db/connector-types"
import { readForResolution, wakeSnoozedConversations } from "@/lib/db/conversation-overrides"
import { appendAudit } from "./audit"
import { enforceTwinDisclosureFromProvenance } from "@/lib/twin/outbound-disclosure"
import { trackInboxEvent } from "@/lib/telemetry/inbox-events"
import { trackEvent } from "@/lib/telemetry/events/track-event"
import { getPluginEventHooks } from "@/lib/plugin/messaging/hooks-system"
import { hasNoLeakingPiiDeep } from "@cognia/redact"
import {
  parseConversationKey,
  buildConversationKey,
} from "@cognia/plugin-contract/types/connectors/event"
import { isReauthCode } from "@cognia/plugin-contract/types/connectors/outbound"
import type { MessageSegment } from "@cognia/plugin-contract/types/connectors/segment"
import {
  createCircuitBreaker,
  type CircuitBreaker,
} from "@cognia/plugin-contract/lib/connectors/circuit-breaker"
import { createTokenBucket, type TokenBucket } from "./rate-limit"
import { sanitizeOutboundTuning } from "./outbound-tuning"
import { recordDeliveredMessage, recordDelivery } from "./delivered-messages"
import { askPlatform, canAskPlatform } from "./unknown-delivery"
import { prepareDraftRow } from "@/lib/db/connector-drafts"
import {
  CONVERSATION_TAKEN_OVER,
  readConversationReplyPolicy,
  replyDraftRequest,
} from "./held-reply"
import type {
  DeliveryDecision,
  DeliveryPlanInput,
  OutboundAuthorization,
} from "@/lib/policy/action-review/plan-delivery"
import type { OutboundSettingsLike } from "@/lib/policy/action-review/plan-context"
import {
  ACTION_REVIEW_AUTHORITIES,
  ACTION_REVIEW_GRANT_SCOPES,
} from "@cognia/agent-config-types/action-review"
import type { AdapterRuntimeStateSnapshot } from "@cognia/plugin-contract/lib/connectors/outbound-runner"
export type { AdapterRuntimeStateSnapshot } from "@cognia/plugin-contract/lib/connectors/outbound-runner"

// ── Constants ────────────────────────────────────────────────────────────────

const MAX_ATTEMPTS = 5
const BASE_BACKOFF_MS = 1_000
const MAX_BACKOFF_MS = 60_000
const IDEMPOTENCY_LRU_CAP = 1_000
/**
 * Defer window for muted adapters / conversations. Long mutes are the norm
 * (hours), so re-checking every 5 min is plenty responsive while keeping the
 * defer loop from re-visiting each muted job every minute.
 */
const MUTED_DEFER_MS = 5 * 60_000
/** How often a connection this runner does not own is asked about again, short of a wake. */
const NOT_OWNED_RECHECK_MS = 60_000
/**
 * How long a stopping runner waits for its sends. One that takes longer keeps
 * its claim: its own late answer settles it, or the next runner's recovery does.
 */
export const SHUTDOWN_HANDOFF_MS = 10_000
/** Throttle for drain-pass error audits — one audit row per minute at most. */
const DRAIN_ERROR_AUDIT_THROTTLE_MS = 60_000
/** Pseudo adapter id for runner-level (not adapter-attributable) audit rows. */
const RUNNER_AUDIT_ADAPTER_ID = "__outbound_runner__"
/**
 * Safety-net ceiling on how long the wake-driven loop sleeps when nothing is
 * scheduled. The loop is normally woken precisely (enqueue event or the next
 * retry deadline), so this only bounds the worst case if a wake is ever
 * missed — it is NOT a poll interval. Overridable via `pollIntervalMs`.
 */
const DEFAULT_IDLE_CAP_MS = 60_000

/** How long after a send its platform is asked about it; by then the message shows, if it arrived. */
const PLATFORM_ASK_DELAY_MS = 15_000
/** Between two rounds of asking, and how many rounds a silent platform gets per message. */
const PLATFORM_ASK_INTERVAL_MS = 5 * 60_000
const PLATFORM_ASKS_MAX = 5
export const MAX_ACTIVE_PLATFORM_SENDS = 16
export const STALE_RECOVERY_INTERVAL_MS = 5 * 60_000

// ── LRU map (insertion-order, capped) ────────────────────────────────────────

class LruMap<K, V> {
  private readonly cap: number
  private readonly map: Map<K, V>

  constructor(cap: number) {
    this.cap = cap
    this.map = new Map()
  }

  has(key: K): boolean {
    return this.map.has(key)
  }

  get(key: K): V | undefined {
    return this.map.get(key)
  }

  set(key: K, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key)
    } else if (this.map.size >= this.cap) {
      // Evict oldest (first) entry
      this.map.delete(this.map.keys().next().value as K)
    }
    this.map.set(key, value)
  }

  size(): number {
    return this.map.size
  }
}

// ── Per-conversation FIFO lane ────────────────────────────────────────────────

/**
 * Chains work items for a single conversation so they execute serially,
 * preserving createdAt order while allowing cross-conversation parallelism.
 */
export class ConversationLane {
  // Delegates serialization to the shared async mutex (lib/utils/async-mutex)
  // so the tail-chain pattern lives in one tested place. The lane keeps its
  // fire-and-forget contract: enqueue never rejects (errors are handled inside
  // `work`), so we swallow the mutex result here rather than in the primitive.
  private readonly mutex = createMutex()
  private pending = 0

  constructor(private readonly onIdle: () => void = () => undefined) {}

  /** Enqueue `work` behind the current tail; resolves when it settles. */
  enqueue(work: () => Promise<void>): Promise<void> {
    this.pending += 1
    return this.mutex
      .runExclusive(work)
      .catch(() => {
        // Errors are handled inside `work`; lane must not stall on them.
      })
      .finally(() => {
        this.pending -= 1
        if (this.pending === 0) this.onIdle()
      })
  }

  pendingCount(): number {
    return this.pending
  }
}

class RunnerAbortedError extends Error {
  constructor() {
    super("Outbound runner aborted")
    this.name = "RunnerAbortedError"
  }
}

class PlatformSendSemaphore {
  private active = 0
  private readonly waiters: Array<() => void> = []

  constructor(
    private readonly limit: number,
    private readonly onChange: (active: number) => void
  ) {}

  async run<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw new RunnerAbortedError()
    if (this.active >= this.limit) {
      await new Promise<void>((resolve, reject) => {
        const grant = () => {
          signal?.removeEventListener("abort", onAbort)
          resolve()
        }
        const onAbort = () => {
          const idx = this.waiters.indexOf(grant)
          if (idx >= 0) this.waiters.splice(idx, 1)
          reject(new RunnerAbortedError())
        }
        this.waiters.push(grant)
        signal?.addEventListener("abort", onAbort, { once: true })
      })
    }
    this.active += 1
    this.onChange(this.active)
    try {
      return await work()
    } finally {
      this.active -= 1
      this.onChange(this.active)
      this.waiters.shift()?.()
    }
  }
}

// ── Runner options ────────────────────────────────────────────────────────────

export interface OutboundRunnerOptions {
  /** Current authorization mode; default reads the settings store lazily. */
  settings?: () => OutboundSettingsLike | Promise<OutboundSettingsLike>
  /** Default loads the real planner lazily, avoiding the gateway/runtime cycle. */
  planDelivery?: (input: DeliveryPlanInput) => Promise<DeliveryDecision>
  /**
   * Live adapter lookup. Structurally satisfied by a `Map`, but production
   * callers should pass a getter backed by the bus registry so adapters
   * rebuilt after boot (credential rotation, hot enable) are picked up — a
   * Map snapshotted at boot time delivers through stale instances forever.
   */
  adapters: { get(adapterId: string): PlatformAdapter | undefined }
  /**
   * Optional runtime ownership fence verified immediately before invoking the
   * platform adapter on the wire (e.g. lease still held and adapter still
   * enabled on this host).
   */
  deferAdapter?: (adapterId: string) => boolean
  ownsAdapter?: (adapterId: string) => boolean | Promise<boolean>
  /**
   * Idle-sleep ceiling in ms (default 60 000). The loop is event-driven —
   * it wakes on enqueue and at each retry deadline — so this only caps the
   * worst-case sleep if a wake is missed; it is not a poll interval. Named
   * `pollIntervalMs` for backwards compatibility with existing call-sites
   * and tests (which pass a tiny value to tighten the safety net).
   */
  pollIntervalMs?: number
  /** Cancellation signal — runner exits when this aborts. */
  signal: AbortSignal
  /** Clock injection for circuit breakers and rate limiters. */
  now?: () => number
  /**
   * Jitter factory — returns a random ms to add to the back-off.
   * Default: `() => Math.random() * 500`.
   */
  jitter?: () => number
  /**
   * Fired best-effort after a job is successfully delivered (or served from
   * the idempotency cache), with the delivered conversation key. Production
   * wires this to `ConnectorBus.recordBotReply` so the `cooldown-after-bot-reply`
   * trigger blocker (a default group-chat anti-spam rule) actually has a
   * `lastReplyAt` to read — the bus's policy state has no other writer. Kept
   * as an injected callback so the runner stays decoupled from the bus and
   * unit-testable. Must never throw.
   */
  onDelivered?: (conversationKey: string) => void
  /** Test/diagnostic observer for structural scheduler budgets. */
  onSchedulerState?: (state: {
    activeSends: number
    laneCount: number
    dueBatchSize: number
  }) => void
}

/** How far one pass over a job got, for the error that ends it. */
interface DeliveryPass {
  attempts: number
  /** The claim this pass holds on the row. */
  claimedAt?: number
  /** When the request was handed to the platform. */
  wireStartedAt?: number
}

/** How long the platform takes the same message only once; 0 when it never does. */
function dedupeWindow(
  adapter: PlatformAdapter | undefined,
  request: OutboundJobRow["request"]
): number {
  if (!adapter || request.metadata.larkEphemeral !== undefined) return 0
  // Editing a message to the same content twice changes nothing.
  if (request.editTargetMessageId && typeof adapter.edit === "function") return Infinity
  if (adapter.runtimeCapabilities?.ambiguousDelivery !== "remote_idempotent") return 0
  return connectorVendor(adapter.meta.type)?.dedupeWindowMs ?? Infinity
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** Persisted host claims are unknown at the package boundary. Never cast unchecked. */
function readStoredAuthorization(value: unknown): OutboundAuthorization | undefined {
  if (!isRecord(value)) return undefined
  const optionalString = (record: Record<string, unknown>, key: string) =>
    record[key] === undefined || typeof record[key] === "string"
  let valid = false
  switch (value.kind) {
    case "human":
      valid = ["local-user", "device", "connector-user"].includes(value.actor as string)
      break
    case "origin-reply":
    case "system-notice":
      valid = typeof value.inboundConversationKey === "string"
      break
    case "tool-call":
      valid =
        typeof value.sessionId === "string" &&
        typeof value.toolUseId === "string" &&
        (value.createdConversation === undefined || typeof value.createdConversation === "boolean")
      break
    case "plugin":
      valid = typeof value.pluginId === "string" && optionalString(value, "botRunId")
      break
    case "unattended": {
      const origin = value.origin
      const target = isRecord(origin) ? origin.originThread : undefined
      valid =
        typeof value.ownerRef === "string" &&
        optionalString(value, "sessionId") &&
        (origin === undefined ||
          (isRecord(origin) &&
            optionalString(origin, "rootSessionId") &&
            optionalString(origin, "instructionEpoch") &&
            (target === undefined ||
              (isRecord(target) &&
                [
                  "conversation",
                  "person",
                  "mail",
                  "repository",
                  "site",
                  "public",
                  "unknown",
                ].includes(target.kind as string) &&
                typeof target.channel === "string" &&
                typeof target.recipient === "string" &&
                optionalString(target, "thread"))))) &&
        (value.policyGrants === undefined ||
          (Array.isArray(value.policyGrants) &&
            value.policyGrants.every(
              (grant) =>
                isRecord(grant) &&
                typeof grant.policyRef === "string" &&
                (Array.isArray(grant.fingerprints) || grant.fingerprints instanceof Set) &&
                [...grant.fingerprints].every((fp) => typeof fp === "string")
            )))
      break
    }
    case "rerouted": {
      const from = value.from
      if (!isRecord(from) || typeof from.conversationKey !== "string") break
      const by = from.authorizedBy
      const provenance = from.provenance
      valid =
        (by === undefined ||
          (isRecord(by) &&
            ACTION_REVIEW_AUTHORITIES.some((authority) => authority === by.authority) &&
            optionalString(by, "receiptId") &&
            optionalString(by, "policyRef") &&
            (by.grantScope === undefined ||
              ACTION_REVIEW_GRANT_SCOPES.some((scope) => scope === by.grantScope)))) &&
        (provenance === undefined ||
          (isRecord(provenance) &&
            provenance.schemaVersion === 1 &&
            ["shadow", "enforce"].includes(provenance.mode as string) &&
            ["allow", "draft", "deny", "unplanned", "exempt"].includes(provenance.plan as string) &&
            typeof provenance.policyVersion === "string" &&
            typeof provenance.plannedAt === "number" &&
            optionalString(provenance, "receiptId")))
      break
    }
  }
  return valid ? (value as unknown as OutboundAuthorization) : undefined
}

// ── Per-adapter state ────────────────────────────────────────────────────────

interface AdapterState {
  retryAfterUntil?: number
  breaker: CircuitBreaker
  bucket: TokenBucket
  /**
   * Serialized effective tuning this state was built with. When the
   * adapter row's tuning changes mid-run, the runner rebuilds the
   * bucket/breaker pair (dropping their in-flight window — acceptable:
   * a tuning edit is an explicit operator action).
   */
  tuningFingerprint: string
  /**
   * Set once an `adapter.reauth_required` row has been written for this
   * adapter, cleared by the next successful delivery. Keeps a backlog of
   * jobs failing on the same revoked credential from writing one row each.
   */
  reauthRecorded: boolean
}

// ── Runtime-state registry (heartbeat read-side) ─────────────────────────────

/**
 * The runner singleton publishes its live `adapterState` Map here so the
 * heartbeat (which lives outside the runner closure) can read snapshots
 * without IPC. `null` between runner stop and the next start.
 */
let currentAdapterStateMap: Map<string, AdapterState> | null = null

/**
 * Read a snapshot of the outbound runtime for `adapterId`. Returns `null`
 * when the runner isn't currently running, or when the adapter has not
 * yet produced any outbound activity (lazy-initialised on first send).
 * Callers (e.g., the heartbeat probe, Health Detail panel) should treat
 * `null` as "no data yet" and fall back to neutral defaults in the UI.
 */
export function getAdapterRuntimeStateSnapshot(
  adapterId: string
): AdapterRuntimeStateSnapshot | null {
  if (currentAdapterStateMap === null) return null
  const state = currentAdapterStateMap.get(adapterId)
  if (!state) return null
  return {
    breaker: state.breaker.snapshot(),
    bucket: state.bucket.snapshot(),
  }
}

/** Test-only: drop the runtime-state registry so unit tests don't bleed state. */
export function __resetAdapterRuntimeStateForTesting(): void {
  currentAdapterStateMap = null
}

// ── Runner ───────────────────────────────────────────────────────────────────

/**
 * Start the outbound delivery loop. Resolves when `signal` is aborted.
 * Never rejects — all delivery errors are surfaced via audit log.
 */
export async function startOutboundRunner(opts: OutboundRunnerOptions): Promise<void> {
  const idleCapMs = opts.pollIntervalMs ?? DEFAULT_IDLE_CAP_MS
  const clock = opts.now ?? (() => Date.now())
  const jitter = opts.jitter ?? (() => Math.random() * 500)

  const adapterState = new Map<string, AdapterState>()
  // Publish this runner's adapterState to the module-level registry so the
  // heartbeat probe can read circuit / rate-limit snapshots. Cleared on
  // signal abort below.
  currentAdapterStateMap = adapterState
  const idempotencyCache = new LruMap<string, string | undefined>(IDEMPOTENCY_LRU_CAP)
  // Per-conversation FIFO lanes.
  const lanes = new Map<string, ConversationLane>()
  let activeSends = 0
  let lastDueBatchSize = 0
  const publishSchedulerState = (): void => {
    opts.onSchedulerState?.({
      activeSends,
      laneCount: lanes.size,
      dueBatchSize: lastDueBatchSize,
    })
  }
  const sendSemaphore = new PlatformSendSemaphore(MAX_ACTIVE_PLATFORM_SENDS, (active) => {
    activeSends = active
    publishSchedulerState()
  })
  // Jobs currently enqueued into a lane but not yet terminal. `markSending`
  // happens late (after the muted/quiet/idempotency/breaker gates), so
  // without this guard a tight drain would re-pick a job that is still
  // `pending` in the DB and double-enqueue it. The lane closure clears the
  // id in a `finally`.
  const inFlight = new Set<string>()
  // Job ids whose mute-deferral has already been audited this run. A long
  // mute defers the same job over and over; auditing each cycle floods the
  // capped audit table, so the audit fires once per job (per runner
  // lifetime). Entries are dropped when the job leaves the muted path.
  const mutedAuditedJobs = new Set<string>()
  // Last time a drain-pass DB error was audited (throttled to once/min so a
  // persistent Dexie failure is visible without flooding the audit table).
  // -Infinity ⇒ the first error always audits, whatever the injected clock.
  let lastDrainErrorAuditAt = -Infinity
  let nextStaleRecoveryAt = -Infinity
  /** When the platforms are next asked about messages nobody knows the fate of. */
  let nextPlatformAskAt = -Infinity
  let askingPlatforms = false
  /** Times each such message was asked about without an answer; a restart asks again. */
  const unansweredAsks = new Map<string, number>()
  // Connections another Host runs, until they are asked about again.
  const notOwnedUntil = new Map<string, number>()
  const adapterHeld = (adapterId: string): boolean =>
    opts.deferAdapter?.(adapterId) === true || (notOwnedUntil.get(adapterId) ?? 0) > clock()
  // Chats a sibling bot took a message of, by the jobs that carry it now. What
  // follows there waits for them, so the chat reads in the order it was written.
  const reroutedLanes = new Map<string, Set<string>>()
  const holdLaneFor = (conversationKey: string, jobId: string): void => {
    const jobs = reroutedLanes.get(conversationKey) ?? new Set()
    reroutedLanes.set(conversationKey, jobs.add(jobId))
  }
  const releaseSettledReroutes = async (): Promise<void> => {
    for (const [conversationKey, jobs] of reroutedLanes) {
      const ids = [...jobs]
      const rows = await getDb().outboundQueue.bulkGet(ids)
      ids.forEach((id, index) => {
        const row = rows[index]
        if (!row || !isActiveOutboundRow(row)) jobs.delete(id)
      })
      if (jobs.size === 0) reroutedLanes.delete(conversationKey)
    }
  }

  function getAdapterState(adapterId: string, row?: AdapterInstanceRow): AdapterState {
    const tuning = sanitizeOutboundTuning(row?.outboundTuning)
    const fingerprint = JSON.stringify(tuning)
    const existing = adapterState.get(adapterId)
    // Rebuild when the per-bot tuning changed since this state was built,
    // so an operator edit applies on the next delivery without a restart.
    // Callers that pass no row (heartbeat-less paths) reuse whatever state
    // exists rather than resetting it to defaults.
    if (existing && (row === undefined || existing.tuningFingerprint === fingerprint)) {
      return existing
    }
    const state: AdapterState = {
      breaker: createCircuitBreaker({
        windowMs: tuning.breakerWindowMs,
        minEvents: tuning.breakerMinEvents,
        failureThresholdPct: tuning.breakerFailureThresholdPct,
        cooldownMs: tuning.breakerCooldownMs,
        now: clock,
        // v49 breadcrumb — emit on every state transition so the
        // operator can see breaker history in the inbox telemetry
        // export. Also write the matching `circuit.*` audit kind so the
        // Health 24h dot grid (derive-history.ts) actually colours breaker
        // transitions — it reads the audit log, not the telemetry ring, so
        // without this the declared `circuit.*` kinds stayed dead.
        onStateChange: (from, to, at) => {
          if (to === "open") {
            void trackInboxEvent("breaker.open", { adapterId, fields: { from }, at })
          } else if (to === "closed") {
            void trackInboxEvent("breaker.close", { adapterId, fields: { from }, at })
          }
          const auditKind =
            to === "open"
              ? "circuit.opened"
              : to === "half_open"
                ? "circuit.half_opened"
                : "circuit.closed"
          void appendAudit({ adapterId, kind: auditKind, at, fields: { from, to } })
        },
      }),
      bucket: createTokenBucket({
        capacity: tuning.rateCapacity,
        refillPerSec: tuning.rateRefillPerSec,
        now: clock,
      }),
      tuningFingerprint: fingerprint,
      reauthRecorded: existing?.reauthRecorded ?? false,
      // The platform asked for the pause; changing our own limits does not end it.
      retryAfterUntil: existing?.retryAfterUntil,
    }
    adapterState.set(adapterId, state)
    return state
  }

  function getLane(conversationKey: string): ConversationLane {
    const existing = lanes.get(conversationKey)
    if (existing) return existing
    const lane = new ConversationLane(() => {
      if (lane.pendingCount() === 0 && lanes.get(conversationKey) === lane) {
        lanes.delete(conversationKey)
        publishSchedulerState()
        wake()
      }
    })
    lanes.set(conversationKey, lane)
    publishSchedulerState()
    return lane
  }

  /**
   * Re-enqueue `job` through the first eligible sibling of `fromRow` for
   * one of the two multi-bot reroute mechanisms:
   *
   *   - `"failover"` — this adapter's circuit is open (hard failure).
   *     Candidates come from `failoverAdapterIds`; a sibling qualifies when
   *     its breaker can pass.
   *   - `"balanced"` — this adapter's token bucket is exhausted (throughput
   *     pressure). Candidates come from `balanceAdapterIds`; a sibling
   *     qualifies when its breaker can pass AND its bucket still has send
   *     capacity (an untracked sibling counts as fresh = full bucket).
   *
   * Either way the sibling has to be up and this Host's to run.
   *
   * Returns true when handled (rerouted or held by authorization), false
   * when no sibling qualifies and the caller should defer normally.
   *
   * The re-enqueued job carries a derived idempotency key (`…:fo:<id>` /
   * `…:lb:<id>`) so it can never collide with the original in the runner's
   * idempotency cache, plus the mechanism's `*FromAdapterId` marker as the
   * shared single-hop guard.
   */
  async function rerouteJob(
    job: OutboundJobRow,
    fromRow: AdapterInstanceRow,
    mechanism: "failover" | "balanced",
    request: OutboundJobRow["request"],
    adapterCache?: Map<string, AdapterInstanceRow | undefined>,
    /** The `claimedAt` of the `sending` claim this runner already holds on `job`. */
    claimedAt?: number
  ): Promise<boolean> {
    // A personal grant names the original adapter and conversation exactly. What
    // the chat may show already, in part or whole, would show twice through
    // another bot: its platform cannot tell that the two are one message.
    if (
      job.personalDisclosureReceiptId ||
      job.deliveredParts?.length ||
      job.unconfirmedSince !== undefined
    )
      return false
    const candidates =
      (mechanism === "failover" ? fromRow.failoverAdapterIds : fromRow.balanceAdapterIds) ?? []
    if (candidates.length === 0) return false
    const now = clock()

    const persistedAddress = job.request.deliveryTarget?.address
    let parsedKey: ReturnType<typeof parseConversationKey> | undefined
    if (!persistedAddress) {
      try {
        parsedKey = parseConversationKey(job.conversationKey)
      } catch {
        // Legacy row without a complete target and with a malformed key.
        return false
      }
    }

    for (const targetId of candidates) {
      if (!targetId || targetId === job.adapterId) continue
      let targetRow: AdapterInstanceRow | undefined
      if (adapterCache?.has(targetId)) {
        targetRow = adapterCache.get(targetId)
      } else {
        targetRow = await getAdapterInstance(targetId).catch(() => undefined)
        adapterCache?.set(targetId, targetRow)
      }
      if (!targetRow || !targetRow.enabled || targetRow.muted === true) continue
      if (targetRow.type !== fromRow.type) continue
      // Its settings do not say that it runs. Handed to a bot that is still
      // starting, or gone, the message would end there and take its retries along.
      if (adapterHeld(targetId) || !opts.adapters.get(targetId)) continue
      if (opts.ownsAdapter && !(await opts.ownsAdapter(targetId))) continue
      // Skip a sibling whose own breaker is already open in this runner.
      const knownState = adapterState.get(targetId)
      if (knownState && !knownState.breaker.canPass()) continue
      // Balance additionally requires spare send capacity on the sibling:
      // spilling onto an equally-exhausted bot would just move the queue.
      // An untracked sibling has produced no outbound activity this run —
      // its bucket would initialise full, so it counts as capacity.
      if (mechanism === "balanced" && knownState && knownState.bucket.snapshot().available < 1) {
        continue
      }
      const newConversationKey = buildConversationKey(
        persistedAddress?.platform ?? parsedKey!.platform,
        targetId,
        persistedAddress?.containerId ?? parsedKey!.remoteChatId,
        persistedAddress?.topicId ?? parsedKey?.threadId
      )
      // A lane that itself waits for a rerouted message: two of them could wait
      // for each other for good.
      if (reroutedLanes.has(newConversationKey)) continue

      // A sibling is ready to take this work. Own the original first: another
      // runner may be sending it, and copying it now would send it twice.
      // A claim lost to another runner is that runner's job to finish.
      let claimStamp = claimedAt
      if (claimStamp === undefined) {
        if (!(await markSending(job.id, now))) return true
        claimStamp = now
      }
      const heldSince = claimStamp
      const releaseClaim = () =>
        unclaimSending(
          job.id,
          heldSince,
          mechanism === "failover" ? "circuit_open" : "rate_limited",
          "Reroute refused; the original is retried",
          now + 1_000
        )
      // Then authorize it: otherwise an unknown legacy row would acquire
      // enforce/unplanned provenance from the reroute wrapper and escape the
      // legacy recheck. A held job is handled, so callers must not defer/revive it.
      try {
        if (!(await authorizeJob(job, request, heldSince))) return true
      } catch (error) {
        // A failed receipt or draft write rolled its own transaction back; the
        // claim must not outlive it, or the unsent job reads as in flight.
        await releaseClaim()
        throw error
      }

      if (job.notificationOperationKey) {
        const live = await verifyNotificationJobLive(job, now)
        if (!live.ok) {
          await deleteOutboundJob(job.id)
          return true
        }
      }
      const cardLifecycle = readOutboundJobCardLifecycle(job)
      if (
        cardLifecycle.pendingCardSettlement ||
        (cardLifecycle.expiresAt !== undefined && cardLifecycle.expiresAt <= now)
      ) {
        const code = cardLifecycle.pendingCardSettlement
          ? "card_settled_before_send"
          : "card_expired_before_send"
        await markDeadlettered(job.id, code, "Card expired or settled before reroute", heldSince)
        return true
      }

      const keySuffix = mechanism === "failover" ? "fo" : "lb"
      const reroutedRef = { ...job.request.conversationRef, adapterId: targetId }
      const reroutedTarget = job.request.deliveryTarget
        ? {
            ...job.request.deliveryTarget,
            address: {
              ...job.request.deliveryTarget.address,
              adapterId: targetId,
              conversationKey: newConversationKey,
            },
            conversationRef: reroutedRef,
          }
        : undefined
      const reasonText = mechanism === "failover" ? "circuit open" : "rate limited"
      let newJob: Awaited<ReturnType<typeof enqueueOutbound>>
      try {
        newJob = await enqueueOutbound(
          {
            personalContext: job.personalSourceContext
              ? personalSinkHost.mergePersonalSinkContexts(job.personalSourceContext, {
                  executionRunId: `execution:job:outbound:${job.id}`,
                })
              : { executionRunId: `execution:job:outbound:${job.id}` },
            ...(job.personalNarrowing ? { personalNarrowing: job.personalNarrowing } : {}),
            ...(job.personalDeliveryNotice
              ? { personalDeliveryNotice: job.personalDeliveryNotice }
              : {}),
            ...(cardLifecycle.expiresAt !== undefined
              ? { expiresAt: cardLifecycle.expiresAt }
              : {}),
            adapterId: targetId,
            conversationKey: newConversationKey,
            request: {
              ...job.request,
              segments: request.segments,
              conversationRef: reroutedRef,
              ...(reroutedTarget ? { deliveryTarget: reroutedTarget } : {}),
              metadata: {
                ...job.request.metadata,
                idempotencyKey: `${job.request.metadata.idempotencyKey}:${keySuffix}:${targetId}`,
                ...(mechanism === "failover"
                  ? { failoverFromAdapterId: job.adapterId }
                  : { balancedFromAdapterId: job.adapterId }),
              },
            },
            source: job.source,
            ...(job.proactivePushKey ? { proactivePushKey: job.proactivePushKey } : {}),
            ...(job.aiReply ? { aiReply: job.aiReply } : {}),
            ...(job.source === "workflow" && job.sourceWorkflow
              ? { sourceWorkflow: job.sourceWorkflow }
              : {}),
            // The same chat through a sibling bot: what authorized the original
            // job carries over, it is not planned again (ADR-0239).
            authorization: {
              kind: "rerouted",
              from: {
                conversationKey: job.conversationKey,
                ...(job.authorizedBy ? { authorizedBy: job.authorizedBy } : {}),
                ...(job.authorizationProvenance ? { provenance: job.authorizationProvenance } : {}),
              },
            },
          },
          {
            reroute: {
              oldJobId: job.id,
              claimedAt: heldSince,
              mechanism,
              message: `${mechanism === "failover" ? "Failed over" : "Balanced"} to ${targetId} (${reasonText})`,
            },
            // Inherit the exact live Host job before settling the original.
            executionContext: { executionRunId: `execution:job:outbound:${job.id}` },
          }
        )
      } catch (error) {
        if (error instanceof OutboundSourceChangedError) return true
        // The copy was refused (the mode turned to enforce after the original
        // was authorized). The original goes back to the queue, unsent, and is
        // planned next pass.
        await releaseClaim()
        if (error instanceof ConnectorDeliveryDeniedError) return true
        throw error
      }
      holdLaneFor(job.conversationKey, newJob.id)
      await appendAudit({
        adapterId: job.adapterId,
        kind: mechanism === "failover" ? "delivery.failover" : "delivery.balanced",
        at: now,
        conversationKey: job.conversationKey,
        idempotencyKey: job.request.metadata.idempotencyKey,
        message: `${reasonText} — re-enqueued via ${targetId}`,
        fields:
          mechanism === "failover"
            ? { failoverToAdapterId: targetId, newJobId: newJob.id }
            : { balancedToAdapterId: targetId, newJobId: newJob.id },
      })
      void trackInboxEvent(mechanism === "failover" ? "outbound.failover" : "outbound.balanced", {
        adapterId: job.adapterId,
        conversationKey: job.conversationKey,
        fields: { toAdapterId: targetId, newJobId: newJob.id },
        at: now,
      })
      return true
    }
    return false
  }

  /** Whether the list that allowed this job was shortened, or turned off, since. */
  async function grantWithdrawn(job: OutboundJobRow): Promise<boolean> {
    const policyRef = job.authorizedBy?.policyRef
    // A job tied to the push opt-in is dropped with it (`proactive_push_off`).
    if (!policyRef || policyRef === `proactive-push:${job.proactivePushKey}`) return false
    const { policyGrantHolds } = await import("@/lib/policy/action-review/plan-delivery")
    return !(await policyGrantHolds(policyRef, job.conversationKey))
  }

  /**
   * Re-plan before a claim: shadow-held, unplanned or unknown legacy
   * automation, and a job whose grant a person withdrew while it waited.
   */
  async function authorizeJob(
    job: OutboundJobRow,
    request: OutboundJobRow["request"],
    /** The `sending` claim this runner holds on the job (a reroute between claim and send). */
    claimedAt?: number
  ): Promise<boolean> {
    const previous = job.authorizationProvenance
    // A person's own send. A schedule or a notice may carry the same source,
    // but it names what authorizes it.
    if ((job.source === "manual" || job.source === "draft-approved") && !previous?.authorization)
      return true
    const needsPlan = previous
      ? previous.plan === "unplanned" ||
        (previous.mode === "shadow" && previous.plan !== "allow" && previous.plan !== "exempt")
      : !job.authorizedBy
    const withdrawn = !needsPlan && (await grantWithdrawn(job))
    if (!needsPlan && !withdrawn) return true

    const { readAppSettings } = await import("@/lib/policy/action-review/plan-context")
    const { resolveMessagingOutboundMode } = await import("@/lib/policy/action-review/policy")
    const { planDelivery, OUTBOUND_DELIVERY_POLICY_VERSION, sameChat } =
      await import("@/lib/policy/action-review/plan-delivery")
    let authorization = readStoredAuthorization(previous?.authorization)
    // Rerouting itself plans nothing. Revisit the original claim, not the
    // wrapper that would merely return the old shadow decision again.
    const visited = new Set<OutboundAuthorization>()
    while (
      authorization?.kind === "rerouted" &&
      sameChat(authorization.from.conversationKey, job.conversationKey)
    ) {
      if (visited.has(authorization)) {
        authorization = undefined
        break
      }
      visited.add(authorization)
      authorization = readStoredAuthorization(authorization.from.provenance?.authorization)
    }
    if (authorization?.kind === "unattended" && authorization.policyGrants) {
      const { currentGrantLists } = await import("@/lib/policy/action-review/configured-grants")
      authorization = {
        ...authorization,
        policyGrants: await currentGrantLists(authorization.policyGrants),
      }
    }

    const settings = await (opts.settings ?? readAppSettings)()
    // Match `planDelivery`'s risk-stratified enforcement boundary: unset
    // `outboundAuthorization` defaults to `enforce` for unattended / cross-chat
    // legacy jobs as well as non-reply delivery modes, while explicit `shadow`
    // and in-thread replies preserve their existing semantics.
    const isInThreadSameChat =
      authorization?.kind === "human" ||
      ((authorization?.kind === "origin-reply" || authorization?.kind === "system-notice") &&
        sameChat(authorization.inboundConversationKey, job.conversationKey))
    const deliveryMode = request.sendOptions?.mode
    const effectiveMode =
      deliveryMode && deliveryMode !== "reply"
        ? "enforce"
        : isInThreadSameChat
          ? resolveMessagingOutboundMode(settings, {})
          : resolveMessagingOutboundMode(settings, {
              unattended: true,
              crossConversation: true,
            })
    if (effectiveMode !== "enforce") {
      // Not enforced, so it goes out all the same, on no list's authority.
      if (withdrawn) job.authorizedBy = undefined
      return true
    }
    let decision: DeliveryDecision
    try {
      const input: DeliveryPlanInput = {
        personalContext: personalDisclosureContextForJob(
          { executionRunId: `execution:job:outbound:${job.id}` },
          job,
          getDb()
        ),
        payload: request,
        canNarrowPersonal: !request.editTargetMessageId,
        adapterId: job.adapterId,
        conversationKey: job.conversationKey,
        source: job.source,
        ...(request.sendOptions?.mode ? { deliveryMode: request.sendOptions.mode } : {}),
        ...(authorization ? { authorization } : {}),
      }
      decision = await (opts.planDelivery
        ? opts.planDelivery(input)
        : planDelivery(input, { settings: () => settings }))
    } catch (error) {
      console.warn("[outbound-runner] authorization re-planning failed; holding a draft", error)
      const { outboundReceipt } = await import("@/lib/policy/action-review/outbound-receipt")
      const { conversationTarget, toReviewTarget } =
        await import("@/lib/policy/action-review/outbound-targets")
      const target = conversationTarget(job.conversationKey) ?? {
        kind: "unknown" as const,
        channel: job.adapterId,
        recipient: "*",
      }
      const sessionId =
        authorization && "sessionId" in authorization ? authorization.sessionId : undefined
      const ownerRef =
        authorization?.kind === "unattended" ? authorization.ownerRef : `source:${job.source}`
      const origin = authorization?.kind === "unattended" ? authorization.origin : undefined
      decision = {
        action: "draft",
        draftSessionId: sessionId ?? origin?.rootSessionId ?? ownerRef,
        receipt: outboundReceipt({
          requestId: `delivery:${crypto.randomUUID()}`,
          origin: {
            channel: "connector-delivery",
            scope: "connector",
            headless: true,
            ...(sessionId ? { sessionId } : {}),
            ...(origin?.rootSessionId ? { rootSessionId: origin.rootSessionId } : {}),
            ...(origin?.instructionEpoch ? { instructionEpoch: origin.instructionEpoch } : {}),
          },
          subject: {
            kind: "connector-delivery",
            ref: ownerRef,
            targets: [toReviewTarget(target)],
          },
          plan: "draft",
          enforced: true,
          outcome: "deny",
          authority: "policy-default",
          reason: "held as a draft for a person to approve: delivery planning failed",
          now: clock(),
        }),
      }
    }

    if (decision.action === "send") {
      const { toDeliveryReceiptRow } = await import("@/lib/policy/action-review/projection")
      const provenance = {
        schemaVersion: 1 as const,
        ...decision.provenance,
        mode: "enforce" as const,
        policyVersion: OUTBOUND_DELIVERY_POLICY_VERSION,
        plannedAt: clock(),
        ...(authorization ? { authorization: structuredClone(authorization) } : {}),
      }
      const updated = await updateOutboundAuthorization(
        job.id,
        provenance,
        decision.authorizedBy,
        decision.receipt ? await toDeliveryReceiptRow(decision.receipt) : undefined,
        { claimedAt }
      )
      if (updated) {
        job.authorizationProvenance = provenance
        job.authorizedBy = decision.authorizedBy
      }
      return updated
    }

    if (decision.action === "draft") {
      const personal = await checkPersonalSink(
        { executionRunId: `execution:job:outbound:${job.id}` },
        { kind: "host-local" },
        request,
        { kind: "connector-draft", conversationKey: job.conversationKey }
      )
      if (personal.outcome !== "allow") {
        await markDeadlettered(
          job.id,
          "personal_withheld",
          "Personal content cannot enter a Host draft",
          claimedAt
        )
        return false
      }
    }
    const draft =
      decision.action === "draft"
        ? await prepareDraftRow({
            personalExecutionRunId: `execution:job:outbound:${job.id}`,
            conversationKey: job.conversationKey,
            sessionId: decision.draftSessionId,
            segments: request.segments,
            outboundPreview: {
              ...request,
              conversationRef: { ...request.conversationRef, adapterId: job.adapterId },
            },
          })
        : undefined
    // Not yet claimed: another runner may have held (or claimed) the row
    // since it was read. Only the one that holds it records the outcome.
    const held = await holdOutboundForAuthorization(job.id, {
      errorCode: draft ? "authorization" : "authorization_denied",
      message: draft
        ? `Delivery held as draft ${draft.id} for a person to approve`
        : `Delivery authorization denied: ${decision.action === "deny" ? decision.reason : "unapproved"}`,
      ...(draft ? { draft } : {}),
      claimedAt,
    })
    if (!held) return false
    // There is no send to pair with these observer writes, just as in the
    // gateway's draft/deny paths. Their failure must never revive the job.
    const { projectActionReviewSettled } = await import("@/lib/policy/action-review/projection")
    await projectActionReviewSettled(decision.receipt.request, decision.receipt.decision)
    await Promise.resolve(
      appendAudit({
        adapterId: job.adapterId,
        kind: draft ? "outbound.drafted" : "outbound.denied",
        at: clock(),
        conversationKey: job.conversationKey,
        idempotencyKey: request.metadata.idempotencyKey,
        fields: {
          source: job.source,
          receiptId: decision.receipt.request.requestId,
          ...(draft
            ? { draftId: draft.id }
            : { reason: decision.action === "deny" ? decision.reason : "unapproved" }),
        },
      })
    ).catch(() => undefined)
    return false
  }

  /**
   * Whether the conversation still lets the AI send this answer by itself, or a
   * person had it sent. A read that fails throws: not knowing is not permission
   * to speak.
   */
  async function aiReplyAllowed(job: OutboundJobRow): Promise<boolean> {
    if (!job.aiReply || job.resentAt !== undefined) return true
    const { adapterId, conversationKey, characterId } = job.aiReply
    const policy = await readConversationReplyPolicy(adapterId, conversationKey, characterId)
    return policy.permission === "send"
  }

  /**
   * A person took the conversation over before this answer left: it becomes
   * their draft, and the job goes with it. A crash in between leaves the job
   * dead-lettered with the reason, never both waiting and drafted. One the chat
   * shows in part already is no draft: sent again it would repeat that part, so
   * the job keeps what is left of it for the person to resume.
   */
  async function keepAiReplyAsDraft(
    job: OutboundJobRow,
    request: OutboundJobRow["request"],
    claimedAt?: number
  ): Promise<void> {
    const { conversationKey, sessionId } = job.aiReply!
    if (job.deliveredParts?.length) {
      const reason = CONVERSATION_TAKEN_OVER
      const message = "A person took over after part of the reply was sent"
      const held = await holdOutboundForAuthorization(job.id, {
        errorCode: reason,
        message,
        claimedAt,
      })
      if (held)
        await appendAudit({
          adapterId: job.adapterId,
          kind: "delivery.deadlettered",
          at: clock(),
          conversationKey: job.conversationKey,
          idempotencyKey: request.metadata.idempotencyKey,
          reason,
          message,
        })
      return
    }
    const personalExecutionRunId = `execution:job:outbound:${job.id}`
    const adapter = opts.adapters.get(job.adapterId)
    const personal = await checkPersonalSink(
      { executionRunId: personalExecutionRunId },
      { kind: "host-local" },
      request,
      { kind: "connector-draft", conversationKey }
    )
    const draft =
      personal.outcome === "allow"
        ? await prepareDraftRow({
            personalExecutionRunId,
            conversationKey,
            sessionId,
            segments: request.segments,
            sourceMessageId: request.metadata.sourceMessageId,
            outboundPreview: replyDraftRequest({
              ...request,
              conversationRef: { ...request.conversationRef, adapterId: job.adapterId },
            }),
          })
        : undefined
    const held = await holdOutboundForAuthorization(job.id, {
      errorCode: draft ? CONVERSATION_TAKEN_OVER : "personal_withheld",
      message: draft
        ? `A person took over; the reply is kept as draft ${draft.id}`
        : "Personal content cannot enter a Host draft",
      ...(draft ? { draft } : {}),
      claimedAt,
    })
    if (!held) return
    if (request.metadata.streamKey)
      await adapter
        ?.cancelStreamReply?.({
          conversationRef: request.conversationRef,
          streamKey: request.metadata.streamKey,
        })
        .catch(() => undefined)
    if (!draft) {
      await sendPersonalDeliveryNotice(
        adapter,
        job.conversationKey,
        request,
        false,
        noticeStandingOf(job)
      )
      return
    }
    await deleteOutboundJob(job.id)
    await appendAudit({
      adapterId: job.adapterId,
      kind: "draft.prepared",
      at: clock(),
      conversationKey,
      idempotencyKey: request.metadata.idempotencyKey,
      reason: CONVERSATION_TAKEN_OVER,
      fields: {
        draftId: draft.id,
        ...(request.metadata.sourceMessageId
          ? { sourceMessageId: request.metadata.sourceMessageId }
          : {}),
      },
    })
  }

  function raceRunnerSignal<T>(promise: Promise<T>): Promise<T> {
    if (opts.signal.aborted) return Promise.reject(new RunnerAbortedError())
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(new RunnerAbortedError())
      opts.signal.addEventListener("abort", onAbort, { once: true })
      promise.then(
        (value) => {
          opts.signal.removeEventListener("abort", onAbort)
          resolve(value)
        },
        (error) => {
          opts.signal.removeEventListener("abort", onAbort)
          reject(error)
        }
      )
    })
  }

  async function flushPendingCardSettlement(jobId: string): Promise<void> {
    const job = await getDb().outboundQueue.get(jobId)
    if (job?.status !== "sent" || !job.platformMessageId) return
    const { pendingCardSettlement: settlement } = readOutboundJobCardLifecycle(job)
    if (!settlement) return
    try {
      await enqueueOutbound(
        {
          personalContext: settlement.personalContext,
          adapterId: job.adapterId,
          conversationKey: job.conversationKey,
          request: {
            conversationRef: job.request.conversationRef,
            ...(job.request.deliveryTarget ? { deliveryTarget: job.request.deliveryTarget } : {}),
            editTargetMessageId: job.platformMessageId,
            segments: settlement.segments,
            metadata: { idempotencyKey: settlement.idempotencyKey },
          },
          source: "ai-run",
          authorization: {
            kind: "system-notice",
            inboundConversationKey: settlement.conversationKey,
          },
        },
        { cardSettlement: { jobId, idempotencyKey: settlement.idempotencyKey } }
      )
    } catch (error) {
      if (error instanceof OutboundSourceChangedError) return
      await appendAudit({
        adapterId: job.adapterId,
        conversationKey: job.conversationKey,
        kind: "adapter.error",
        at: clock(),
        reason: "approval_card_update_failed",
        fields: { surfaceId: settlement.surfaceId, state: settlement.state, jobId: job.id },
      }).catch(() => undefined)
    }
  }

  async function verifyNotificationJobLive(
    job: OutboundJobRow,
    now: number = clock()
  ): Promise<{ ok: true } | { ok: false; code: string }> {
    const opKey = job.notificationOperationKey
    if (!opKey) return { ok: true }
    const db = getDb()
    const intent = await db.notificationDeliveryIntents.where("operationKey").equals(opKey).first()
    if (!intent) return { ok: true }
    if (
      intent.status === "cancelled" ||
      intent.status === "superseded" ||
      intent.status === "expired"
    ) {
      return { ok: false, code: `notification_${intent.status}` }
    }
    if (intent.expiresAt !== undefined && intent.expiresAt <= now) {
      await transitionIntent(intent.id, ["prepared", "queued", "sending"], {
        status: "expired",
      }).catch(() => undefined)
      await cancelTimersFor({ intentId: intent.id }, "expired").catch(() => undefined)
      return { ok: false, code: "notification_expired" }
    }
    const target = await db.notificationTargets.get(intent.targetId)
    if (
      !target ||
      target.deletedAt !== undefined ||
      !target.enabled ||
      target.version !== intent.targetVersion
    ) {
      return { ok: false, code: "notification_target_revoked" }
    }
    if (intent.subscriptionId) {
      const sub = await db.notificationSubscriptions.get(intent.subscriptionId)
      if (
        !sub ||
        sub.deletedAt !== undefined ||
        !sub.enabled ||
        !sub.targetIds.includes(intent.targetId) ||
        (intent.subscriptionVersion !== undefined && sub.version !== intent.subscriptionVersion)
      ) {
        return { ok: false, code: "notification_subscription_revoked" }
      }
    }
    return { ok: true }
  }

  /**
   * Process a single outbound job. Called inside a conversation lane so
   * ordering is guaranteed within each conversation.
   */
  const requestOf = ({ request }: OutboundJobRow): OutboundJobRow["request"] =>
    request.deliveryTarget
      ? { ...request, conversationRef: request.deliveryTarget.conversationRef }
      : { ...request }

  /** An instance a paired host took over is not off; it does not run here. */
  const offHoldOf = (row: AdapterInstanceRow, job: OutboundJobRow): OffPeriodHold | undefined =>
    isOwnedElsewhere(row.owner) ? undefined : offPeriodHold(row, queuedAt(job))

  async function leaveUnsentWhileOff(
    job: OutboundJobRow,
    hold: OffPeriodHold,
    claimedAt?: number
  ): Promise<void> {
    const reason = hold === "record" ? KEPT_AS_RECORD_ERROR : CONNECTION_OFF_ERROR
    const message = hold === "record" ? "The connection was off" : "The connection is off"
    if (!(await markDeadlettered(job.id, reason, message, claimedAt))) return
    await appendAudit({
      adapterId: job.adapterId,
      kind: "delivery.deadlettered",
      at: clock(),
      conversationKey: job.conversationKey,
      idempotencyKey: job.request.metadata.idempotencyKey,
      reason,
      message,
    })
  }

  async function processJob(
    jobId: string,
    adapterId: string,
    adapterCache?: Map<string, AdapterInstanceRow | undefined>,
    overrideCache?: Map<string, ConversationOverrideRow | null>,
    onEnteredWire?: () => void
  ): Promise<void> {
    const pass: DeliveryPass = { attempts: 0 }
    try {
      await deliverJob(jobId, adapterId, pass, adapterCache, overrideCache, onEnteredWire)
    } catch (err) {
      // Once the platform had the request, only it knows the outcome. The claim
      // stays, for the recovery of stale claims to judge.
      if (pass.wireStartedAt !== undefined) throw err
      if (opts.signal.aborted) {
        if (pass.claimedAt !== undefined)
          await unclaimSending(
            jobId,
            pass.claimedAt,
            "runner_stopped",
            "Outbound runner stopped before send",
            clock()
          )
        return
      }
      // Nothing left this device, so nothing has to be reconciled: try again.
      const message = err instanceof Error ? err.message : String(err)
      console.error("[outbound-runner] a check before the send failed:", err)
      const retryAt =
        clock() +
        computeBackoffDelay(pass.attempts, {
          baseDelayMs: BASE_BACKOFF_MS,
          maxDelayMs: MAX_BACKOFF_MS,
          jitter: { kind: "absolute", amountMs: jitter },
        })
      if (!(await markFailed(jobId, "local_check_failed", message, retryAt, pass.claimedAt))) return
      const job = await getDb().outboundQueue.get(jobId)
      await appendAudit({
        adapterId,
        kind: "delivery.error",
        at: clock(),
        conversationKey: job?.conversationKey,
        idempotencyKey: job?.idempotencyKey,
        reason: "local_check_failed",
        message,
      })
    }
  }

  async function deliverJob(
    jobId: string,
    adapterId: string,
    pass: DeliveryPass,
    adapterCache?: Map<string, AdapterInstanceRow | undefined>,
    overrideCache?: Map<string, ConversationOverrideRow | null>,
    onEnteredWire?: () => void
  ): Promise<void> {
    if (opts.signal.aborted) return
    const now = clock()

    // Re-fetch the job by id to get the latest state (attempts may have been
    // incremented by a prior lane execution for this same job).
    const job = await getDb().outboundQueue.get(jobId)
    if (opts.signal.aborted) return
    if (!job) return // already processed or deleted
    if (job.status !== "pending" && job.status !== "failed") return
    pass.attempts = job.attempts

    if (job.notificationOperationKey) {
      const live = await verifyNotificationJobLive(job, now)
      if (opts.signal.aborted) return
      if (!live.ok) {
        await deleteOutboundJob(job.id)
        return
      }
    }

    const initialCardLifecycle = readOutboundJobCardLifecycle(job)
    const cardAnswered =
      initialCardLifecycle.pendingCardSettlement !== undefined ||
      (await movedApprovalClosed(job.idempotencyKey, now))
    if (
      cardAnswered ||
      (initialCardLifecycle.expiresAt !== undefined && initialCardLifecycle.expiresAt <= now)
    ) {
      const reason = cardAnswered ? "card_settled_before_send" : "card_expired_before_send"
      const message = cardAnswered
        ? "Approval card settled before delivery"
        : "Approval card expired before delivery"
      await markDeadlettered(job.id, reason, message)
      await appendAudit({
        adapterId,
        kind: "delivery.deadlettered",
        at: now,
        conversationKey: job.conversationKey,
        idempotencyKey: job.request.metadata.idempotencyKey,
        reason,
        message,
      })
      return
    }

    const { conversationKey } = job
    let request = requestOf(job)
    const { idempotencyKey } = request.metadata

    // ── Connection off ────────────────────────────────────────────────────
    // Not retried and in nobody's way: it waits for the person who turns the
    // connection on again. Asked once more right before the wire.
    let adapterRow: AdapterInstanceRow | undefined
    if (adapterCache?.has(adapterId)) {
      adapterRow = adapterCache.get(adapterId)
    } else {
      adapterRow = await getAdapterInstance(adapterId)
      adapterCache?.set(adapterId, adapterRow)
    }
    const offHold = adapterRow && offHoldOf(adapterRow, job)
    if (offHold) {
      await leaveUnsentWhileOff(job, offHold)
      return
    }

    const ephemeral = request.metadata.larkEphemeral !== undefined
    const ephemeralAdapter = ephemeral ? opts.adapters.get(adapterId) : undefined
    if (
      ephemeral &&
      ((ephemeralAdapter &&
        (ephemeralAdapter.meta.type !== "lark" ||
          !ephemeralAdapter.meta.capabilities.includes("send.ephemeral"))) ||
        request.conversationRef.platform !== "lark" ||
        request.editTargetMessageId ||
        request.metadata.failoverFromAdapterId ||
        request.metadata.balancedFromAdapterId)
    ) {
      const message =
        "Recipient-only Lark cards require the original adapter with send.ephemeral support and cannot use normal message editing"
      await markDeadlettered(job.id, "validation", message)
      await appendAudit({
        adapterId,
        kind: "delivery.deadlettered",
        at: now,
        conversationKey,
        idempotencyKey,
        reason: "validation",
        message,
      })
      return
    }

    if (ephemeral && !ephemeralAdapter) {
      // A bot may briefly be absent while its saved credentials reload. Keep
      // the app-scoped recipient queued for that same bot, without rerouting.
      await markFailed(
        job.id,
        "adapter_not_found",
        "Lark adapter is not registered yet",
        now + 1_000
      )
      return
    }

    // ── Taken over by a person ────────────────────────────────────────────
    // Before the mute and retry gates, so the person finds the draft now and
    // not when the job is next due. Asked again right before the wire; a read
    // that fails here is left to that check.
    if (!(await aiReplyAllowed(job).catch(() => true))) {
      await keepAiReplyAsDraft(job, request)
      return
    }

    // ── Cross-pass FIFO guard ─────────────────────────────────────────────
    // The drain resolves the true conversation head before entering this
    // lane. Rechecking every older row here turns a 1,000-job FIFO burst into
    // an O(n²) IndexedDB scan as terminal predecessors accumulate.

    // ── Muted / quiet-hours check ─────────────────────────────────────────
    if (adapterRow) {
      let convOverride: ConversationOverrideRow | null
      if (overrideCache?.has(conversationKey)) {
        convOverride = overrideCache.get(conversationKey) ?? null
      } else {
        convOverride = (await readForResolution(conversationKey).catch(() => null)) ?? null
        overrideCache?.set(conversationKey, convOverride)
      }
      const suppression = resolveInboxSuppression(adapterRow, convOverride)
      if (suppression.muted) {
        const isAdapterMuted = suppression.mutedScope === "adapter"
        const reasonMsg = isAdapterMuted ? "Adapter is globally muted" : "Conversation is muted"
        // Muted: defer (do NOT count as failure). Audit only the FIRST
        // deferral per job — a long mute re-defers the same job every
        // cycle and would otherwise flood the capped audit table.
        await markFailed(job.id, "muted", reasonMsg, now + MUTED_DEFER_MS)
        if (!mutedAuditedJobs.has(job.id)) {
          mutedAuditedJobs.add(job.id)
          await appendAudit({
            adapterId,
            kind: "delivery.error",
            at: now,
            conversationKey,
            idempotencyKey,
            reason: "muted",
            message: `${reasonMsg} — delivery deferred`,
          })
        }
        return
      }

      // Past both mute gates — forget any mute-audit marker so a future
      // re-mute of this (still-undelivered) job audits again.
      mutedAuditedJobs.delete(job.id)

      const effectiveQuietHours = suppression.quietHours
      if (effectiveQuietHours && !job.finishesPreview) {
        const { from, to, tz } = effectiveQuietHours
        if (isInQuietRange(now, from, to, tz)) {
          const deferMs = msUntilQuietRangeEnd(now, to, tz)
          await markFailed(job.id, "quiet_hours", "Within quiet hours window", now + deferMs)
          await appendAudit({
            adapterId,
            kind: "delivery.error",
            at: now,
            conversationKey,
            idempotencyKey,
            reason: "quiet_hours",
            message: `Within quiet hours [${from}–${to} ${tz}] — deferred ${Math.round(deferMs / 60_000)} min`,
          })
          // v49 breadcrumb
          void trackInboxEvent("quiet.deferred", {
            adapterId,
            conversationKey,
            fields: { from, to, tz, deferMs },
            at: now,
          })
          return
        }
      }
    }

    // Per-adapter breaker + bucket, built with (and live-rebuilt on changes
    // to) this bot's `outboundTuning` — the row was just read above.
    const adapterRuntime = getAdapterState(adapterId, adapterRow)
    const { breaker, bucket } = adapterRuntime

    // ── Idempotency short-circuit ─────────────────────────────────────────
    const deliveredAs = chosenIdempotencyKey(idempotencyKey, conversationKey)
    if (idempotencyCache.has(deliveredAs)) {
      const platformMsgId = idempotencyCache.get(deliveredAs)
      await markSent(job.id, platformMsgId)
      try {
        opts.onDelivered?.(conversationKey)
      } catch {
        /* best-effort — cooldown bookkeeping must never break delivery */
      }
      await appendAudit({
        adapterId,
        kind: "delivery.success",
        at: now,
        conversationKey,
        idempotencyKey,
        message: "idempotency_cache_hit",
      })
      return
    }

    // ── Row-evidence dedupe (persistent idempotency) ──────────────────────
    // The LRU above is in-memory only — a rebooted runner starts empty. Two
    // durable evidence sources close (most of) the duplicate window:
    //   1. This row already carries a `platformMessageId` (a prior attempt's
    //      `markSent` landed but the status was later rewound, e.g. an
    //      operator replay): the platform HAS the message — finish the
    //      bookkeeping, never re-send.
    //   2. A sibling row with the same idempotencyKey already delivered
    //      (indexed lookup): serve this row from that evidence, exactly
    //      like an LRU hit.
    // Neither closes the crash window between a successful `adapter.send()`
    // and `markSent` (the ack died with the runner, so no local evidence
    // exists). That window is closed PLATFORM-SIDE by the idempotency
    // contract declared in `ambiguousDelivery` (types/connectors/
    // runtime-capability.ts):
    //   - `remote_idempotent` — the adapter forwards `idempotencyKey` as the
    //     platform's per-message token, so a retry returns the ORIGINAL
    //     message instead of a duplicate: Lark message-create `uuid`,
    //     Matrix `PUT …/send/{type}/{txnId}`, Discord `nonce` +
    //     `enforce_nonce: true` (`discordNonce`, one per chunk / lane).
    //   - `reconciliation_required` — no such token (Slack, Telegram, OneBot,
    //     WeCom, WeChat, DingTalk, QQ): a retry after a lost ack MAY
    //     duplicate; the audit trail + `delivery_unknown` status are what the
    //     operator reconciles against. QQ is a special case — its passive
    //     `msg_seq` is derived from the key, so the retry is REJECTED by the
    //     platform (dead-lettered `platform_4xx`) rather than delivered twice.
    const deliveredJob = job.platformMessageId
      ? job
      : await findDeliveredByIdempotencyKey(conversationKey, idempotencyKey, job.id)
    if (deliveredJob) {
      const rowEvidence = deliveredJob.platformMessageId
      await markSent(job.id, rowEvidence)
      idempotencyCache.set(deliveredAs, rowEvidence)
      try {
        opts.onDelivered?.(conversationKey)
      } catch {
        /* best-effort — cooldown bookkeeping must never break delivery */
      }
      await appendAudit({
        adapterId,
        kind: "delivery.success",
        at: now,
        conversationKey,
        idempotencyKey,
        message: "row_evidence_hit",
      })
      return
    }

    // ── Plugin onConnectorOutbound (observe + veto + transform) ───────────
    // Fires once per job, whatever holds the send up afterwards: a rewrite made
    // of a rewrite is a different message. A `block` drops the job entirely; a
    // `transform` rewrites the segments AFTER passing the fail-closed PII gate
    // (a leaking rewrite is rejected, the original kept). Plugin errors never
    // break delivery.
    if (!job.outboundHookRan && !job.personalDisclosureReceiptId) {
      let transformed = false
      try {
        let platform = ""
        try {
          platform =
            request.deliveryTarget?.address.platform ??
            parseConversationKey(conversationKey).platform
        } catch {
          platform = ""
        }
        const decision = await raceRunnerSignal(
          getPluginEventHooks().dispatchConnectorDecision("onConnectorOutbound", {
            adapterId,
            conversationKey,
            platform,
            segments: request.segments,
            source: job.source,
            idempotencyKey,
            // Terminal-card marker a producer may stamp so result-card
            // middleware can find "the" card without parsing segment JSON.
            ...(request.metadata.resultCard ? { resultCard: request.metadata.resultCard } : {}),
          })
        )
        if (opts.signal.aborted) return
        if (decision.action === "block") {
          await deleteOutboundJob(job.id)
          await appendAudit({
            adapterId,
            kind: "plugin.outbound_blocked",
            at: now,
            conversationKey,
            idempotencyKey,
            reason: decision.reason ?? "plugin_blocked",
          })
          return
        }
        if (decision.action === "transform") {
          const segments = decision.segments as MessageSegment[]
          if (hasNoLeakingPiiDeep(segments)) {
            request.segments = enforceTwinDisclosureFromProvenance(
              segments,
              request.metadata.provenance
            )
            transformed = true
            await appendAudit({
              adapterId,
              kind: "plugin.outbound_transformed",
              at: now,
              conversationKey,
              idempotencyKey,
            })
          } else {
            await appendAudit({
              adapterId,
              kind: "plugin.transform_pii_blocked",
              at: now,
              conversationKey,
              idempotencyKey,
              reason: "outbound_transform_pii",
            })
          }
        }
      } catch (err) {
        if (err instanceof RunnerAbortedError || opts.signal.aborted) return
        console.error("[outbound-runner] onConnectorOutbound dispatch failed", err)
      }
      if (!(await recordOutboundHookRan(job.id, transformed ? request : undefined))) return
      job.outboundHookRan = true
    }

    /** When the open breaker lets a send through again, spread out over the backlog. */
    const breakerReopensAt = (): number => {
      const cooldownMs = sanitizeOutboundTuning(adapterRow?.outboundTuning).breakerCooldownMs
      const { openedAt } = getAdapterState(adapterId).breaker.snapshot()
      return Math.max(clock() + 1_000, (openedAt ?? clock()) + cooldownMs) + jitter()
    }

    // ── Circuit breaker ───────────────────────────────────────────────────
    if (adapterRuntime.retryAfterUntil && adapterRuntime.retryAfterUntil > now) {
      await markFailed(
        job.id,
        "rate_limited",
        "Provider Retry-After",
        adapterRuntime.retryAfterUntil
      )
      return
    }
    if (!breaker.canPass()) {
      // Multi-bot failover: before deferring, try to re-enqueue the payload
      // through an enabled same-platform sibling from this bot's
      // `failoverAdapterIds`. Single hop only — a job that already failed
      // over once (metadata guard) stays put so two open-circuit bots can't
      // ping-pong it forever.
      if (
        !ephemeral &&
        adapterRow &&
        request.metadata.failoverFromAdapterId === undefined &&
        request.metadata.balancedFromAdapterId === undefined
      ) {
        if (await rerouteJob(job, adapterRow, "failover", request, adapterCache)) return
      }
      // An open breaker is a TRANSIENT adapter condition, not a property of
      // this job: DEFER until the cooldown ends (plus jitter so the whole
      // backlog doesn't stampede the half-open probe), never dead-letter.
      // `markFailed` leaves `attempts` untouched, so breaker deferrals
      // don't consume the max-attempts budget; jobs that genuinely exceed
      // it still dead-letter via the max-attempts gate below.
      const nextAt = breakerReopensAt()
      await markFailed(job.id, "circuit_open", "Circuit breaker is open — deferred", nextAt)
      await appendAudit({
        adapterId,
        kind: "delivery.error",
        at: now,
        conversationKey,
        idempotencyKey,
        reason: "circuit_open",
        message: `Circuit breaker is open — deferred ${Math.max(0, Math.round((nextAt - now) / 1000))}s`,
      })
      return
    }

    // ── Dead-letter gate: max attempts ────────────────────────────────────
    // Bookkeeping only — no wire event happened here, so the breaker's
    // failure window is NOT fed (a burst of maxed-out retry jobs must not
    // open the circuit by itself).
    if (job.attempts >= MAX_ATTEMPTS) {
      await markDeadlettered(job.id, "max_attempts", `Exceeded ${MAX_ATTEMPTS} attempts`)
      await appendAudit({
        adapterId,
        kind: "delivery.deadlettered",
        at: now,
        conversationKey,
        idempotencyKey,
        reason: "max_attempts",
      })
      return
    }

    const deferRateLimit = async (claimed: boolean): Promise<void> => {
      // Multi-bot load balancing: before deferring behind the exhausted
      // bucket, try to spill the job onto a same-platform sibling from this
      // bot's `balanceAdapterIds` that still has send capacity. Single hop
      // only (shared guard with failover) so saturated bots can't ping-pong.
      // (`rerouteJob` dead-letters the original with a reroute pointer, so
      // the `sending` claim needs no separate rollback on this path.)
      if (
        !ephemeral &&
        adapterRow &&
        request.metadata.failoverFromAdapterId === undefined &&
        request.metadata.balancedFromAdapterId === undefined
      ) {
        if (
          await rerouteJob(
            job,
            adapterRow,
            "balanced",
            request,
            adapterCache,
            claimed ? now : undefined
          )
        )
          return
      }
      // Defer retry by 1 second (the lane-completion wake re-tightens the
      // loop's sleep so the runner re-picks once the deferral elapses).
      // `unclaimSending` refunds the attempt `markSending` charged — a
      // rate-limit deferral is not a delivery attempt.
      const nextAt = now + 1_000
      if (claimed)
        await unclaimSending(job.id, now, "rate_limited", "Token bucket exhausted", nextAt)
      else if (!(await markFailed(job.id, "rate_limited", "Token bucket exhausted", nextAt))) return
      await appendAudit({
        adapterId,
        kind: "rate_limit.tripped",
        at: now,
        conversationKey,
        idempotencyKey,
      })
    }

    // Check capacity without spending a token before planning. Deferred jobs
    // must not mint a new authorization receipt every runner cycle.
    if (opts.signal.aborted) return
    if (bucket.snapshot().available < 1) {
      await deferRateLimit(false)
      return
    }
    try {
      if (!(await raceRunnerSignal(authorizeJob(job, request)))) return
    } catch (err) {
      if (err instanceof RunnerAbortedError || opts.signal.aborted) return
      throw err
    }
    if (opts.signal.aborted) return

    // ── Send ──────────────────────────────────────────────────────────────
    // Atomic claim: if another runner already moved this job out of
    // pending/failed, yield rather than double-send the same message.
    // Claimed BEFORE the token bucket so a lost claim never consumes a
    // rate-limit token.
    const claimed = await markSending(job.id, now)
    if (!claimed) {
      return
    }
    pass.claimedAt = now
    if (opts.signal.aborted) throw new RunnerAbortedError()

    // A different lane may consume capacity while authorization is awaited.
    if (!bucket.tryAcquire()) {
      await deferRateLimit(true)
      return
    }

    // ── Pending message placement (ADR-0239) ──────────────────────────────
    // A plugin's reply or edit target that could not be placed in its
    // conversation when the job was queued is placed now, by the same
    // evidence (`message-placement.ts`) and the running adapter. Elsewhere
    // or unplaceable: dead-lettered. Still unavailable, the bot not running
    // included: retried like a network failure, so it ends at the attempt
    // limit.
    const pendingPlacement = request.metadata.pendingPlacement ?? []
    const deferPlacement = async (
      pointer: (typeof pendingPlacement)[number],
      platform: string
    ): Promise<void> => {
      const message = `Cannot place ${pointer.use} target ${pointer.messageId} in ${conversationKey} yet`
      await markFailed(
        job.id,
        "placement_unavailable",
        message,
        now +
          computeBackoffDelay(job.attempts, {
            baseDelayMs: BASE_BACKOFF_MS,
            maxDelayMs: MAX_BACKOFF_MS,
            jitter: { kind: "absolute", amountMs: jitter },
          }),
        now
      )
      await appendAudit({
        adapterId,
        kind: "delivery.error",
        at: now,
        conversationKey,
        idempotencyKey,
        reason: "placement_unavailable",
        message,
      })
      void trackEvent("connector.message.sent", {
        adapterId,
        platform,
        outcome: "failed",
        errorCode: "placement_unavailable",
      })
    }

    /** The platform may have the message, and only a person or its own word can tell. */
    const recordUnknown = async (message: string): Promise<void> => {
      await markDeliveryUnknown(job.id, now, "delivery_unknown", message)
      nextPlatformAskAt = Math.min(nextPlatformAskAt, clock() + PLATFORM_ASK_DELAY_MS)
      await appendAudit({
        adapterId,
        kind: "delivery.error",
        at: now,
        conversationKey,
        idempotencyKey,
        reason: "delivery_unknown",
        message,
      })
    }

    const adapter = opts.adapters.get(adapterId)
    if (!adapter && pendingPlacement.length > 0) {
      await deferPlacement(pendingPlacement[0]!, "unknown")
      return
    }
    if (!adapter) {
      await markDeadlettered(
        job.id,
        "adapter_not_found",
        `Adapter ${adapterId} not registered`,
        now
      )
      await appendAudit({
        adapterId,
        kind: "delivery.deadlettered",
        at: now,
        conversationKey,
        idempotencyKey,
        reason: "adapter_not_found",
      })
      void trackEvent("connector.message.sent", {
        adapterId,
        platform: "unknown",
        outcome: "failed",
        errorCode: "adapter_not_found",
      })
      return
    }

    // An earlier attempt may have arrived. The platform takes a repeat of it
    // once, but not for ever: past that time sending again is a person's call.
    const replayWindow = dedupeWindow(adapter, request)
    if (job.unconfirmedSince !== undefined && now - job.unconfirmedSince > replayWindow) {
      await recordUnknown(
        "An earlier attempt got no answer, too long ago for the platform to recognise a repeat"
      )
      return
    }

    for (const pointer of pendingPlacement) {
      const placement = await raceRunnerSignal(
        placeMessage(
          { ...pointer, adapterId, conversationKey, conversationRef: request.conversationRef },
          { getAdapter: () => opts.adapters.get(adapterId) ?? adapter }
        )
      )
      if (placement === "within") continue
      if (placement === "unavailable") {
        await deferPlacement(pointer, adapter.meta.type)
        return
      }
      const reason = placement === "elsewhere" ? "destination_foreign" : "destination_unplaced"
      const message =
        placement === "elsewhere"
          ? `The ${pointer.use} target ${pointer.messageId} is in another chat than ${conversationKey}`
          : `The ${pointer.use} target ${pointer.messageId} cannot be placed in ${conversationKey}`
      await markDeadlettered(job.id, reason, message, now)
      await appendAudit({
        adapterId,
        kind: "delivery.deadlettered",
        at: now,
        conversationKey,
        idempotencyKey,
        reason,
        message,
      })
      void trackEvent("connector.message.sent", {
        adapterId,
        platform: adapter.meta.type,
        outcome: "failed",
        errorCode: reason,
      })
      return
    }

    // Host-owned Twin provenance survives draft edits and plugin transforms.
    // Re-assert the visible disclosure at the final external sink.
    request.segments = enforceTwinDisclosureFromProvenance(
      request.segments,
      request.metadata.provenance
    )

    const unsupportedFeature = validateOutboundFeatures(adapter, request)
    if (unsupportedFeature?.error) {
      await markDeadlettered(
        job.id,
        unsupportedFeature.error.code,
        unsupportedFeature.error.message,
        now
      )
      await appendAudit({
        adapterId,
        kind: "delivery.deadlettered",
        at: now,
        conversationKey,
        idempotencyKey,
        reason: unsupportedFeature.error.code,
        message: unsupportedFeature.error.message,
      })
      return
    }

    // Only the Host enqueue's exact job execution is proof. Serialized source,
    // message ids and result-card metadata cannot mint or recover admission.
    const deliveryRun = await getDb().executionRuns.get(`execution:job:outbound:${job.id}`)
    const jobContext = deliveryRun
      ? { sessionId: deliveryRun.sessionId, executionRunId: deliveryRun.id }
      : personalSinkHost.unverifiedPersonalSinkContext("outbound execution unavailable")
    const personalContext = personalDisclosureContextForJob(
      withPersonalSinkAttempt(
        job.personalSourceContext
          ? personalSinkHost.mergePersonalSinkContexts(job.personalSourceContext, jobContext)
          : jobContext
      ),
      job,
      getDb()
    )
    const personalDecision = await checkConnectorPersonalSink(
      personalContext,
      adapterId,
      conversationKey,
      request,
      { request, canNarrow: !request.editTargetMessageId, adapter }
    )
    const originalRequest = request
    let narrowed =
      personalDecision.outcome === "narrow"
        ? await narrowPersonalDelivery(
            adapter,
            conversationKey,
            request,
            personalDecision.person
          ).catch(() => undefined)
        : undefined
    if (narrowed && personalDecision.outcome === "narrow")
      narrowed = await attachPersonalDisclosure(
        personalContext,
        { adapterId, conversationKey },
        originalRequest,
        narrowed,
        personalDecision.persons
      )
    const sendPersonalNotice = async (sentPrivately: boolean) => {
      const destination = job.personalDeliveryNotice ?? {
        conversationKey,
        request: originalRequest,
      }
      await sendPersonalDeliveryNotice(
        adapter,
        destination.conversationKey,
        destination.request,
        sentPrivately,
        noticeStandingOf(job, destination.conversationKey)
      )
    }
    if (personalDecision.outcome !== "allow" && !narrowed) {
      if (personalDecision.outcome === "narrow")
        await checkConnectorPersonalSink(personalContext, adapterId, conversationKey, request, {
          request,
          adapter,
        })
      await markDeadlettered(
        job.id,
        "personal_withheld",
        "Personal content withheld: the person must disclose it before sharing",
        now
      )
      await sendPersonalNotice(false)
      return
    }
    if (narrowed) request = narrowed.request
    let finalPersonalWithheld = false
    const recheckBeforeWire = async (): Promise<boolean> => {
      const checked = await checkConnectorPersonalSink(
        personalContext,
        adapterId,
        narrowed?.conversationKey ?? conversationKey,
        request,
        { request, canNarrow: !request.editTargetMessageId, adapter }
      )
      const receiptNarrowed = async () => {
        const person =
          job.personalNarrowing?.person ??
          (personalDecision.outcome === "narrow"
            ? personalDecision.person
            : checked.outcome === "narrow"
              ? checked.person
              : undefined)
        if (person && (narrowed || job.personalNarrowing))
          await recordPersonalSinkReceipt(
            personalContext,
            [person],
            "narrow",
            request,
            job.personalNarrowing?.originalTarget ?? { adapterId, conversationKey }
          )
      }
      if (checked.outcome === "allow") {
        await receiptNarrowed()
        return true
      }
      const latestNarrow =
        checked.outcome === "narrow"
          ? await narrowPersonalDelivery(
              adapter,
              narrowed?.conversationKey ?? conversationKey,
              request,
              checked.person
            ).catch(() => undefined)
          : undefined
      if (latestNarrow) {
        narrowed = latestNarrow
        request = latestNarrow.request
        await receiptNarrowed()
        return true
      }
      finalPersonalWithheld = true
      return false
    }
    const identityOptions: AdapterSendOptions | undefined = deliveryRun?.sessionId
      ? { executionIdentity: { sessionId: deliveryRun.sessionId, runId: deliveryRun.id } }
      : undefined

    // Edit-vs-send dispatch. When the request carries an
    // `editTargetMessageId`, route to `adapter.edit()` so the platform
    // updates the existing message in place. Adapters that don't
    // implement `edit()` fall back to `send()` and audit the fallback so
    // the caller can detect "you asked for in-place edit but this
    // platform can't do it".
    let result: Awaited<ReturnType<PlatformAdapter["send"]>>
    const editTargetId = request.editTargetMessageId
    let thrownAs: string | undefined
    let preWireAbort:
      | "stopped"
      | "connection_off"
      | "adapter_removed"
      | "adapter_rotated"
      | "not_owned"
      | "notification_revoked"
      | "proactive_push_off"
      | "authorization_withdrawn"
      | "taken_over"
      | "reply_policy_unavailable"
      | "muted"
      | "quiet_hours"
      | "claim_lost"
      | "card_expired"
      | "card_settled"
      | "rate_limited"
      | "circuit_open"
      | null = null
    let preWireOffHold: OffPeriodHold | undefined
    let preWireMuteScope: "adapter" | "conversation" | undefined
    let preWireDeferUntil: number | undefined
    let preWireQuietHours: { from: string; to: string; tz: string } | undefined
    let preWireQuietDeferMs: number | undefined
    const checkClaimBeforeWire =
      job.schedulerDelivery !== undefined ||
      initialCardLifecycle.expiresAt !== undefined ||
      (!editTargetId && request.segments.some((s) => s.type === "a2ui"))
    let cardExpiresAt: number | undefined
    const verifyReadyForWire = async (): Promise<boolean> => {
      if (opts.signal.aborted) {
        preWireAbort = "stopped"
        return false
      }
      const wireNow = clock()
      if (job.notificationOperationKey) {
        const live = await raceRunnerSignal(verifyNotificationJobLive(job, wireNow))
        if (!live.ok || opts.signal.aborted) {
          preWireAbort = opts.signal.aborted ? "stopped" : "notification_revoked"
          return false
        }
      }
      if (job.proactivePushKey) {
        // A failed read is not an answer: it throws, and the job is retried.
        const optIn = await raceRunnerSignal(readForResolution(job.proactivePushKey))
        if (opts.signal.aborted || optIn?.proactivePush !== true) {
          preWireAbort = opts.signal.aborted ? "stopped" : "proactive_push_off"
          return false
        }
      }
      const withdrawn = await raceRunnerSignal(grantWithdrawn(job))
      if (withdrawn || opts.signal.aborted) {
        preWireAbort = opts.signal.aborted ? "stopped" : "authorization_withdrawn"
        return false
      }
      // L13: Re-read adapter & conversation suppression LIVE (uncached) after
      // acquiring the send semaphore so mutes or quiet hours enabled while the
      // job queued behind semaphore slots still stop the wire send.
      const [liveAdapterRow, liveOverride] = await raceRunnerSignal(
        Promise.all([
          getAdapterInstance(adapterId).catch(() => undefined),
          readForResolution(conversationKey).catch(() => null),
        ])
      )
      if (opts.signal.aborted) {
        preWireAbort = "stopped"
        return false
      }
      if (liveAdapterRow) {
        preWireOffHold = offHoldOf(liveAdapterRow, job)
        if (preWireOffHold) {
          preWireAbort = "connection_off"
          return false
        }
        const liveSuppression = resolveInboxSuppression(liveAdapterRow, liveOverride)
        if (liveSuppression.muted) {
          preWireAbort = "muted"
          preWireMuteScope = liveSuppression.mutedScope ?? "adapter"
          preWireDeferUntil = wireNow + MUTED_DEFER_MS
          return false
        }
        if (
          liveSuppression.quietHours &&
          !job.finishesPreview &&
          isInQuietRange(
            wireNow,
            liveSuppression.quietHours.from,
            liveSuppression.quietHours.to,
            liveSuppression.quietHours.tz
          )
        ) {
          preWireAbort = "quiet_hours"
          preWireQuietHours = liveSuppression.quietHours
          preWireQuietDeferMs = msUntilQuietRangeEnd(
            wireNow,
            liveSuppression.quietHours.to,
            liveSuppression.quietHours.tz
          )
          preWireDeferUntil = wireNow + preWireQuietDeferMs
          return false
        }
      }
      const liveAdapter = opts.adapters.get(adapterId)
      if (!liveAdapter) {
        preWireAbort = "adapter_removed"
        return false
      }
      if (liveAdapter !== adapter) {
        preWireAbort = "adapter_rotated"
        return false
      }
      if (opts.ownsAdapter) {
        const owned = await raceRunnerSignal(Promise.resolve(opts.ownsAdapter(adapterId)))
        if (!owned || opts.signal.aborted) {
          preWireAbort = opts.signal.aborted ? "stopped" : "not_owned"
          return false
        }
        const postCheckAdapter = opts.adapters.get(adapterId)
        if (!postCheckAdapter) {
          preWireAbort = "adapter_removed"
          return false
        }
        if (postCheckAdapter !== adapter) {
          preWireAbort = "adapter_rotated"
          return false
        }
      }
      // The sends ahead of this one in the queue for a slot may have been told
      // to pause, or may have failed. That holds for this one too.
      const { retryAfterUntil, breaker: liveBreaker } = getAdapterState(adapterId)
      if (retryAfterUntil !== undefined && retryAfterUntil > clock()) {
        preWireAbort = "rate_limited"
        preWireDeferUntil = retryAfterUntil
        return false
      }
      if (!liveBreaker.canPass()) {
        preWireAbort = "circuit_open"
        preWireDeferUntil = breakerReopensAt()
        return false
      }
      if (checkClaimBeforeWire) {
        const freshJob = await raceRunnerSignal(getDb().outboundQueue.get(job.id))
        if (opts.signal.aborted) {
          preWireAbort = "stopped"
          return false
        }
        if (!holdsOutboundClaim(freshJob, now)) {
          preWireAbort = "claim_lost"
          return false
        }
        const lifecycle = readOutboundJobCardLifecycle(freshJob)
        const answered =
          lifecycle.pendingCardSettlement !== undefined ||
          (await raceRunnerSignal(movedApprovalClosed(job.idempotencyKey, wireNow)))
        if (answered) {
          preWireAbort = "card_settled"
          return false
        }
        cardExpiresAt = lifecycle.expiresAt
      }
      // Last, so nothing stands between a person taking over and the wire.
      const allowed = await raceRunnerSignal(aiReplyAllowed(job).catch(() => undefined))
      if (!allowed) {
        preWireAbort = allowed === undefined ? "reply_policy_unavailable" : "taken_over"
        return false
      }
      return true
    }
    const enterWire = (): boolean => {
      const startedAt = clock()
      if (cardExpiresAt !== undefined && cardExpiresAt <= startedAt) {
        preWireAbort = "card_expired"
        return false
      }
      pass.wireStartedAt = startedAt
      onEnteredWire?.()
      return true
    }
    const abortedPlaceholderResult: Awaited<ReturnType<PlatformAdapter["send"]>> = {
      ok: false,
      error: { code: "runner_stopped", message: "Outbound runner stopped", retryable: true },
    }
    try {
      if (editTargetId && typeof adapter.edit === "function") {
        result = await sendSemaphore.run(async () => {
          if (!(await raceRunnerSignal(recheckBeforeWire()))) {
            return {
              ok: false,
              error: {
                code: "personal_withheld",
                message: "Personal content withheld",
                retryable: false,
              },
            }
          }
          if (!(await verifyReadyForWire()) || !enterWire()) return abortedPlaceholderResult
          return adapter.edit!(editTargetId, request)
        }, opts.signal)
      } else {
        if (editTargetId) {
          await appendAudit({
            adapterId,
            kind: "delivery.error",
            at: now,
            conversationKey,
            idempotencyKey,
            reason: "edit_unsupported",
            message: `${adapterId} adapter has no edit() — falling back to send()`,
          })
        }
        result = await sendSemaphore.run(async () => {
          if (!(await raceRunnerSignal(recheckBeforeWire()))) {
            return {
              ok: false,
              error: {
                code: "personal_withheld",
                message: "Personal content withheld",
                retryable: false,
              },
            }
          }
          const resolvedAssets = await raceRunnerSignal(resolveOutboundAssetSegments(request))
          if (!resolvedAssets.ok) {
            return {
              ok: false,
              error: {
                code: "validation",
                message: resolvedAssets.message,
                retryable: false,
              },
            }
          }
          const wireRequest = resolvedAssets.request
          // Reading the files takes time in which anything can change: ask after
          // it, and hand the request over without waiting for anything else.
          if (!(await verifyReadyForWire()) || !enterWire()) return abortedPlaceholderResult
          const sendOptions: AdapterSendOptions = { ...identityOptions }
          if (connectorVendor(adapter.meta.type)?.resumesMultipart) {
            const deliveredParts = [...(job.deliveredParts ?? [])]
            sendOptions.deliveredParts = deliveredParts
            sendOptions.onPartDelivered = async (part) => {
              deliveredParts.push(part)
              const db = getDb()
              await db.transaction("rw", db.outboundQueue, async () => {
                const current = await db.outboundQueue.get(job.id)
                if (current?.status !== "sending" || current.claimedAt !== now)
                  throw new OutboundSourceChangedError("Multipart delivery claim changed")
                await db.outboundQueue.update(job.id, { deliveredParts, updatedAt: clock() })
              })
              if (part.id)
                await recordDeliveredMessage(adapterId, conversationKey, part.id, {
                  platformChatId: part.chatId,
                  sessionId: job.aiReply?.sessionId,
                })
            }
          }
          if (adapter.meta.capabilities.includes("events.delivery-status"))
            sendOptions.onPendingReceipt = async (receipt) => {
              await markAwaitingDeliveryReceipt(job.id, receipt)
            }
          return Object.keys(sendOptions).length > 0
            ? adapter.send(wireRequest, sendOptions)
            : adapter.send(wireRequest)
        }, opts.signal)
      }
    } catch (err: unknown) {
      if (pass.wireStartedAt === undefined) throw err
      thrownAs = err instanceof Error ? err.name : "Error"
      // A send that throws and one that reports a lost connection say the same.
      result = {
        ok: false,
        error: {
          code: "network",
          message: err instanceof Error ? err.message : String(err),
          retryable: true,
        },
      }
    }

    if (preWireAbort !== null) {
      if (preWireAbort === "claim_lost") return
      if (preWireAbort === "notification_revoked") {
        await deleteOutboundJob(job.id)
        return
      }
      if (preWireAbort === "proactive_push_off") {
        await deleteOutboundJob(job.id)
        await appendAudit({
          adapterId,
          kind: "notify.im_skipped",
          at: clock(),
          conversationKey,
          idempotencyKey,
          reason: "opt_in_off",
        })
        return
      }
      if (preWireAbort === "authorization_withdrawn") {
        // Planned again on the next pass, by what still authorizes it.
        await unclaimSending(
          job.id,
          now,
          "authorization_withdrawn",
          "What allowed this delivery was withdrawn",
          clock()
        )
        return
      }
      if (preWireAbort === "connection_off") {
        await leaveUnsentWhileOff(job, preWireOffHold!, now)
        return
      }
      if (preWireAbort === "taken_over") {
        await keepAiReplyAsDraft(job, originalRequest, now)
        return
      }
      if (preWireAbort === "reply_policy_unavailable") {
        await unclaimSending(
          job.id,
          now,
          "reply_policy_unavailable",
          "The conversation's settings could not be read",
          clock() + BASE_BACKOFF_MS
        )
        return
      }
      if (preWireAbort === "card_settled" || preWireAbort === "card_expired") {
        const reason =
          preWireAbort === "card_settled" ? "card_settled_before_send" : "card_expired_before_send"
        const message =
          preWireAbort === "card_settled"
            ? "Approval card settled before delivery"
            : "Approval card expired before delivery"
        if (!(await markDeadlettered(job.id, reason, message, now))) return
        await appendAudit({
          adapterId,
          kind: "delivery.deadlettered",
          at: clock(),
          conversationKey,
          idempotencyKey,
          reason,
          message,
        })
        return
      }
      if (preWireAbort === "muted") {
        const wireNow = clock()
        const reasonMsg =
          preWireMuteScope === "conversation"
            ? "Conversation is muted"
            : "Adapter is globally muted"
        await unclaimSending(
          job.id,
          now,
          "muted",
          reasonMsg,
          preWireDeferUntil ?? wireNow + MUTED_DEFER_MS
        )
        if (!mutedAuditedJobs.has(job.id)) {
          mutedAuditedJobs.add(job.id)
          await appendAudit({
            adapterId,
            kind: "delivery.error",
            at: wireNow,
            conversationKey,
            idempotencyKey,
            reason: "muted",
            message: `${reasonMsg} — delivery deferred`,
          })
        }
        return
      }
      if (preWireAbort === "quiet_hours") {
        const wireNow = clock()
        const deferMs = preWireQuietDeferMs ?? MUTED_DEFER_MS
        await unclaimSending(
          job.id,
          now,
          "quiet_hours",
          "Within quiet hours window",
          preWireDeferUntil ?? wireNow + deferMs
        )
        const qh = preWireQuietHours
        await appendAudit({
          adapterId,
          kind: "delivery.error",
          at: wireNow,
          conversationKey,
          idempotencyKey,
          reason: "quiet_hours",
          message: qh
            ? `Within quiet hours [${qh.from}–${qh.to} ${qh.tz}] — deferred ${Math.round(deferMs / 60_000)} min`
            : "Within quiet hours — delivery deferred",
        })
        if (qh) {
          void trackInboxEvent("quiet.deferred", {
            adapterId,
            conversationKey,
            fields: { from: qh.from, to: qh.to, tz: qh.tz, deferMs },
            at: wireNow,
          })
        }
        return
      }
      if (preWireAbort === "adapter_removed" && !opts.signal.aborted) {
        if (pendingPlacement.length > 0) {
          await deferPlacement(pendingPlacement[0]!, "unknown")
          return
        }
        if (ephemeral) {
          await unclaimSending(
            job.id,
            now,
            "adapter_not_found",
            "Lark adapter is not registered yet",
            clock() + 1_000
          )
          return
        }
        await markDeadlettered(
          job.id,
          "adapter_not_found",
          `Adapter ${adapterId} not registered`,
          now
        )
        await appendAudit({
          adapterId,
          kind: "delivery.deadlettered",
          at: now,
          conversationKey,
          idempotencyKey,
          reason: "adapter_not_found",
        })
        return
      }
      if (preWireAbort === "rate_limited" || preWireAbort === "circuit_open") {
        await unclaimSending(
          job.id,
          now,
          preWireAbort,
          preWireAbort === "rate_limited"
            ? "Provider Retry-After"
            : "Circuit breaker is open — deferred",
          preWireDeferUntil!
        )
        return
      }
      if (preWireAbort === "not_owned") {
        // Due as before, for whoever runs the connection. Here it is left alone
        // until something changes, or this runner would claim it over and over.
        notOwnedUntil.set(adapterId, clock() + NOT_OWNED_RECHECK_MS)
        await unclaimSending(
          job.id,
          now,
          "not_owned",
          "The connection does not run on this device",
          clock()
        )
        return
      }
      await unclaimSending(
        job.id,
        now,
        preWireAbort === "adapter_rotated" ? "adapter_reloaded" : "runner_stopped",
        preWireAbort === "adapter_rotated"
          ? "Adapter instance rotated before wire send"
          : "Outbound runner stopped before wire send",
        clock()
      )
      return
    }

    if (finalPersonalWithheld) {
      await markDeadlettered(
        job.id,
        "personal_withheld",
        "Personal content withheld before the wire send",
        now
      )
      await sendPersonalNotice(false)
      return
    }
    if (!result.ok && result.pendingReceipt) {
      const settled = await markAwaitingDeliveryReceipt(job.id, result.pendingReceipt)
      if (settled?.status === "sent") {
        await flushPendingCardSettlement(job.id)
        try {
          opts.onDelivered?.(conversationKey)
        } catch {
          /* best effort */
        }
        breaker.recordSuccess()
      } else if (settled?.status === "delivery_unknown") {
        await appendAudit({
          adapterId,
          kind: "delivery.pending",
          at: now,
          conversationKey,
          idempotencyKey,
          fields: { receiptId: result.pendingReceipt.id, jobId: job.id },
        })
      }
      return
    }
    if (result.ok) {
      const deliveredAt = clock()
      const platformMsgId = result.platformMessageId
      await markSent(job.id, platformMsgId)
      await flushPendingCardSettlement(job.id)
      await commitPersonalDisclosureHistory(job)
      await finishPersonalDisclosureDelivery(job).catch(() => undefined)
      if (narrowed || job.personalDeliveryNotice)
        await sendPersonalNotice(true).catch((error) =>
          console.warn("[outbound-runner] personal notice delivery failed", error)
        )
      // Delivered-message ledger (exact `reply-to-bot` rule): only a REAL
      // platform id counts. Best-effort, never throws.
      await recordDelivery(adapterId, conversationKey, result, job.aiReply?.sessionId)
      try {
        opts.onDelivered?.(conversationKey)
      } catch {
        /* best-effort — cooldown bookkeeping must never break delivery */
      }
      breaker.recordSuccess()
      adapterRuntime.reauthRecorded = false
      idempotencyCache.set(deliveredAs, platformMsgId)
      await appendAudit({
        adapterId,
        kind: "delivery.success",
        at: now,
        conversationKey,
        idempotencyKey,
      })
      // v49 breadcrumb
      void trackInboxEvent("outbound.sent", {
        adapterId,
        conversationKey,
        occurrence: job.slaReply,
        fields: {
          jobId: job.id,
          attempts: job.attempts + 1,
          platform: adapter.meta.type,
          outboundQueueMs: pass.wireStartedAt! - job.createdAt,
          wireMs: deliveredAt - pass.wireStartedAt!,
        },
        at: deliveredAt,
      })
      void trackEvent("connector.message.sent", {
        adapterId,
        platform: adapter.meta.type,
        outcome: "succeeded",
      })
    } else {
      if (narrowed || job.personalDeliveryNotice)
        await sendPersonalNotice(false).catch(() => undefined)
      const err = result.error!
      await recordDelivery(adapterId, conversationKey, result, job.aiReply?.sessionId)
      void trackEvent("connector.message.sent", {
        adapterId,
        platform: adapter.meta.type,
        outcome: "failed",
        errorCode: thrownAs ?? err.code,
      })
      // The credential (bot or user identity) was rejected after the
      // adapter's own refresh-and-retry-once. The breaker still counts it —
      // an open breaker defers the backlog instead of dead-lettering it — but
      // the Health surfaces need to say "re-authenticate", not "breaker open".
      if (isReauthCode(err.code) && !adapterRuntime.reauthRecorded) {
        adapterRuntime.reauthRecorded = true
        await appendAudit({
          adapterId,
          kind: "adapter.reauth_required",
          at: now,
          conversationKey,
          idempotencyKey,
          reason: err.code,
          message: err.message,
        })
      }
      if (err.code === "identity_reauthorization_required") {
        const resolution = await readForResolution(conversationKey).catch(() => null)
        let draft: Awaited<ReturnType<typeof prepareDraftRow>> | undefined
        if (resolution?.sessionId) {
          const localDraft = await checkPersonalSink(
            personalContext,
            { kind: "host-local" },
            request,
            { kind: "connector-draft", conversationKey }
          )
          if (localDraft.outcome !== "allow") {
            await markDeadlettered(
              job.id,
              "personal_withheld",
              "Personal content cannot enter a Host draft",
              now
            )
            await sendPersonalNotice(false)
            return
          }
          draft = await prepareDraftRow({
            personalExecutionRunId: `execution:job:outbound:${job.id}`,
            conversationKey,
            sessionId: resolution.sessionId,
            segments: request.segments,
            sourceMessageId: request.metadata.sourceMessageId,
            outboundPreview: {
              ...request,
              conversationRef: { ...request.conversationRef, adapterId },
            },
          })
        }
        const held = await holdOutboundForAuthorization(job.id, {
          errorCode: err.code,
          message: err.message,
          ...(draft ? { draft } : {}),
          claimedAt: now,
        })
        if (!held) return
        if (draft) {
          await appendAudit({
            adapterId,
            kind: "draft.prepared",
            at: now,
            conversationKey,
            idempotencyKey,
            reason: err.code,
            message: "Reply saved as a draft; reconnect the user identity before approval",
            fields: { draftId: draft.id },
          })
        }
        await appendAudit({
          adapterId,
          kind: "delivery.deadlettered",
          at: now,
          conversationKey,
          idempotencyKey,
          reason: err.code,
          message: err.message,
        })
        return
      }
      // The request left and no answer says what became of it. Only a platform
      // that takes a repeat once can be asked again.
      const unanswered = err.code === "network" || err.code === "platform_5xx"
      if (
        err.code === "delivery_unknown" ||
        err.code === "reconciliation_required" ||
        (unanswered && replayWindow === 0)
      ) {
        await recordUnknown(err.message)
        breaker.recordFailure()
      } else if (err.retryable) {
        const retryAfter = err.retryAfterMs ?? 0
        if (err.code === "rate_limited" && retryAfter > 0) {
          const live = getAdapterState(adapterId)
          live.retryAfterUntil = Math.max(live.retryAfterUntil ?? 0, clock() + retryAfter)
        }
        const backoff =
          computeBackoffDelay(job.attempts, {
            baseDelayMs: BASE_BACKOFF_MS,
            maxDelayMs: MAX_BACKOFF_MS,
            jitter: { kind: "absolute", amountMs: jitter },
          }) + retryAfter
        await markFailed(job.id, err.code, err.message, now + backoff, now, unanswered)
        // Platform rate limiting (429) is back-pressure, not adapter
        // failure: feeding it to the breaker would let a transient 429
        // storm open the circuit and stall the whole backlog.
        if (err.code !== "rate_limited") {
          breaker.recordFailure()
        }
        await appendAudit({
          adapterId,
          kind: "delivery.error",
          at: now,
          conversationKey,
          idempotencyKey,
          reason: err.code,
          message: err.message,
        })
        void trackInboxEvent("outbound.failed", {
          adapterId,
          conversationKey,
          fields: { code: err.code, retryable: true, attempts: job.attempts + 1 },
          at: now,
        })
      } else {
        // Non-retryable — dead-letter immediately
        await markDeadlettered(job.id, err.code, err.message, now)
        if (err.code !== "rate_limited") {
          breaker.recordFailure()
        }
        await appendAudit({
          adapterId,
          kind: "delivery.deadlettered",
          at: now,
          conversationKey,
          idempotencyKey,
          reason: err.code,
          message: err.message,
        })
        void trackInboxEvent("outbound.failed", {
          adapterId,
          conversationKey,
          fields: { code: err.code, retryable: false, attempts: job.attempts + 1 },
          at: now,
        })
      }
    }
  }

  /**
   * Ask each chat's platform whether the messages nobody knows the fate of are
   * there. A message found counts as sent; one the platform does not show is a
   * person's to decide, and says when it was looked for. A platform that does
   * not answer is asked again, a few times.
   */
  async function askPlatformsAboutUnknown(): Promise<void> {
    const waiting = await listAwaitingDeliveryVerdict()
    const open = new Set(waiting.map((job) => job.id))
    for (const id of unansweredAsks.keys()) if (!open.has(id)) unansweredAsks.delete(id)
    for (const job of waiting) {
      if (opts.signal.aborted) return
      const adapter = opts.adapters.get(job.adapterId)
      if (job.platformCheckedAt !== undefined || !canAskPlatform(adapter, job)) continue
      if (adapterHeld(job.adapterId)) continue
      const asks = unansweredAsks.get(job.id) ?? 0
      if (asks >= PLATFORM_ASKS_MAX) continue
      if (clock() - job.claimedAt! < PLATFORM_ASK_DELAY_MS) continue
      unansweredAsks.set(job.id, asks + 1)
      try {
        const answer = await raceRunnerSignal(askPlatform(adapter, job))
        if (!answer.found) {
          if (answer.searched) await recordNotFoundOnPlatform(job.id, clock())
          continue
        }
        const messageId = answer.messageIds.at(-1)
        if (!(await resolveUnknownDelivery(job.id, "delivered", messageId))) continue
        for (const id of answer.messageIds)
          await recordDeliveredMessage(job.adapterId, job.conversationKey, id, {
            sessionId: job.aiReply?.sessionId,
          })
        opts.onDelivered?.(job.conversationKey)
      } catch (err) {
        if (opts.signal.aborted) return
        console.warn("[outbound-runner] asking the platform about a message failed:", err)
      }
    }
  }

  // ── Wake coordination ───────────────────────────────────────────────────
  //
  // The loop sleeps until the next thing that could change what's actionable:
  // a fresh enqueue (external event) or the next retry deadline (timeout). A
  // completed lane also wakes it so a job rescheduled to a sooner deadline
  // (rate-limit 1s defer, etc.) re-tightens the sleep. `pendingWake` guards
  // against a wake that lands between two waits (lost-wakeup). This mirrors
  // the `Notify` + sleep-until-next-deadline shape of the Rust cron daemon.
  let pendingWake = false
  let wakeResolver: (() => void) | null = null
  const wake = (): void => {
    pendingWake = true
    const r = wakeResolver
    wakeResolver = null
    if (r) r()
  }
  const waitForWakeOrTimeout = (ms: number): Promise<void> =>
    new Promise<void>((resolve) => {
      if (pendingWake || opts.signal.aborted) {
        pendingWake = false
        resolve()
        return
      }
      let settled = false
      const settle = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        opts.signal.removeEventListener("abort", settle)
        wakeResolver = null
        pendingWake = false
        resolve()
      }
      const timer = setTimeout(settle, ms)
      wakeResolver = settle
      opts.signal.addEventListener("abort", settle, { once: true })
    })

  // Wake on every enqueue (any of the ai-run / manual / workflow / draft
  // paths). Unsubscribed in the `finally` below.
  const unsubscribeEnqueue = subscribeOutboundEnqueued(() => {
    // Connections coming up announce themselves here too.
    notOwnedUntil.clear()
    wake()
  })
  const unsubscribeCardSettlement = subscribePendingCardSettlement((jobId) => {
    void flushPendingCardSettlement(jobId)
  })
  // Not due yet is not out of reach: once a person takes over, what the AI still
  // had to say there becomes their draft now, not when its time comes.
  const takenOver = Dexie.liveQuery(async () => {
    const refused: OutboundJobRow[] = []
    for (const job of await listWaitingAiReplies(clock()))
      if (!(await aiReplyAllowed(job).catch(() => true))) refused.push(job)
    return refused
  }).subscribe({
    next: (jobs) => {
      for (const job of jobs)
        void keepAiReplyAsDraft(job, requestOf(job)).then(wake, (err) =>
          console.error("[outbound-runner] keeping a reply as a draft failed:", err)
        )
    },
    error: (err) => console.error("[outbound-runner] watching for take-overs failed:", err),
  })
  const preWireTasks = new Set<Promise<void>>()

  let cursor: { pending: number; failed: number } | undefined
  // ── Wake-driven loop ──────────────────────────────────────────────────────
  try {
    await reconcileOutboundJobExecutions()
    for (const row of await listActiveReroutes())
      holdLaneFor(row.reroutedFrom!.conversationKey, row.id)
    while (!opts.signal.aborted) {
      // CRM (v83): reopen snoozed conversations whose snooze window has
      // elapsed, so a snooze wakes on schedule even when no inbound arrives.
      // Runs each loop tick (≤ idle cap); best-effort — a failure here must
      // never stall outbound delivery.
      await wakeSnoozedConversations(clock()).catch(() => undefined)

      // Stale-claim recovery (startup + every five minutes): flip `sending` rows
      // orphaned by a crashed/reloaded runner (claimed > 5 min ago, never
      // settled) back to `failed` (or directly to `delivery_unknown` when the
      // adapter is not remotely idempotent) in a single transaction.
      if (clock() >= nextStaleRecoveryAt) {
        try {
          await expirePendingReceipts(clock())
          for (const id of await listUnsettledCardIds()) await flushPendingCardSettlement(id)
          let waitingForAdapter = false
          const recoveredRows = await recoverStaleSendingJobs(clock(), undefined, {
            // A connection that is still starting says nothing yet about its
            // platform. It wakes the runner once it is up.
            defer: ({ adapterId }) => {
              const starting = opts.deferAdapter?.(adapterId) === true
              waitingForAdapter ||= starting
              return starting
            },
            canRetry: (row) =>
              clock() - (row.unconfirmedSince ?? row.claimedAt ?? row.createdAt) <=
              dedupeWindow(opts.adapters.get(row.adapterId), row.request),
          })
          for (const row of recoveredRows) {
            if (row.status === "delivery_unknown") {
              await appendAudit({
                adapterId: row.adapterId,
                kind: "delivery.error",
                at: clock(),
                conversationKey: row.conversationKey,
                idempotencyKey: row.idempotencyKey,
                reason: "delivery_unknown",
                message: "Stale send has an ambiguous remote outcome and requires reconciliation",
              }).catch(() => undefined)
              continue
            }
            await appendAudit({
              adapterId: row.adapterId,
              kind: "delivery.error",
              at: clock(),
              conversationKey: row.conversationKey,
              idempotencyKey: row.idempotencyKey,
              reason: "stale_sending_recovered",
              message: "Recovered a stale sending claim — retrying now",
            }).catch(() => undefined)
          }
          nextStaleRecoveryAt = waitingForAdapter ? clock() : clock() + STALE_RECOVERY_INTERVAL_MS
        } catch (err) {
          console.error("[outbound-runner] stale-sending recovery failed:", err)
          nextStaleRecoveryAt = clock() + STALE_RECOVERY_INTERVAL_MS
        }
      }

      // Beside the queue, never in its way: a history read can take a while.
      if (clock() >= nextPlatformAskAt && !askingPlatforms) {
        nextPlatformAskAt = clock() + PLATFORM_ASK_INTERVAL_MS
        askingPlatforms = true
        void askPlatformsAboutUnknown()
          .catch((err) =>
            console.error("[outbound-runner] reading unknown deliveries failed:", err)
          )
          .finally(() => {
            askingPlatforms = false
            wake()
          })
      }

      // Drain everything currently due into per-conversation lanes in one
      // pass. Lanes run concurrently across conversations and FIFO within
      // one; the `inFlight` guard prevents re-enqueuing a job that is still
      // `pending` while its lane spins up.
      try {
        const drainNow = clock()
        await releaseSettledReroutes()
        const activeLaneKeys = new Set<string>(reroutedLanes.keys())
        for (const [laneKey, lane] of lanes) {
          if (lane.pendingCount() > 0) activeLaneKeys.add(laneKey)
        }
        // L09: Resolve up to OUTBOUND_DUE_BATCH_SIZE distinct dispatchable
        // conversation heads, paging past blocked or active-lane conversations
        // so one backed-up chat can never starve other bots.
        const {
          heads: resolvedHeads,
          hasMore,
          cursor: nextCursor,
        } = await listDueConversationHeads({
          cursor,
          now: drainNow,
          limit: OUTBOUND_DUE_BATCH_SIZE,
          excludeConversationKeys: activeLaneKeys,
          deferAdapter: adapterHeld,
        })
        cursor = nextCursor
        lastDueBatchSize = resolvedHeads.length
        publishSchedulerState()
        if (hasMore) wake()
        // Per-drain caches shared only for the first job per lane so a busy
        // burst re-reads live mute/quiet-hours state (L13).
        const adapterCache = new Map<string, AdapterInstanceRow | undefined>()
        const overrideCache = new Map<string, ConversationOverrideRow | null>()
        for (const job of resolvedHeads) {
          if (!job || opts.signal.aborted) continue
          if (inFlight.has(job.id)) continue
          inFlight.add(job.id)
          const { conversationKey } = job
          let resolvePreWire!: () => void
          const preWirePromise = new Promise<void>((resolve) => {
            resolvePreWire = resolve
          })
          preWireTasks.add(preWirePromise)
          void preWirePromise.finally(() => {
            preWireTasks.delete(preWirePromise)
          })
          getLane(conversationKey).enqueue(async () => {
            let current: OutboundJobRow | undefined = job
            let processed = 0
            try {
              while (current && processed < OUTBOUND_DUE_BATCH_SIZE && !opts.signal.aborted) {
                const currentId: string = current.id
                let currentWireRelease: (() => void) | undefined
                const currentWirePromise = new Promise<void>((resolve) => {
                  currentWireRelease = resolve
                })
                preWireTasks.add(currentWirePromise)
                try {
                  await processJob(
                    currentId,
                    current.adapterId,
                    processed === 0 ? adapterCache : undefined,
                    processed === 0 ? overrideCache : undefined,
                    currentWireRelease
                  )
                } finally {
                  currentWireRelease?.()
                  preWireTasks.delete(currentWirePromise)
                }
                inFlight.delete(currentId)
                processed += 1
                if (opts.signal.aborted) break

                const settled: OutboundJobRow | undefined =
                  await getDb().outboundQueue.get(currentId)
                if (opts.signal.aborted) break
                if (!settled || !isOutboundTerminal(settled.status, settled.pendingReceipt)) break
                if (reroutedLanes.has(conversationKey)) break
                const next: OutboundJobRow | undefined = await findNextActiveOutboundSibling(
                  settled
                ).catch(() => undefined)
                if (
                  opts.signal.aborted ||
                  !next ||
                  next.status === "sending" ||
                  next.status === "delivery_unknown" ||
                  next.nextAttemptAt > clock() ||
                  inFlight.has(next.id)
                ) {
                  break
                }
                inFlight.add(next.id)
                current = next
              }
            } finally {
              resolvePreWire()
              if (current) inFlight.delete(current.id)
            }
          })
        }
      } catch (err) {
        // Transient DB errors self-heal on the next pass, but a PERSISTENT
        // Dexie failure must be visible: log every occurrence and audit at
        // most once per minute (`adapter.error` under the runner pseudo-id).
        const msg = err instanceof Error ? err.message : String(err)
        console.error("[outbound-runner] drain pass failed:", msg)
        const nowMs = clock()
        if (nowMs - lastDrainErrorAuditAt >= DRAIN_ERROR_AUDIT_THROTTLE_MS) {
          lastDrainErrorAuditAt = nowMs
          await appendAudit({
            adapterId: RUNNER_AUDIT_ADAPTER_ID,
            kind: "adapter.error",
            at: nowMs,
            reason: "drain_failed",
            message: msg,
          }).catch(() => undefined)
        }
      }

      if (opts.signal.aborted) break

      // Sleep until the next future retry deadline, capped by the idle
      // ceiling. `undefined` means nothing is scheduled — sleep the full cap
      // and rely on the enqueue/lane wake to fire sooner.
      let sleepMs = idleCapMs
      try {
        const nextAt = Math.min(
          (await peekNextWakeAt(clock())) ?? Infinity,
          // A round under way wakes the loop when it is done.
          askingPlatforms ? Infinity : nextPlatformAskAt
        )
        sleepMs = Math.max(0, Math.min(idleCapMs, nextAt - clock()))
      } catch {
        // Fall back to the idle cap on a transient read error.
      }

      if (opts.signal.aborted) break
      await waitForWakeOrTimeout(sleepMs)
    }
  } finally {
    unsubscribeEnqueue()
    unsubscribeCardSettlement()
    takenOver.unsubscribe()
    if (preWireTasks.size > 0) {
      let giveUp: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        Promise.allSettled(preWireTasks),
        new Promise((resolve) => {
          giveUp = setTimeout(resolve, SHUTDOWN_HANDOFF_MS)
        }),
      ])
      clearTimeout(giveUp)
    }
    // Surrender ownership of the runtime-state registry only if we still own
    // it. A second runner instance (test scenarios) may have replaced us
    // while we were running; in that case the registry already points at
    // the newer Map and we must not clobber it back to null.
    if (currentAdapterStateMap === adapterState) {
      currentAdapterStateMap = null
    }
  }
}
