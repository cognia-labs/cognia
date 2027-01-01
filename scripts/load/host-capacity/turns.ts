/**
 * What the Host said about each turn the runner sent (ADR-0259 §11, §12).
 *
 * Admission is the `host_state_submit` answer to the send: an applied
 * `message.enqueue` receipt admits it; a 429 or an overloaded 503 refuses it;
 * anything else fails it. After admission the turn's fate comes from the
 * event socket's `host-state://action` frames, and its text from
 * `agent://message` text deltas or `transcript://live` parts, all timed on
 * the runner's clock when they arrive.
 *
 * `turn.started` and `turn.settled` name a conversation, not a send, so a
 * conversation's sends are matched to its turns the way the Host's own
 * observer does it (`lib/sync/host-turn-observer.ts`): the send the Host
 * dequeued, else the oldest one still open; conversations run their turns in
 * the order of their sends. A send that never became a turn ends with
 * `message.dropped`, or a failed operation that never started. The Host counts
 * each of those as a failed turn too.
 */
import { ZERO_COUNTS, type HostCounts } from "./metrics.ts"

export type TurnEnd = "completed" | "failed" | "cancelled"

/** The first `turn.settled` value a turn ends with, as the Host's counter sees it. */
export function turnEndOf(turn: string): TurnEnd | null {
  switch (turn) {
    case "completed":
      return "completed"
    case "aborted":
      return "cancelled"
    case "retryable-error":
    case "fatal-error":
      return "failed"
    default:
      return null
  }
}

export interface RetryHint {
  /** A Retry-After header or a retryAfterSeconds field said when to retry. */
  retryAfter: boolean
}

/** Why the Host refused an RPC, as far as the run compares it with the Host's own count. */
export type RefusalReason = "rate-limited" | "quota-exceeded" | "capacity"

export type SubmitVerdict =
  | { kind: "admitted" }
  | ({ kind: "refused"; reason: RefusalReason; status: number } & RetryHint)
  | {
      kind: "failed"
      outcome: "non-success-status" | "invalid-body"
      status: number
      detail: string
    }

interface HeadersLike {
  get(name: string): string | null
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** The error text a refusal carries: the RPC envelope's `message`, or a problem's `detail`. */
export function refusalDetail(body: unknown): string {
  const value = record(body)
  if (!value) return typeof body === "string" ? body : ""
  for (const key of ["message", "detail"]) {
    if (typeof value[key] === "string") return value[key] as string
  }
  return ""
}

export function hasRetryHint(headers: HeadersLike, body: unknown): boolean {
  const header = headers.get("retry-after")
  if (header !== null && header.trim() !== "") return true
  const value = record(body)
  const details = record(value?.details)
  return (
    typeof value?.retryAfterSeconds === "number" || typeof details?.retryAfterSeconds === "number"
  )
}

/**
 * A refusal of any RPC, as the Host's `cognia_rpc_rejections_total` would
 * count it, by the same rule: the status and the problem's stable code
 * (`RpcRejection::classify` in `crates/cognia-companion/src/metrics.rs`). Null
 * when the answer is not one the run compares. Both sides are tested against
 * `protocol/load/rpc-refusals.json`.
 */
export function refusalOf(status: number, body: unknown): RefusalReason | null {
  const code = record(body)?.code
  if (status === 429) {
    return typeof code === "string" &&
      (code === "quota_exceeded" || code.endsWith("_quota_exceeded"))
      ? "quota-exceeded"
      : "rate-limited"
  }
  return status === 503 && code === "host_overloaded" ? "capacity" : null
}

/**
 * Classify the answer to a send: `{results}` (the device plane's `result`,
 * already unwrapped) holding the enqueue's receipt, and the conversation's
 * `session.create` receipt when the same submit created it.
 */
export function classifySubmit(
  status: number,
  headers: HeadersLike,
  body: unknown,
  actions: { enqueue: string; create?: string }
): SubmitVerdict {
  const refusal = refusalOf(status, body)
  if (refusal) {
    return { kind: "refused", reason: refusal, status, retryAfter: hasRetryHint(headers, body) }
  }
  if (status !== 200) {
    return {
      kind: "failed",
      outcome: "non-success-status",
      status,
      detail: refusalDetail(body).slice(0, 300),
    }
  }
  const results = record(body)?.results
  if (!Array.isArray(results)) {
    return { kind: "failed", outcome: "invalid-body", status, detail: "no results in the answer" }
  }
  const receipt = (actionId: string) =>
    results.map(record).find((item) => item?.actionId === actionId) ?? null
  const describe = (item: Record<string, unknown>) =>
    `${item.outcome}${record(item.rejection)?.code ? ` (${record(item.rejection)?.code})` : ""}`
  if (actions.create !== undefined) {
    const created = receipt(actions.create)
    if (!created) {
      return {
        kind: "failed",
        outcome: "invalid-body",
        status,
        detail: "no session.create receipt",
      }
    }
    if (created.outcome !== "applied") {
      return {
        kind: "failed",
        outcome: "non-success-status",
        status,
        detail: `session.create was ${describe(created)}`,
      }
    }
  }
  const enqueued = receipt(actions.enqueue)
  if (!enqueued) {
    return { kind: "failed", outcome: "invalid-body", status, detail: "no message.enqueue receipt" }
  }
  // A fresh action id can only be applied; "duplicate" would mean the Host
  // matched it to an action this run never sent.
  if (enqueued.outcome !== "applied") {
    return {
      kind: "failed",
      outcome: "non-success-status",
      status,
      detail: `message.enqueue was ${describe(enqueued)}`,
    }
  }
  return { kind: "admitted" }
}

export interface TrackedTurn {
  actionId: string
  messageId: string
  sessionId: string
  channel: string
  /** Runner-clock times, ms. */
  startedAtMs?: number
  /** Each frame that carried text for this turn, from the first source that did. */
  textAtMs: number[]
  textSource?: "agent" | "transcript"
  endedAtMs?: number
  end?: TurnEnd
  errorCode?: string
  endedBy?: "turn" | "drop" | "operation" | "snapshot"
  /** The runner stopped waiting for it (the scenario's request timeout). */
  timedOut: boolean
  /** Tracking order, which is send order within a conversation. */
  seq: number
  /** The submit's answer never arrived (the connection broke), so whether the Host took it is unknown. */
  answerLost: boolean
  /** A Host event named this send's action: the Host has it. */
  confirmed: boolean
}

export interface TrackerStats {
  duplicateSettles: number
  lateSettles: number
  /** Sends whose answer was lost that the Host went on to end. */
  answerLostEnded: number
}

interface ChannelTurns {
  /** Sends not yet ended, in send order. */
  open: TrackedTurn[]
  running: TrackedTurn | null
}

const REFUSAL_FIELD = {
  "rate-limited": "rateLimited",
  "quota-exceeded": "quotaExceeded",
  capacity: "capacity",
} as const satisfies Record<RefusalReason, keyof HostCounts>

/** Runner-side cumulative counts, compared with the Host's at each window's ends. */
export class Tally {
  private readonly counts: HostCounts = { ...ZERO_COUNTS }

  ended(end: TurnEnd): void {
    this.counts[end] += 1
  }

  refused(reason: RefusalReason): void {
    this.counts[REFUSAL_FIELD[reason]] += 1
  }

  /** One entry per lost answer: whether the Host is known to have taken the send. */
  private readonly lost: Array<() => boolean> = []

  /**
   * A submit whose answer never arrived: the Host may have refused it without
   * the runner seeing. `taken` is asked when a window is compared, because the
   * Host can name the send long after the connection broke.
   */
  answerLost(taken: () => boolean): void {
    this.lost.push(taken)
  }

  snapshot(): HostCounts {
    return { ...this.counts }
  }

  /** Sends so far whose answer was lost. */
  unanswered(): number {
    return this.lost.length
  }

  /**
   * Of the sends whose answers were lost between two `unanswered()` readings,
   * those that may be refusals only the Host saw: a send it took was not refused.
   */
  possibleRefusals(from: number, to: number): number {
    return this.lost.slice(from, to).filter((taken) => !taken()).length
  }
}

export interface TurnTrackerOptions {
  now: () => number
  /** A turn's first end; `late` when the runner had already timed it out. */
  onEnd?: (turn: TrackedTurn, late: boolean) => void
}

/** Matches `host-state://action`, `agent://message` and `transcript://live` frames to sends. */
export class TurnTracker {
  readonly stats: TrackerStats = { duplicateSettles: 0, lateSettles: 0, answerLostEnded: 0 }
  private tracked = 0
  private readonly byAction = new Map<string, TrackedTurn>()
  private readonly channels = new Map<string, ChannelTurns>()
  private readonly sessions = new Map<string, string>()
  private readonly seen = new Set<string>()
  private readonly waiters = new Map<string, () => void>()

  private readonly options: TurnTrackerOptions

  constructor(options: TurnTrackerOptions) {
    this.options = options
  }

  /**
   * Track an admitted send. Call it before the submit goes out: the Host may
   * publish the turn's start before its answer to the submit arrives.
   */
  track(turn: { actionId: string; messageId: string; sessionId: string; channel: string }): {
    turn: TrackedTurn
    ended: Promise<void>
  } {
    const tracked: TrackedTurn = {
      ...turn,
      textAtMs: [],
      timedOut: false,
      seq: this.tracked++,
      answerLost: false,
      confirmed: false,
    }
    this.byAction.set(turn.actionId, tracked)
    this.sessions.set(turn.sessionId, turn.channel)
    const channel = this.channels.get(turn.channel) ?? { open: [], running: null }
    channel.open.push(tracked)
    this.channels.set(turn.channel, channel)
    const ended = new Promise<void>((resolve) => this.waiters.set(turn.actionId, resolve))
    return { turn: tracked, ended }
  }

  /** The send was never admitted: forget it without counting an end. */
  untrack(actionId: string): void {
    const turn = this.byAction.get(actionId)
    if (!turn) return
    this.byAction.delete(actionId)
    const channel = this.channels.get(turn.channel)
    if (channel) {
      channel.open = channel.open.filter((item) => item !== turn)
      if (channel.running === turn) channel.running = null
    }
    this.waiters.get(actionId)?.()
    this.waiters.delete(actionId)
  }

  /** The runner gave up waiting; a later end still counts, as a late one. */
  timeOut(actionId: string): void {
    const turn = this.byAction.get(actionId)
    if (turn && !turn.end) turn.timedOut = true
  }

  /**
   * The submit's answer was lost. The send stays tracked, because the Host
   * may have taken it and will count its turn; until an event names its
   * action it is kept out of its conversation's order, so a send the Host
   * never saw cannot take another's turn.
   */
  answerLost(actionId: string): void {
    const turn = this.byAction.get(actionId)
    if (!turn || turn.end) return
    turn.answerLost = true
    if (turn.confirmed) return
    const channel = this.channels.get(turn.channel)
    if (!channel) return
    channel.open = channel.open.filter((item) => item !== turn)
    if (channel.running === turn) channel.running = null
  }

  private confirm(turn: TrackedTurn): void {
    if (turn.confirmed) return
    turn.confirmed = true
    const channel = this.channels.get(turn.channel)
    if (!turn.answerLost || turn.end || !channel || channel.open.includes(turn)) return
    const at = channel.open.findIndex((item) => item.seq > turn.seq)
    channel.open.splice(at === -1 ? channel.open.length : at, 0, turn)
  }

  /** Admitted sends without an end. */
  open(): TrackedTurn[] {
    return [...this.byAction.values()].filter((turn) => !turn.end && !turn.answerLost)
  }

  /** Every send still awaited, a lost answer's included: what the drain waits for. */
  pending(): TrackedTurn[] {
    return [...this.byAction.values()].filter((turn) => !turn.end)
  }

  private end(
    turn: TrackedTurn,
    end: TurnEnd,
    endedBy: NonNullable<TrackedTurn["endedBy"]>,
    errorCode?: string
  ): void {
    turn.end = end
    turn.endedBy = endedBy
    turn.endedAtMs = this.options.now()
    if (errorCode !== undefined) turn.errorCode = errorCode
    const channel = this.channels.get(turn.channel)
    if (channel) {
      channel.open = channel.open.filter((item) => item !== turn)
      if (channel.running === turn) channel.running = null
    }
    if (turn.timedOut) this.stats.lateSettles += 1
    if (turn.answerLost) this.stats.answerLostEnded += 1
    this.options.onEnd?.(turn, turn.timedOut)
    this.waiters.get(turn.actionId)?.()
    this.waiters.delete(turn.actionId)
  }

  /** One `host-state://action` payload (a `HostStateAppliedAction`). */
  applyHostState(payload: unknown): void {
    const event = record(payload)
    if (!event || event.outcome !== "applied") return
    const key = `${event.hostId}/${event.hostGeneration}/${event.hostSeq}`
    if (typeof event.hostSeq === "number") {
      // Every socket of the owner sees the same frame, and a replay repeats it.
      if (this.seen.has(key)) return
      this.seen.add(key)
    }
    const mutation = record(event.mutation)
    const channelName = typeof event.channel === "string" ? event.channel : ""
    const channel = this.channels.get(channelName)
    if (!mutation || !channel) return
    // The action's own commit names it as its origin; queue and operation
    // changes name it in the mutation.
    for (const actionId of [
      record(event.origin)?.actionId,
      mutation.actionId,
      record(mutation.message)?.actionId,
      record(mutation.operation)?.actionId,
    ]) {
      const named = typeof actionId === "string" ? this.byAction.get(actionId) : undefined
      if (named && named.channel === channelName) this.confirm(named)
    }
    const byAction = () =>
      typeof mutation.actionId === "string" ? this.byAction.get(mutation.actionId) : undefined
    switch (mutation.kind) {
      case "message.dequeued": {
        const turn = byAction()
        if (turn && !turn.end) channel.running = turn
        return
      }
      case "turn.started": {
        const turn =
          channel.running ?? channel.open.find((item) => item.startedAtMs === undefined) ?? null
        if (!turn) return
        turn.startedAtMs ??= this.options.now()
        channel.running = turn
        return
      }
      case "turn.settled": {
        const end = turnEndOf(String(mutation.turn))
        if (!end) return
        const turn =
          (channel.running && !channel.running.end ? channel.running : null) ??
          channel.open.find((item) => item.startedAtMs !== undefined) ??
          channel.open[0] ??
          null
        if (!turn) {
          this.stats.duplicateSettles += 1
          return
        }
        this.end(
          turn,
          end,
          "turn",
          typeof mutation.errorCode === "string" ? mutation.errorCode : undefined
        )
        return
      }
      case "message.dropped": {
        const turn = byAction()
        if (!turn) return
        if (turn.end) {
          if (turn.endedBy === "turn" || turn.endedBy === "drop") this.stats.duplicateSettles += 1
          return
        }
        this.end(
          turn,
          "failed",
          "drop",
          typeof mutation.errorCode === "string" ? mutation.errorCode : undefined
        )
        return
      }
      case "operation.changed": {
        const turn = byAction()
        if (!turn || turn.end || mutation.status !== "failed") return
        if (turn.startedAtMs !== undefined) return
        this.end(
          turn,
          "failed",
          "operation",
          typeof mutation.errorCode === "string" ? mutation.errorCode : undefined
        )
        return
      }
      default:
        return
    }
  }

  private text(sessionId: string, source: "agent" | "transcript"): void {
    const channelName = this.sessions.get(sessionId)
    const channel = channelName ? this.channels.get(channelName) : undefined
    const turn = channel?.running ?? channel?.open[0]
    if (!turn || turn.end) return
    turn.textSource ??= source
    if (turn.textSource !== source) return
    turn.textAtMs.push(this.options.now())
  }

  /** One `agent://message` payload: `{envelope}` with a main-loop `text-delta`. */
  applyAgentMessage(payload: unknown): void {
    const envelope = record(record(payload)?.envelope)
    const event = record(envelope?.event)
    if (!envelope || !event || envelope.parentRunId !== undefined) return
    if (event.kind !== "text-delta" || typeof event.delta !== "string" || event.delta === "") return
    if (typeof envelope.sessionId === "string") this.text(envelope.sessionId, "agent")
  }

  /** One `transcript://live` frame: the in-flight reply's parts, a delta from `base`. */
  applyTranscriptLive(payload: unknown): void {
    const frame = record(payload)
    if (!frame || typeof frame.sessionId !== "string" || !Array.isArray(frame.parts)) return
    const carriesText = frame.parts.some((part) => {
      const value = record(part)
      return value?.type === "text" && typeof value.text === "string" && value.text !== ""
    })
    if (carriesText) this.text(frame.sessionId, "transcript")
  }

  /**
   * The event stream could not be replayed: end an open send from its
   * conversation's snapshot, when the snapshot says how it ended. A send is
   * read as ended only when its operation is terminal and, for a delivered
   * one, nothing else of the conversation is still open before it.
   */
  applySnapshot(channelName: string, state: unknown): void {
    const value = record(state)
    const channel = this.channels.get(channelName)
    if (!value || !channel) return
    const operations = Array.isArray(value.operations) ? value.operations.map(record) : []
    for (const turn of this.pending()) {
      if (turn.channel !== channelName) continue
      if (operations.some((item) => item?.actionId === turn.actionId)) this.confirm(turn)
    }
    for (const turn of [...channel.open]) {
      const operation = operations.find((item) => item?.actionId === turn.actionId)
      if (!operation) continue
      const errorCode = typeof operation.errorCode === "string" ? operation.errorCode : undefined
      if (["failed", "expired", "superseded"].includes(String(operation.status))) {
        this.end(turn, "failed", "snapshot", errorCode)
        continue
      }
      const last = channel.open.at(-1) === turn && channel.open.length === 1
      const end = turnEndOf(String(value.turn))
      if (operation.status === "acknowledged" && last && end) {
        this.end(
          turn,
          end,
          "snapshot",
          typeof value.turnErrorCode === "string" ? value.turnErrorCode : undefined
        )
      }
    }
  }
}

/** The gaps between consecutive text frames, ms. */
export function interTextGaps(textAtMs: readonly number[]): number[] {
  const gaps: number[] = []
  for (let index = 1; index < textAtMs.length; index += 1) {
    gaps.push(textAtMs[index] - textAtMs[index - 1])
  }
  return gaps
}
