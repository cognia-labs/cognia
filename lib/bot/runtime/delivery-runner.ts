import { loggers } from "@cognia/logging"
import { formatErrorValue } from "@/lib/error/serialize-error"
import { botInputStillMatches } from "@/lib/bot/events/input-binding"
/**
 * The loop that drains the Bot delivery queue.
 *
 * Everything before this point enqueues. This is what makes any of it run, and
 * it is deliberately small: claim a due delivery, resolve what it belongs to,
 * hand it to the run driver, move on. Every decision it could have made is
 * already made somewhere testable (routing in the router, retry in the queue,
 * failure classification in the run driver).
 *
 * One runner per Host, identified by `owner`. The lease on each delivery is
 * what keeps two Hosts from running the same one, and an expired lease is what
 * lets a crashed Host's work be picked up rather than stranded.
 */

import {
  claimBotDelivery,
  countActiveBotDeliveriesForKey,
  countLeftOverBotDeliveries,
  countRunningBotDeliveriesForInstallation,
  deferBotDeliveryUntilReady,
  dismissBotDelivery,
  handBotReplyToWaitingRun,
  listDueBotDeliveries,
  pruneSettledBotDeliveries,
  recoverAbandonedBotDelivery,
  recoverStaleBotDeliveries,
  renewBotDeliveryLease,
} from "@/lib/db/bot-event-deliveries"
import { getBotInstallation } from "@/lib/db/bot-installations"
import { prunePeerMessages, sweepPeerRoutes } from "@/lib/db/peer-messages"
import { reconcilePeerRequests } from "@/lib/bot/peer/requests"
import { bootReplayAllowed, whenBootReplayAllowed } from "@/lib/runtime/boot-replay"
import type { BotEventDeliveryRow } from "@/lib/db/bot-types"
import {
  awaitsBotRegistration,
  isRunnableBot,
  maxConcurrentBotRuns,
  resolveInstalledBot,
} from "@/lib/bot/installed-bot"
import { runsHere } from "@/lib/placement/ownership"
import type { PluginBotPolicyV1 } from "@cognia/plugin-contract/types/plugin/plugin-bot"

import { resolveBotInstallationCwd } from "./resolve-cwd"
import { cancelLiveBotRun } from "./live-runs"
import { botRunId, runBotDelivery, type BotRunOutcome } from "./run"
import {
  BOT_RUN_PUBLICATION_FLUSH_INTERVAL_MS,
  countLeftOverStagedBotRunPublications,
  flushStagedBotRunPublications,
  settleDeadletteredBotRun,
} from "./run-publication"

/** How often the loop looks for due deliveries. */
export const BOT_RUNNER_INTERVAL_MS = 2_000

/** How often settled rows are swept. Once an hour is plenty for a 14-day TTL. */
export const BOT_RUNNER_PRUNE_INTERVAL_MS = 60 * 60_000

/** How many deliveries one pass takes. Bounded so one Bot cannot starve others. */
export const BOT_RUNNER_BATCH = 5

/**
 * How long a live heartbeat tolerates a temporarily unregistered plugin Bot
 * (e.g. during plugin reload) before cancelling the attempt. Local definitions
 * have no reload phase and cancel immediately if deleted.
 */
export const BOT_HEARTBEAT_PLUGIN_RELOAD_GRACE_MS = 60_000

export interface BotDeliveryRunnerOptions {
  /** Identifies this runner's lease. One per Host. */
  owner: string
  intervalMs?: number
  batch?: number
  organizationPolicy?: PluginBotPolicyV1
  /**
   * Resolve the directory a run works in.
   *
   * Defaults to `resolveBotInstallationCwd`. It is a default rather than
   * something each caller passes because there are two call sites (the desktop
   * initializer and the headless registration) and neither passed one, which is
   * how `executors/agent-turn.ts` came to refuse every run it was handed.
   */
  resolveCwd?: (installationId: string) => Promise<string | undefined> | string | undefined
  now?: () => number
  /** Internal host shutdown cancellation. */
  signal?: AbortSignal
}

export interface BotDeliveryAttempt {
  deliveryId: string
  outcome: BotRunOutcome | { status: "skipped"; reason: BotSkipReason }
}

export type BotSkipReason =
  /** Another runner holds a live lease. */
  | "leased_elsewhere"
  /**
   * The previous attempt was abandoned by a host that stopped. It has been
   * charged one attempt and returned to the queue, and comes back after its
   * backoff rather than being re-run in the same pass.
   */
  | "recovered"
  /** The installation is gone, disabled, paused or owned by another host. */
  | "not_runnable"
  /**
   * The installation is enabled here but its Bot has not registered yet. The
   * delivery went back to the queue without spending an attempt.
   */
  | "not_ready"
  /** Another delivery with the same concurrency key is in flight. */
  | "serialised"
  /**
   * The installation already runs its `maxConcurrentRuns`. The row stays
   * pending, uncharged, and is picked up once a slot frees.
   */
  | "throttled"
  /**
   * A run is already parked on this event's correlation key. The row stays so
   * that run can read its envelope on re-entry, but starting a second run for
   * the answer the first one asked for would be a duplicate.
   */
  | "consumed_by_wait"
  /**
   * The run this event would answer was just given another reply and has not
   * read it. The row stays queued, uncharged, until that run asks again or
   * moves on.
   */
  | "held_for_wait"

/**
 * Run one pass. Exported so a Host can drive the loop on its own schedule and
 * so tests can step it deterministically instead of waiting on timers.
 */
export async function drainBotDeliveries(
  options: BotDeliveryRunnerOptions
): Promise<BotDeliveryAttempt[]> {
  const now = options.now ?? Date.now
  // Select runnable, distinct keys and installations with a free slot BEFORE
  // applying the batch limit. Otherwise a busy repository's pending prefix, or
  // an installation already at its `maxConcurrentRuns`, can fill every batch
  // with work that is only skipped while ready work elsewhere starves. The
  // claim still checks both atomically against competing passes.
  const due = await listDueBotDeliveries(
    options.batch ?? BOT_RUNNER_BATCH,
    now(),
    true,
    (installationId) => effectiveMaxConcurrentRuns(installationId, options)
  )

  return Promise.all(
    due.map(async (delivery) => ({
      deliveryId: delivery.id,
      outcome: await attemptDelivery(delivery, options, now),
    }))
  )
}

async function attemptDelivery(
  delivery: BotEventDeliveryRow,
  options: BotDeliveryRunnerOptions,
  now: () => number
): Promise<BotRunOutcome | { status: "skipped"; reason: BotSkipReason }> {
  // A run waiting on this correlation is the intended recipient. Checked
  // before the claim, by the rule the waiting step applies: a reply this hands
  // over is one the run accepts, and one it would refuse runs on its own.
  if (delivery.correlation) {
    const handover = await handBotReplyToWaitingRun(delivery.id, now())
    if (handover === "consumed") return { status: "skipped", reason: "consumed_by_wait" }
    if (handover === "held") return { status: "skipped", reason: "held_for_wait" }
  }

  // Recovery runs BEFORE the claim, for the same reason serialisation does: the
  // claim rewrites the row, so afterwards nothing can tell an attempt that was
  // abandoned from one that is simply starting.
  const recovery = await recoverAbandonedBotDelivery(delivery.id, settleDeadletteredBotRun, now())
  if (recovery) return { status: "skipped", reason: "recovered" }

  // Serialisation is checked BEFORE the claim. Claiming first would make this
  // delivery look in-flight to its own sibling check.
  if (delivery.concurrencyKey) {
    const active = await countActiveBotDeliveriesForKey(delivery.concurrencyKey, now(), delivery.id)
    if (active > 0) return { status: "skipped", reason: "serialised" }
  }

  // The effective ceiling (organisation, plugin, definition and installation
  // folded) decides the slot count. Resolved before the claim because the
  // claim is where the count is enforced; an installation that cannot be
  // resolved has no ceiling to apply and is dismissed after the claim below.
  const maxConcurrentRuns = await effectiveMaxConcurrentRuns(delivery.installationId, options)
  if (
    maxConcurrentRuns !== undefined &&
    (await countRunningBotDeliveriesForInstallation(delivery.installationId, now(), delivery.id)) >=
      maxConcurrentRuns
  ) {
    return { status: "skipped", reason: "throttled" }
  }

  const claimed = await claimBotDelivery(delivery.id, options.owner, now(), {
    ...(maxConcurrentRuns !== undefined ? { maxConcurrentRuns } : {}),
  })
  if (!claimed) {
    // A parallel attempt in this same pass can take the last slot between the
    // check above and the claim; the claim enforced it, so say so.
    const full =
      maxConcurrentRuns !== undefined &&
      (await countRunningBotDeliveriesForInstallation(
        delivery.installationId,
        now(),
        delivery.id
      )) >= maxConcurrentRuns
    return { status: "skipped", reason: full ? "throttled" : "leased_elsewhere" }
  }

  const installation = await getBotInstallation(claimed.installationId)
  if (!installation) {
    await dismissBotDelivery(claimed.id, "installation was removed", now())
    return { status: "skipped", reason: "not_runnable" }
  }

  const resolved = await resolveInstalledBot(installation, {
    ...(options.organizationPolicy ? { organizationPolicy: options.organizationPolicy } : {}),
  })
  if (!resolved || (!isRunnableBot(resolved) && !installation.paused)) {
    // A plugin still loading, or reloading, closes the gap by itself: the work
    // waits for it, as intake keeps an event for it. A disabled or remotely
    // owned installation will not become runnable here by waiting.
    if (awaitsBotRegistration(installation, resolved)) {
      const deferred = await deferBotDeliveryUntilReady(claimed.id, options.owner, now())
      return {
        status: "skipped",
        reason: deferred?.status === "deadletter" ? "not_runnable" : "not_ready",
      }
    }
    await dismissBotDelivery(claimed.id, "installation is not runnable", now())
    return { status: "skipped", reason: "not_runnable" }
  }

  if (!botInputStillMatches(installation, resolved.definition, claimed.envelope)) {
    const { cancelAcceptedBotDeliveries } = await import("./run")
    await cancelAcceptedBotDeliveries(installation.id, claimed.id)
    return { status: "skipped", reason: "not_runnable" }
  }
  const cwd = await (options.resolveCwd ?? resolveBotInstallationCwd)(installation.id)
  // The run driver settles an already-owned claim even if shutdown happened
  // during workspace resolution; skipping here would strand the live lease.
  const cancel = () => cancelLiveBotRun(botRunId(claimed.id))
  options.signal?.addEventListener("abort", cancel, { once: true })
  let heartbeatRunning = false
  let pluginUnregisteredSince: number | undefined
  const abortAndStopHeartbeat = () => {
    clearInterval(heartbeat)
    cancel()
  }
  const heartbeat = setInterval(() => {
    if (heartbeatRunning) return
    heartbeatRunning = true
    void (async () => {
      const tickNow = now()
      const latest = await getBotInstallation(installation.id)
      // ADR-0174: pausing an installation lets an active attempt finish, so
      // `latest.paused` deliberately does not cancel here. Disabled, removed,
      // or migrated installations do cancel immediately.
      if (!latest || latest.status !== "enabled" || !runsHere(latest.owner)) {
        abortAndStopHeartbeat()
        return
      }
      const current = await resolveInstalledBot(latest, {
        ...(options.organizationPolicy ? { organizationPolicy: options.organizationPolicy } : {}),
      })
      if (!current) {
        if (latest.definitionSource === "local") {
          abortAndStopHeartbeat()
          return
        }
        pluginUnregisteredSince ??= tickNow
        if (tickNow - pluginUnregisteredSince >= BOT_HEARTBEAT_PLUGIN_RELOAD_GRACE_MS) {
          abortAndStopHeartbeat()
          return
        }
      } else {
        pluginUnregisteredSince = undefined
      }
      if (!(await renewBotDeliveryLease(claimed.id, options.owner, tickNow))) {
        abortAndStopHeartbeat()
      }
    })()
      .catch((err: unknown) => {
        // A transient Dexie read hiccup must not kill a healthy live run;
        // BOT_DELIVERY_LEASE_MS (120 s) remains the hard crash backstop.
        loggers.app.warn("bot delivery heartbeat check failed", {
          deliveryId: claimed.id,
          owner: options.owner,
          error: formatErrorValue(err),
        })
      })
      .finally(() => {
        heartbeatRunning = false
      })
  }, 30_000)
  try {
    return await runBotDelivery({
      delivery: claimed,
      resolved,
      now,
      signal: options.signal,
      ...(cwd ? { cwd } : {}),
    })
  } finally {
    clearInterval(heartbeat)
    options.signal?.removeEventListener("abort", cancel)
  }
}

async function effectiveMaxConcurrentRuns(
  installationId: string,
  options: BotDeliveryRunnerOptions
): Promise<number | undefined> {
  const installation = await getBotInstallation(installationId)
  if (!installation) return undefined
  const resolved = await resolveInstalledBot(installation, {
    ...(options.organizationPolicy ? { organizationPolicy: options.organizationPolicy } : {}),
  })
  return maxConcurrentBotRuns(resolved)
}

/**
 * Reclaim, at boot, the attempts this host was executing when it stopped,
 * failing the runs of any the recovery dead-letters. The one boot entry point
 * both hosts call before {@link startBotDeliveryRunner}, so neither recovers a
 * delivery and leaves its run reading `running`.
 */
export async function recoverStaleBotAttempts(input: {
  owner: string
  now?: number
  random?: () => number
}): Promise<number> {
  const recover = () => recoverStaleBotDeliveries({ ...input, settle: settleDeadletteredBotRun })
  // While boot replays are held (ADR-0260 §4) the reclaim waits for the gate
  // and the start goes on, so the runner still serves new deliveries.
  if (!bootReplayAllowed()) {
    void whenBootReplayAllowed("bot-stale-delivery", countLeftOverBotDeliveries)
      .then(recover)
      .catch(() => 0)
    return 0
  }
  return recover()
}

export interface BotDeliveryRunnerHandle {
  stop(): void
}

/**
 * Start the loop. Returns a handle whose `stop` is idempotent.
 *
 * Bounded overlapping passes let monitoring continue during long executions.
 * Delivery leases still prevent an overlapping pass from executing the same work.
 */
export function startBotDeliveryRunner(options: BotDeliveryRunnerOptions): BotDeliveryRunnerHandle {
  const intervalMs = options.intervalMs ?? BOT_RUNNER_INTERVAL_MS
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let lastPrune = (options.now ?? Date.now)()
  // Flushed on the first tick, so a host that stopped between a run's commit
  // and its event's dispatch sends the event as soon as it is back.
  let lastFlush = Number.NEGATIVE_INFINITY
  const controller = new AbortController()
  const passes = new Set<Promise<unknown>>()

  const tick = async () => {
    if (stopped) return
    try {
      // A long external execution must not suspend polling for every Bot.
      // Claims fence overlapping passes; bound outstanding passes as well.
      if (passes.size < (options.batch ?? BOT_RUNNER_BATCH)) {
        const pass = drainBotDeliveries({ ...options, signal: controller.signal })
        passes.add(pass)
        void pass
          .catch((err: unknown) => {
            loggers.app.warn("bot delivery pass failed", {
              owner: options.owner,
              error: formatErrorValue(err),
            })
          })
          .finally(() => passes.delete(pass))
      }
      // Requests between Bots and Squads move on here, so one that was taken,
      // approved or answered while no process looked is never left behind. It
      // starts work, so it waits while boot replays are held (ADR-0260 §4).
      if (bootReplayAllowed()) {
        void reconcilePeerRequests(options.now).catch((err: unknown) => {
          loggers.app.warn("peer request pass failed", {
            owner: options.owner,
            error: formatErrorValue(err),
          })
        })
      }
      const now = (options.now ?? Date.now)()
      if (now - lastFlush >= BOT_RUN_PUBLICATION_FLUSH_INTERVAL_MS) {
        lastFlush = now
        await flushStagedBotRunPublications()
      }
      if (now - lastPrune >= BOT_RUNNER_PRUNE_INTERVAL_MS) {
        lastPrune = now
        await pruneSettledBotDeliveries(now)
        await prunePeerMessages(now)
        await sweepPeerRoutes(now)
      }
    } catch (err) {
      // A pass that threw must not kill the loop: log and continue so the
      // runner recovers on the next tick instead of silently stopping.
      loggers.app.warn("bot delivery runner tick failed", {
        owner: options.owner,
        error: formatErrorValue(err),
      })
    }
    if (!stopped) timer = setTimeout(() => void tick(), intervalMs)
  }

  timer = setTimeout(() => void tick(), intervalMs)
  // Staged events of runs settled before this start are a boot replay: the
  // flush leaves them while the gate is closed, and flushes as soon as it opens.
  if (!bootReplayAllowed()) {
    void whenBootReplayAllowed("bot-first-flush", countLeftOverStagedBotRunPublications)
      .then(() => (stopped ? 0 : flushStagedBotRunPublications()))
      .catch(() => undefined)
  }

  return {
    stop() {
      stopped = true
      controller.abort()
      if (timer) clearTimeout(timer)
      timer = undefined
    },
  }
}
