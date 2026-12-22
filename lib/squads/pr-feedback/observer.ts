/**
 * PR observation controller — the loop half of PR feedback, for a Squad's
 * stacked pull requests and for project threads. Modeled on {@link import("../durable/rate-limit-resume").RateLimitResumeController}:
 * the clock and timers are injected so it is deterministic under fake timers, and
 * `dispose()` cancels every pending poll so a scheduled fetch never fires after
 * the owner is gone.
 *
 * Per tracked binding it polls on an interval, semantic-diffs against the prior
 * snapshot, and on a change: reacts (guarded `review_pickup` nudges via
 * {@link PrReactionEngine}), persists the facts + derived status + dedup ledger,
 * and stops polling once the PR is merged/closed. A not-fetched poll (no PR yet)
 * simply reschedules, so a PR opened later is picked up on a later tick.
 */

import type { PrWatchIdentity, PrWatchTarget, TeammatePrBinding } from "./binding"
import { derivePrStatus } from "./derive-status"
import { PrReactionEngine, type PrNudge, type PrReactionSignature } from "./reactions"
import type { PrDerivedStatus, PrObservation } from "@/lib/github/pr-observe/types"

/** A persisted observation record (facts + cached derivation + dedup ledger). */
export interface PrObservationRecord<B extends PrWatchTarget = TeammatePrBinding> {
  binding: B
  observation: PrObservation
  derivedStatus: PrDerivedStatus
  signature: PrReactionSignature
}

/** Cancelable timer handle (opaque; the real deps store the native id on it). */
export interface TimerHandle {
  cancelled: boolean
}

export interface PrFeedbackDeps<B extends PrWatchTarget = TeammatePrBinding> {
  /** Tracking key + nudge recipient for a binding (`teammateIdentity` for teams). */
  identify: (binding: B) => PrWatchIdentity
  now: () => number
  setTimer: (fn: () => void, ms: number) => TimerHandle
  clearTimer: (h: TimerHandle) => void
  pollIntervalMs: number
  /** Fetch one observation for a binding, given the previous snapshot. */
  fetch: (binding: B, prev: PrObservation | undefined) => Promise<PrObservation>
  /** Persist a changed observation record. */
  persist: (record: PrObservationRecord<B>) => void | Promise<void>
  /**
   * Deliver a passed nudge (notifier + team mailbox, or the thread) and say
   * whether it was accepted. A refused nudge is not recorded and is offered
   * again on the next poll, even when the PR itself did not change.
   */
  deliver: (binding: B, nudge: PrNudge) => boolean | Promise<boolean>
  /** Hydrate the persisted dedup ledger for a binding (restart-safe). */
  loadSignature?: (
    binding: B
  ) => PrReactionSignature | undefined | Promise<PrReactionSignature | undefined>
  /** Surface a fetch/persist error without killing the loop. */
  onError?: (binding: B, err: unknown) => void
  /** Last tool-activity timestamp for the busy-signal guard. */
  lastToolActivityAt?: (binding: B) => number | undefined
  maxPerHour?: number
  busyWindowMs?: number
  /** See {@link PrReactionEngine}; 0 when the recipient limits itself. */
  reviewMaxNudge?: number
}

interface TrackState<B extends PrWatchTarget> {
  binding: B
  engine: PrReactionEngine
  prev?: PrObservation
  handle: TimerHandle | null
  terminal: boolean
  hydrated: boolean
  /** A nudge was refused, or postponed by the guard: offer it again. */
  undelivered: boolean
}

export class PrFeedbackController<B extends PrWatchTarget = TeammatePrBinding> {
  private readonly states = new Map<string, TrackState<B>>()
  private readonly handles = new Set<TimerHandle>()
  private disposed = false

  constructor(private readonly deps: PrFeedbackDeps<B>) {}

  /** Begin observing a PR. Idempotent per binding identity. */
  track(binding: B): void {
    if (this.disposed) return
    const { key } = this.deps.identify(binding)
    if (this.states.has(key)) return
    const engine = new PrReactionEngine({
      now: this.deps.now,
      maxPerHour: this.deps.maxPerHour,
      busyWindowMs: this.deps.busyWindowMs,
      reviewMaxNudge: this.deps.reviewMaxNudge,
    })
    const state: TrackState<B> = {
      binding,
      engine,
      handle: null,
      terminal: false,
      hydrated: false,
      undelivered: false,
    }
    this.states.set(key, state)
    this.schedule(state, 0) // immediate first poll
  }

  /** Stop observing one binding; its pending poll is cancelled. Idempotent. */
  untrack(binding: B): void {
    const { key } = this.deps.identify(binding)
    const state = this.states.get(key)
    if (!state) return
    state.terminal = true
    if (state.handle) {
      this.deps.clearTimer(state.handle)
      this.handles.delete(state.handle)
      state.handle = null
    }
    this.states.delete(key)
  }

  /** Tracked binding count (diagnostics / tests). */
  tracked(): number {
    return this.states.size
  }

  /** Cancel every pending poll. Idempotent. */
  dispose(): void {
    this.disposed = true
    for (const h of this.handles) this.deps.clearTimer(h)
    this.handles.clear()
  }

  private schedule(state: TrackState<B>, ms: number): void {
    if (this.disposed || state.terminal) return
    const h = this.deps.setTimer(async () => {
      this.handles.delete(h)
      state.handle = null
      await this.pollOnce(state)
    }, ms)
    state.handle = h
    this.handles.add(h)
  }

  private async pollOnce(state: TrackState<B>): Promise<void> {
    if (this.disposed || state.terminal) return
    try {
      if (!state.hydrated) {
        if (this.deps.loadSignature)
          state.engine.hydrate((await this.deps.loadSignature(state.binding)) ?? undefined)
        state.hydrated = true
      }
      const obs = await this.deps.fetch(state.binding, state.prev)
      if (obs.fetched) await this.process(state, obs)
    } catch (err) {
      this.deps.onError?.(state.binding, err)
    } finally {
      if (!this.disposed && !state.terminal) this.schedule(state, this.deps.pollIntervalMs)
    }
  }

  private async process(state: TrackState<B>, obs: PrObservation): Promise<void> {
    const changed =
      !state.prev ||
      obs.changed.metadata ||
      obs.changed.ci ||
      obs.changed.review ||
      state.undelivered
    // Remember the discovered PR url so persistence keys stay stable.
    if (obs.pr.url && !state.binding.prUrl) {
      state.binding = { ...state.binding, prUrl: obs.pr.url }
    }
    state.prev = obs
    if (!changed) return
    // Until this pass has offered every nudge, assume one is still owed: a
    // delivery that throws is retried on the next poll, not forgotten.
    state.undelivered = true

    const ctx = {
      memberId: this.deps.identify(state.binding).recipient,
      lastToolActivityAt: this.deps.lastToolActivityAt?.(state.binding),
      deliver: (n: PrNudge) => this.deps.deliver(state.binding, n),
    }

    const reaction = await state.engine.react(obs, ctx)
    state.undelivered = reaction.postponed || reaction.refused.length > 0

    await this.deps.persist({
      binding: state.binding,
      observation: obs,
      derivedStatus: derivePrStatus(obs),
      signature: state.engine.exportSignature(),
    })

    // A merged/closed PR is terminal — stop polling (final state persisted above).
    if (obs.pr.merged || obs.pr.closed) state.terminal = true
  }
}

/** Real timer/clock deps (production wiring). */
export function createRealPrFeedbackTimers(): Pick<
  PrFeedbackDeps,
  "now" | "setTimer" | "clearTimer"
> {
  return {
    now: () => Date.now(),
    setTimer: (fn, ms) => {
      const handle: TimerHandle = { cancelled: false }
      const id = setTimeout(() => {
        if (!handle.cancelled) fn()
      }, ms)
      ;(handle as TimerHandle & { id: ReturnType<typeof setTimeout> }).id = id
      return handle
    },
    clearTimer: (handle) => {
      handle.cancelled = true
      const id = (handle as TimerHandle & { id?: ReturnType<typeof setTimeout> }).id
      if (id) clearTimeout(id)
    },
  }
}
