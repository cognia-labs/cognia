import {
  createRealPrFeedbackTimers,
  PrFeedbackController,
  type PrFeedbackDeps,
  type PrObservationRecord,
  type TimerHandle,
} from "./observer"
import { teammateIdentity, type TeammatePrBinding } from "./binding"
import type { PrNudge } from "./reactions"
import type { PrObservation } from "@/lib/github/pr-observe/types"

// ── deterministic async timer harness ─────────────────────────────────────────
// setTimer callbacks are async (they await pollOnce, which reschedules in its
// finally), so `tick()` awaits the fired callback fully before returning.

function harness() {
  let now = 0
  let seq = 0
  const timers: Array<{
    at: number
    fn: () => void | Promise<void>
    handle: TimerHandle
    id: number
  }> = []
  const timerDeps: Pick<PrFeedbackDeps, "now" | "setTimer" | "clearTimer"> = {
    now: () => now,
    setTimer: (fn, ms) => {
      const handle: TimerHandle = { cancelled: false }
      timers.push({ at: now + ms, fn, handle, id: seq++ })
      return handle
    },
    clearTimer: (h) => {
      h.cancelled = true
    },
  }
  async function tick(): Promise<boolean> {
    const live = timers.filter((t) => !t.handle.cancelled)
    if (live.length === 0) return false
    live.sort((a, b) => a.at - b.at || a.id - b.id)
    const t = live[0]
    timers.splice(timers.indexOf(t), 1)
    now = Math.max(now, t.at)
    await t.fn()
    return true
  }
  async function run(maxTicks = 40): Promise<void> {
    for (let i = 0; i < maxTicks; i++) if (!(await tick())) return
  }
  return { timerDeps, tick, run, pending: () => timers.filter((t) => !t.handle.cancelled).length }
}

// ── observation factory ────────────────────────────────────────────────────────

function mkObs(over: Partial<PrObservation> = {}): PrObservation {
  const base: PrObservation = {
    fetched: true,
    observedAt: 1,
    repo: "acme/app",
    pr: {
      url: "https://gh/acme/app/pull/5",
      number: 5,
      state: "open",
      draft: false,
      merged: false,
      closed: false,
      sourceBranch: "b",
      targetBranch: "main",
      headSha: "s1",
      title: "t",
      additions: 1,
      deletions: 0,
      author: "dev",
    },
    ci: { summary: "passing", headSha: "s1", failedChecks: [] },
    review: { decision: "none", threads: [] },
    mergeability: { state: "mergeable", mergeable: true, conflict: false, behindBase: false },
    changed: { metadata: true, ci: true, review: true },
    etags: {},
  }
  return { ...base, ...over }
}

function failingObs(over: Partial<PrObservation> = {}): PrObservation {
  return mkObs({
    ci: {
      summary: "failing",
      headSha: "s1",
      failedChecks: [
        {
          name: "build",
          status: "completed",
          conclusion: "failure",
          commitHash: "s1",
          logTail: "boom",
        },
      ],
    },
    ...over,
  })
}

const binding: TeammatePrBinding = {
  runId: "run-1",
  teamId: "team-a",
  memberId: "m1",
  taskId: "t1",
  repo: "acme/app",
  branch: "agent/run-1/m1/t1",
}

function makeController(over: Partial<PrFeedbackDeps>) {
  const h = harness()
  const captured: PrNudge[] = []
  const persisted: PrObservationRecord[] = []
  const deps: PrFeedbackDeps = {
    identify: teammateIdentity,
    ...h.timerDeps,
    pollIntervalMs: 1000,
    fetch: async () => mkObs(),
    persist: (r) => {
      persisted.push(r)
    },
    deliver: (_b, n) => {
      captured.push(n)
      return true
    },
    ...over,
  }
  const controller = new PrFeedbackController(deps)
  return { controller, captured, persisted, ...h }
}

describe("PrFeedbackController", () => {
  it("polls, reacts to failing CI, and persists a ci_failed record", async () => {
    const { controller, captured, persisted, tick } = makeController({
      fetch: async () => failingObs(),
    })
    controller.track(binding)
    await tick() // immediate first poll
    expect(captured).toHaveLength(1)
    expect(captured[0]).toMatchObject({ category: "ci", memberId: "m1" })
    expect(persisted).toHaveLength(1)
    expect(persisted[0].derivedStatus).toBe("ci_failed")
    expect(persisted[0].signature.seen).toBeDefined()
    controller.dispose()
  })

  it("skips react/persist when the observation is unchanged", async () => {
    let call = 0
    const { controller, captured, persisted, tick } = makeController({
      fetch: async () => {
        call += 1
        return call === 1
          ? failingObs()
          : failingObs({ changed: { metadata: false, ci: false, review: false } })
      },
    })
    controller.track(binding)
    await tick() // changed → react + persist
    await tick() // unchanged → skip
    expect(captured).toHaveLength(1)
    expect(persisted).toHaveLength(1)
    controller.dispose()
  })

  it("stops polling once the PR is merged (terminal)", async () => {
    let call = 0
    const { controller, persisted, tick, pending } = makeController({
      fetch: async () => {
        call += 1
        return call === 1
          ? failingObs()
          : mkObs({ pr: { ...mkObs().pr, merged: true, state: "closed" } })
      },
    })
    controller.track(binding)
    await tick() // open failing
    await tick() // merged → terminal
    expect(persisted[persisted.length - 1].derivedStatus).toBe("merged")
    expect(pending()).toBe(0) // no further poll scheduled
    expect(await tick()).toBe(false)
  })

  it("keeps polling while no PR is found yet", async () => {
    const { controller, captured, persisted, tick, pending } = makeController({
      fetch: async () => ({ ...mkObs(), fetched: false }),
    })
    controller.track(binding)
    await tick()
    expect(captured).toHaveLength(0)
    expect(persisted).toHaveLength(0)
    expect(pending()).toBe(1) // rescheduled
    controller.dispose()
  })

  it("keeps a refused nudge pending: unrecorded, and offered again while the PR is unchanged", async () => {
    let accept = false
    const offered: PrNudge[] = []
    let call = 0
    const { controller, persisted, tick } = makeController({
      fetch: async () => {
        call += 1
        return call === 1
          ? failingObs()
          : failingObs({ changed: { metadata: false, ci: false, review: false } })
      },
      deliver: async (_b, n) => {
        offered.push(n)
        return accept
      },
    })
    controller.track(binding)
    await tick() // refused
    expect(offered).toHaveLength(1)
    // Not recorded as seen: a restart would offer it again.
    expect(persisted[0].signature.seen ?? {}).toEqual({})
    expect(persisted[0].signature.attempts ?? {}).toEqual({})

    await tick() // unchanged PR, but the nudge is still owed → offered again
    expect(offered).toHaveLength(2)
    accept = true
    await tick() // taken now, and recorded once
    expect(offered).toHaveLength(3)
    expect(persisted.at(-1)!.signature.seen?.["ci:https://gh/acme/app/pull/5"]).toBe(
      "build:s1:boom"
    )
    await tick() // delivered and unchanged → nothing more
    expect(offered).toHaveLength(3)
    expect(offered.map((n) => n.generation)).toEqual([1, 1, 1])
    controller.dispose()
  })

  it("offers postponed feedback again although the pull request did not change", async () => {
    let call = 0
    const { controller, captured, tick } = makeController({
      pollIntervalMs: 6 * 60_000,
      fetch: async () => {
        call += 1
        const sha = call === 1 ? "s1" : "s2"
        return failingObs({
          ci: {
            summary: "failing",
            headSha: sha,
            failedChecks: [
              { name: "build", status: "completed", conclusion: "failure", commitHash: sha },
            ],
          },
          ...(call > 2 ? { changed: { metadata: false, ci: false, review: false } } : {}),
        })
      },
    })
    controller.track(binding)
    await tick() // s1 → sent, cooldown starts
    await tick() // s2 → within the cooldown
    expect(captured).toHaveLength(1)
    for (let polls = 0; polls < 4 && captured.length < 2; polls += 1) await tick()
    expect(captured).toHaveLength(2)
    controller.dispose()
  })

  it("retries a nudge whose delivery threw, and reports the throw", async () => {
    const onError = jest.fn()
    let fail = true
    const taken: PrNudge[] = []
    let call = 0
    const { controller, tick } = makeController({
      onError,
      fetch: async () => {
        call += 1
        return call === 1
          ? failingObs()
          : failingObs({ changed: { metadata: false, ci: false, review: false } })
      },
      deliver: async (_b, n) => {
        if (fail) throw new Error("sink down")
        taken.push(n)
        return true
      },
    })
    controller.track(binding)
    await tick()
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ memberId: "m1" }),
      expect.objectContaining({ message: "sink down" })
    )
    fail = false
    await tick()
    expect(taken).toHaveLength(1)
    controller.dispose()
  })

  it("hydrates a persisted signature so it does not re-nudge", async () => {
    const loadSignature = jest.fn(async () => ({
      seen: { "ci:https://gh/acme/app/pull/5": "build:s1:boom" },
      attempts: { "ci:https://gh/acme/app/pull/5": 1 },
    }))
    const { controller, captured, tick } = makeController({
      fetch: async () => failingObs(),
      loadSignature,
    })
    controller.track(binding)
    await tick()
    expect(loadSignature).toHaveBeenCalled()
    expect(captured).toHaveLength(0) // already seen this exact CI failure
    controller.dispose()
  })

  it("surfaces a fetch error and keeps polling", async () => {
    const onError = jest.fn()
    let call = 0
    const { controller, captured, tick } = makeController({
      onError,
      fetch: async () => {
        call += 1
        if (call === 1) throw new Error("network")
        return failingObs()
      },
    })
    controller.track(binding)
    await tick() // throws
    expect(onError).toHaveBeenCalledWith(binding, expect.any(Error))
    await tick() // recovers
    expect(captured).toHaveLength(1)
    controller.dispose()
  })

  it("track is idempotent and a no-op after dispose", async () => {
    const fetch = jest.fn(async () => mkObs())
    const { controller } = makeController({ fetch })
    controller.track(binding)
    controller.track(binding)
    expect(controller.tracked()).toBe(1)
    controller.dispose()
    controller.track({ ...binding, taskId: "t2" })
    expect(controller.tracked()).toBe(1)
  })

  it("dispose cancels the pending first poll before it fires", async () => {
    const fetch = jest.fn(async () => mkObs())
    const { controller, run } = makeController({ fetch })
    controller.track(binding)
    controller.dispose()
    await run()
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe("createRealPrFeedbackTimers", () => {
  it("schedules, fires, and cancels via real timers", () => {
    jest.useFakeTimers()
    try {
      const t = createRealPrFeedbackTimers()
      const fn = jest.fn()
      const cancelled = t.setTimer(fn, 100)
      t.clearTimer(cancelled)
      jest.advanceTimersByTime(200)
      expect(fn).not.toHaveBeenCalled()

      t.setTimer(fn, 100)
      jest.advanceTimersByTime(200)
      expect(fn).toHaveBeenCalledTimes(1)
      expect(typeof t.now()).toBe("number")
    } finally {
      jest.useRealTimers()
    }
  })
})

describe("PrFeedbackController.untrack", () => {
  it("cancels the pending poll and forgets the binding", async () => {
    const fetch = jest.fn(async () => mkObs())
    const { controller, run, pending } = makeController({ fetch })
    controller.track(binding)
    expect(controller.tracked()).toBe(1)
    controller.untrack(binding)
    controller.untrack(binding)
    expect(controller.tracked()).toBe(0)
    expect(pending()).toBe(0)
    await run()
    expect(fetch).not.toHaveBeenCalled()
  })
})
