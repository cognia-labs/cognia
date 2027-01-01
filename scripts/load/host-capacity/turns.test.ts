import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import { hostCountsOf } from "./metrics.ts"
import {
  Tally,
  TurnTracker,
  classifySubmit,
  interTextGaps,
  refusalOf,
  turnEndOf,
  type TrackedTurn,
} from "./turns.ts"

const headers = (entries: Record<string, string> = {}) => new Headers(entries)

test("a send is admitted only by an applied enqueue, and its conversation's create", () => {
  const ok = {
    results: [
      { actionId: "c", outcome: "applied" },
      { actionId: "e", outcome: "applied" },
    ],
  }
  assert.deepEqual(classifySubmit(200, headers(), ok, { enqueue: "e", create: "c" }), {
    kind: "admitted",
  })
  const rejected = {
    results: [
      { actionId: "c", outcome: "applied" },
      { actionId: "e", outcome: "rejected", rejection: { code: "model_access_unavailable" } },
    ],
  }
  assert.deepEqual(classifySubmit(200, headers(), rejected, { enqueue: "e", create: "c" }), {
    kind: "failed",
    outcome: "non-success-status",
    status: 200,
    detail: "message.enqueue was rejected (model_access_unavailable)",
  })
  const createFailed = { results: [{ actionId: "c", outcome: "conflicted" }] }
  assert.match(
    (
      classifySubmit(200, headers(), createFailed, { enqueue: "e", create: "c" }) as {
        detail: string
      }
    ).detail,
    /session.create was conflicted/
  )
  const duplicate = { results: [{ actionId: "e", outcome: "duplicate" }] }
  assert.equal(classifySubmit(200, headers(), duplicate, { enqueue: "e" }).kind, "failed")
  assert.deepEqual(classifySubmit(200, headers(), { nope: 1 }, { enqueue: "e" }), {
    kind: "failed",
    outcome: "invalid-body",
    status: 200,
    detail: "no results in the answer",
  })
})

test("429s and the brain bridge's 503s are refusals; other errors are not", () => {
  // The two shapes of crates/cognia-companion/src/rpc_error.rs.
  const rateLimited = {
    code: "rate_limited",
    message: "device exceeded the per-minute quota; retry_after_seconds=12",
    retryable: true,
  }
  assert.deepEqual(classifySubmit(429, headers(), rateLimited, { enqueue: "e" }), {
    kind: "refused",
    reason: "rate-limited",
    status: 429,
    retryAfter: false,
  })
  assert.equal(
    (
      classifySubmit(429, headers({ "Retry-After": "12" }), rateLimited, { enqueue: "e" }) as {
        retryAfter: boolean
      }
    ).retryAfter,
    true
  )
  const overloaded = {
    code: "host_overloaded",
    message: "brain bridge overloaded: in-flight request limit reached",
    details: { retryAfterSeconds: 1 },
  }
  assert.deepEqual(classifySubmit(503, headers(), overloaded, { enqueue: "e" }), {
    kind: "refused",
    reason: "capacity",
    status: 503,
    retryAfter: true,
  })
  const disconnected = { code: "service_unavailable", message: "brain bridge disconnected" }
  assert.deepEqual(classifySubmit(503, headers(), disconnected, { enqueue: "e" }), {
    kind: "failed",
    outcome: "non-success-status",
    status: 503,
    detail: "brain bridge disconnected",
  })
  assert.equal(refusalOf(503, "brain bridge overloaded"), null)
  assert.equal(refusalOf(429, "<html>too many requests</html>"), "rate-limited")
})

test("every refusal counts where the Host counts it", () => {
  const table = JSON.parse(
    readFileSync(new URL("../../../protocol/load/rpc-refusals.json", import.meta.url), "utf8")
  ) as {
    refusals: Array<{ status: number; code: string; message: string; reason: string | null }>
  }
  assert.ok(table.refusals.length > 0)
  for (const { reason, status, ...problem } of table.refusals) {
    const host = hostCountsOf(
      reason === null
        ? []
        : [
            {
              name: "cognia_rpc_rejections_total",
              labels: { plane: "public", reason },
              value: 1,
            },
          ]
    )
    const tally = new Tally()
    const refusal = refusalOf(status, problem)
    if (refusal) tally.refused(refusal)
    assert.deepEqual(tally.snapshot(), host, `${status} ${problem.code}`)
  }
})

const channel = "cognia://target/t/sessions/s"
let seq = 0
const applied = (mutation: Record<string, unknown>, ch = channel) => ({
  channel: ch,
  hostId: "h",
  hostGeneration: 1,
  hostSeq: ++seq,
  outcome: "applied",
  mutation,
})

function tracker() {
  let now = 0
  const ends: Array<{ turn: TrackedTurn; late: boolean }> = []
  const tally = new Tally()
  const instance = new TurnTracker({
    now: () => now,
    onEnd: (turn, late) => {
      ends.push({ turn, late })
      if (turn.end) tally.ended(turn.end)
    },
  })
  return { instance, ends, tally, at: (ms: number) => (now = ms) }
}

test("a conversation's turns end its sends in order, the dequeued one first", async () => {
  const { instance, ends, tally, at } = tracker()
  const first = instance.track({ actionId: "a1", messageId: "m1", sessionId: "s", channel })
  const second = instance.track({ actionId: "a2", messageId: "m2", sessionId: "s", channel })
  at(10)
  instance.applyHostState(applied({ kind: "message.dequeued", actionId: "a1", revision: 2 }))
  at(20)
  instance.applyHostState(
    applied({ kind: "turn.started", turnId: "t1", startedAt: 1, revision: 3 })
  )
  at(30)
  instance.applyAgentMessage({
    envelope: { sessionId: "s", event: { kind: "text-delta", delta: "Hel" } },
  })
  // A subagent's text is not the reply's.
  instance.applyAgentMessage({
    envelope: { sessionId: "s", parentRunId: "r0", event: { kind: "text-delta", delta: "x" } },
  })
  at(45)
  instance.applyAgentMessage({
    envelope: { sessionId: "s", event: { kind: "text-delta", delta: "lo" } },
  })
  at(50)
  instance.applyHostState(applied({ kind: "turn.settled", turn: "completed", revision: 4 }))
  await first.ended
  assert.equal(first.turn.startedAtMs, 20)
  assert.deepEqual(first.turn.textAtMs, [30, 45])
  assert.equal(first.turn.end, "completed")
  assert.equal(first.turn.endedAtMs, 50)
  assert.deepEqual(interTextGaps(first.turn.textAtMs), [15])

  // No dequeue seen: the oldest open send is the one that started.
  at(60)
  instance.applyHostState(
    applied({ kind: "turn.started", turnId: "t2", startedAt: 2, revision: 5 })
  )
  at(70)
  instance.applyHostState(
    applied({ kind: "turn.settled", turn: "fatal-error", errorCode: "boom", revision: 6 })
  )
  await second.ended
  assert.equal(second.turn.end, "failed")
  assert.equal(second.turn.errorCode, "boom")
  assert.deepEqual(
    ends.map((end) => [end.turn.actionId, end.late]),
    [
      ["a1", false],
      ["a2", false],
    ]
  )
  // A third end with nothing open is a duplicate, and counts nowhere.
  instance.applyHostState(applied({ kind: "turn.settled", turn: "completed", revision: 7 }))
  assert.equal(instance.stats.duplicateSettles, 1)
  assert.deepEqual(tally.snapshot(), {
    completed: 1,
    failed: 1,
    cancelled: 0,
    rateLimited: 0,
    quotaExceeded: 0,
    capacity: 0,
  })
})

test("a send that never became a turn ends failed once, however the Host says so", () => {
  const { instance, tally } = tracker()
  const dropped = instance.track({ actionId: "d", messageId: "m", sessionId: "s1", channel: "c1" })
  instance.applyHostState(
    applied(
      { kind: "message.dropped", actionId: "d", errorCode: "quota", at: 1, revision: 2 },
      "c1"
    )
  )
  assert.equal(dropped.turn.end, "failed")
  assert.equal(dropped.turn.errorCode, "quota")
  // The operation's failure is the same fact, not a second end.
  instance.applyHostState(
    applied({ kind: "operation.changed", actionId: "d", status: "failed", revision: 3 }, "c1")
  )
  assert.equal(instance.stats.duplicateSettles, 0)
  instance.applyHostState(
    applied(
      { kind: "message.dropped", actionId: "d", errorCode: "quota", at: 2, revision: 4 },
      "c1"
    )
  )
  assert.equal(instance.stats.duplicateSettles, 1)

  const failedOp = instance.track({ actionId: "o", messageId: "m", sessionId: "s2", channel: "c2" })
  instance.applyHostState(
    applied(
      {
        kind: "operation.changed",
        actionId: "o",
        status: "failed",
        errorCode: "model_access_unavailable",
        revision: 2,
      },
      "c2"
    )
  )
  assert.equal(failedOp.turn.end, "failed")
  // A started turn's failed operation waits for the turn's own end.
  const running = instance.track({ actionId: "r", messageId: "m", sessionId: "s3", channel: "c3" })
  instance.applyHostState(
    applied({ kind: "turn.started", turnId: "t", startedAt: 1, revision: 2 }, "c3")
  )
  instance.applyHostState(
    applied({ kind: "operation.changed", actionId: "r", status: "failed", revision: 3 }, "c3")
  )
  assert.equal(running.turn.end, undefined)
  instance.applyHostState(applied({ kind: "turn.settled", turn: "aborted", revision: 4 }, "c3"))
  assert.equal(running.turn.end, "cancelled")
  assert.deepEqual(tally.snapshot(), {
    completed: 0,
    failed: 2,
    cancelled: 1,
    rateLimited: 0,
    quotaExceeded: 0,
    capacity: 0,
  })
})

test("repeated frames, rejected actions and other conversations are ignored", () => {
  const { instance } = tracker()
  const sent = instance.track({ actionId: "a", messageId: "m", sessionId: "s", channel })
  const frame = applied({ kind: "turn.started", turnId: "t", startedAt: 1, revision: 2 })
  instance.applyHostState(frame)
  const settled = applied({ kind: "turn.settled", turn: "completed", revision: 3 })
  instance.applyHostState({ ...settled, outcome: "rejected" })
  instance.applyHostState(
    applied({ kind: "turn.settled", turn: "completed", revision: 3 }, "other")
  )
  assert.equal(sent.turn.end, undefined)
  instance.applyHostState(settled)
  // The owner's second socket delivers the same frame again.
  instance.applyHostState(settled)
  assert.equal(sent.turn.end, "completed")
  assert.equal(instance.stats.duplicateSettles, 0)
})

test("an end after the runner gave up is late, and an unadmitted send is forgotten", () => {
  const { instance, ends } = tracker()
  const slow = instance.track({ actionId: "a", messageId: "m", sessionId: "s", channel })
  instance.timeOut("a")
  assert.equal(instance.open().length, 1)
  instance.applyHostState(applied({ kind: "turn.settled", turn: "completed", revision: 2 }))
  assert.equal(slow.turn.end, "completed")
  assert.equal(instance.stats.lateSettles, 1)
  assert.equal(ends[0].late, true)

  instance.track({ actionId: "refused", messageId: "m", sessionId: "s9", channel: "c9" })
  instance.untrack("refused")
  assert.equal(instance.open().length, 0)
  instance.applyHostState(applied({ kind: "turn.settled", turn: "completed", revision: 2 }, "c9"))
  assert.equal(ends.length, 1)
})

test("transcript frames time text when agent frames do not, never both for one turn", () => {
  const { instance, at } = tracker()
  const sent = instance.track({ actionId: "a", messageId: "m", sessionId: "s", channel })
  at(5)
  instance.applyTranscriptLive({ sessionId: "s", parts: [], state: "streaming" })
  at(8)
  instance.applyTranscriptLive({ sessionId: "s", parts: [{}, { type: "text", text: "hi" }] })
  at(9)
  instance.applyAgentMessage({
    envelope: { sessionId: "s", event: { kind: "text-delta", delta: "hi" } },
  })
  at(12)
  instance.applyTranscriptLive({ sessionId: "s", parts: [{ type: "text", text: "hi there" }] })
  assert.deepEqual(sent.turn.textAtMs, [8, 12])
  assert.equal(sent.turn.textSource, "transcript")
})

test("after a resync a conversation's snapshot ends what it can tell ended", () => {
  const { instance } = tracker()
  const failed = instance.track({ actionId: "f", messageId: "m", sessionId: "s1", channel: "c1" })
  instance.applySnapshot("c1", {
    turn: "idle",
    operations: [{ actionId: "f", status: "failed", errorCode: "x" }],
  })
  assert.equal(failed.turn.end, "failed")
  assert.equal(failed.turn.endedBy, "snapshot")

  const done = instance.track({ actionId: "d", messageId: "m", sessionId: "s2", channel: "c2" })
  instance.applySnapshot("c2", {
    turn: "running",
    operations: [{ actionId: "d", status: "acknowledged" }],
  })
  assert.equal(done.turn.end, undefined)
  instance.applySnapshot("c2", {
    turn: "completed",
    operations: [{ actionId: "d", status: "acknowledged" }],
  })
  assert.equal(done.turn.end, "completed")

  // Two open sends: the conversation's last turn says nothing about the first.
  const one = instance.track({ actionId: "1", messageId: "m", sessionId: "s3", channel: "c3" })
  instance.track({ actionId: "2", messageId: "m", sessionId: "s3", channel: "c3" })
  instance.applySnapshot("c3", {
    turn: "completed",
    operations: [
      { actionId: "1", status: "acknowledged" },
      { actionId: "2", status: "dispatching" },
    ],
  })
  assert.equal(one.turn.end, undefined)
})

test("turn ends map to the Host's outcomes", () => {
  assert.equal(turnEndOf("completed"), "completed")
  assert.equal(turnEndOf("aborted"), "cancelled")
  assert.equal(turnEndOf("retryable-error"), "failed")
  assert.equal(turnEndOf("fatal-error"), "failed")
  assert.equal(turnEndOf("running"), null)
  const tally = new Tally()
  tally.refused("rate-limited")
  tally.refused("quota-exceeded")
  tally.refused("capacity")
  tally.refused("capacity")
  assert.deepEqual(tally.snapshot(), {
    completed: 0,
    failed: 0,
    cancelled: 0,
    rateLimited: 1,
    quotaExceeded: 1,
    capacity: 2,
  })
})

test("in one conversation, a send whose answer was lost takes no turn until the Host names it", () => {
  const { instance } = tracker()
  const ch = "c-shared"
  const first = instance.track({ actionId: "l1", messageId: "m", sessionId: "s", channel: ch })
  const second = instance.track({ actionId: "l2", messageId: "m", sessionId: "s", channel: ch })
  instance.answerLost("l1")
  // The Host never had l1: the conversation's next turn is l2's.
  instance.applyHostState(
    applied({ kind: "turn.started", turnId: "t", startedAt: 1, revision: 2 }, ch)
  )
  instance.applyHostState(applied({ kind: "turn.settled", turn: "completed", revision: 3 }, ch))
  assert.equal(second.turn.end, "completed")
  assert.equal(first.turn.end, undefined)
  assert.deepEqual(
    instance.open().map((turn) => turn.actionId),
    []
  )
  assert.deepEqual(
    instance.pending().map((turn) => turn.actionId),
    ["l1"]
  )
  // A late queue change names it after all: it rejoins the conversation and ends.
  instance.applyHostState(applied({ kind: "message.dequeued", actionId: "l1", revision: 4 }, ch))
  instance.applyHostState(
    applied({ kind: "turn.settled", turn: "fatal-error", errorCode: "x", revision: 5 }, ch)
  )
  assert.equal(first.turn.end, "failed")
  assert.equal(instance.stats.answerLostEnded, 1)
})
