import assert from "node:assert/strict"
import test from "node:test"

import type { HostCounts } from "./metrics.ts"
import {
  crossCheckInvalidReasons,
  crossCheckWindow,
  fairnessOf,
  jainIndex,
  servedShare,
  worseQuantile,
} from "./verdict.ts"

const counts = (completed: number, extra: Partial<HostCounts> = {}): HostCounts => ({
  completed,
  failed: 0,
  cancelled: 0,
  rateLimited: 0,
  quotaExceeded: 0,
  capacity: 0,
  ...extra,
})

const window = (runner: HostCounts, host: HostCounts | null, toleranceAbsolute = 0) =>
  crossCheckWindow({
    name: "run",
    fromMs: 0,
    toMs: 1000,
    runner,
    host,
    hostError: "connection refused",
    toleranceShare: 0.01,
    toleranceAbsolute,
  })

test("counts agree within 1% of the larger count, or the window's absolute slack", () => {
  assert.equal(window(counts(1000), counts(1010)).agrees, true)
  const off = window(counts(1000), counts(1011))
  assert.equal(off.agrees, false)
  assert.match(off.problems[0], /completed turns: the runner saw 1000, the Host counted 1011/)
  // A small run has no share to spare: one turn apart is a disagreement…
  assert.equal(window(counts(60), counts(59)).agrees, false)
  // …unless it is a stage window, whose boundary a turn may straddle.
  assert.equal(window(counts(60), counts(57), 3).agrees, true)
  assert.equal(window(counts(60), counts(56), 3).agrees, false)
  // Every field is compared.
  const refusals = window(counts(10, { capacity: 4 }), counts(10, { capacity: 0 }))
  assert.deepEqual(refusals.problems, [
    "capacity refusals (503): the runner saw 4, the Host counted 0 (allowed difference 0.04)",
  ])
})

test("a lost answer lets the Host count that many more refusals, never fewer, and no more turns", () => {
  const lost = (runner: HostCounts, host: HostCounts) =>
    crossCheckWindow({
      name: "run",
      fromMs: 0,
      toMs: 1,
      runner,
      host,
      toleranceShare: 0.01,
      toleranceAbsolute: 0,
      unanswered: 3,
    })
  const more = lost(counts(10, { rateLimited: 5 }), counts(10, { rateLimited: 8 }))
  assert.equal(more.agrees, true)
  assert.equal(more.unansweredSends, 3)
  const tooMany = lost(counts(10, { capacity: 1 }), counts(10, { capacity: 5 }))
  assert.deepEqual(tooMany.problems, [
    "capacity refusals (503): the runner saw 1, the Host counted 5 (allowed difference 0.05)",
    "unanswered sends explain at most 3 of these",
  ])
  // The runner never sees a refusal the Host did not count.
  assert.equal(lost(counts(10, { rateLimited: 8 }), counts(10, { rateLimited: 5 })).agrees, false)
  // A lost answer's turn is still counted by the runner when it ends.
  assert.equal(lost(counts(10), counts(13)).agrees, false)
})

test("one lost answer explains one refusal, whichever count it is in", () => {
  const lost = (extra: Partial<HostCounts>, unanswered: number) =>
    crossCheckWindow({
      name: "run",
      fromMs: 0,
      toMs: 60_000,
      runner: counts(0),
      host: counts(0, extra),
      toleranceShare: 0.01,
      toleranceAbsolute: 0,
      unanswered,
    })
  for (const field of ["rateLimited", "quotaExceeded", "capacity"] as const) {
    assert.equal(lost({ [field]: 1 }, 1).agrees, true, field)
  }
  const double = lost({ capacity: 1, rateLimited: 1 }, 1)
  assert.equal(double.agrees, false)
  assert.equal(double.problems.length, 3)
  assert.equal(lost({ capacity: 1, rateLimited: 1 }, 2).agrees, true)
  assert.equal(lost({ capacity: 1, rateLimited: 1, quotaExceeded: 1 }, 2).agrees, false)
  // With no lost answer, a refusal only the Host counted is a disagreement.
  assert.deepEqual(lost({ quotaExceeded: 1 }, 0).problems, [
    "quota refusals (429): the runner saw 0, the Host counted 1 (allowed difference 0.01)",
  ])
})

test("a window the Host's metrics could not cover, or whose counters reset, does not agree", () => {
  const unread = window(counts(5), null)
  assert.equal(unread.agrees, false)
  assert.deepEqual(unread.problems, ["the Host's metrics could not be read (connection refused)"])
  const reset = window(counts(5), counts(-30))
  assert.match(reset.problems[0], /went down by 30: its counters reset/)
  assert.deepEqual(crossCheckInvalidReasons([window(counts(5), counts(5)), unread]), [
    "cross-check run: the Host's metrics could not be read (connection refused)",
  ])
})

test("Jain's index is 1 when shares are even and 1/n when one sender takes everything", () => {
  assert.equal(jainIndex([]), null)
  assert.equal(jainIndex([0.5, 0.5, 0.5]), 1)
  assert.equal(jainIndex([0, 0]), 1)
  assert.equal(jainIndex([1, 0, 0, 0]), 0.25)
  assert.ok(Math.abs(jainIndex([1, 0.5])! - 0.9) < 1e-12)
})

test("fairness reads served shares per sender and the worst admission p95 per group", () => {
  const fairness = fairnessOf(
    [
      {
        name: "heavy-1",
        group: "heavy",
        planned: 100,
        completed: 50,
        admissionWaitP95: { us: 9000, atLeast: false },
      },
      {
        name: "light-1",
        group: "light",
        planned: 10,
        completed: 10,
        admissionWaitP95: { us: 1000, atLeast: false },
      },
      {
        name: "light-2",
        group: "light",
        planned: 10,
        completed: 8,
        admissionWaitP95: { us: 3000, atLeast: true },
      },
      { name: "light-3", group: "light", planned: 0, completed: 0, admissionWaitP95: null },
    ],
    ["heavy", "light", "idle"]
  )
  // Shares 0.5, 1, 0.8; light-3 had nothing planned and is left out.
  assert.ok(Math.abs(fairness.jainIndex! - 2.3 ** 2 / (3 * (0.25 + 1 + 0.64))) < 1e-12)
  assert.deepEqual(fairness.groups, [
    {
      group: "heavy",
      senders: 1,
      servedShareMin: 0.5,
      servedShareMax: 0.5,
      admissionWaitP95: { us: 9000, atLeast: false },
    },
    {
      group: "light",
      senders: 3,
      servedShareMin: 0.8,
      servedShareMax: 1,
      admissionWaitP95: { us: 3000, atLeast: true },
    },
    {
      group: "idle",
      senders: 0,
      servedShareMin: null,
      servedShareMax: null,
      admissionWaitP95: null,
    },
  ])
  assert.equal(servedShare({ planned: 0, completed: 0 }), null)
  assert.deepEqual(worseQuantile({ us: 5, atLeast: false }, { us: 5, atLeast: true }), {
    us: 5,
    atLeast: true,
  })
})
