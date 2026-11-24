import { readFileSync } from "node:fs"

import { __resetTopicsForTesting, publishTopic, readTopic } from "./topics"
import {
  BOOT_REPLAY_ENTRIES,
  bootReplayAllowed,
  heldAsLeftOver,
  whenBootReplayAllowed,
} from "./boot-replay"

const HELD = { allowed: false, reason: "safeBoot" as const }

async function settled(promise: Promise<unknown>) {
  let done = false
  void promise.then(() => {
    done = true
  })
  await new Promise((resolve) => setTimeout(resolve, 0))
  return done
}

describe("boot replay gate", () => {
  beforeEach(() => __resetTopicsForTesting())

  it("lets replays run where no gate is published", async () => {
    expect(bootReplayAllowed()).toBe(true)
    await expect(settled(whenBootReplayAllowed("workflow-resume"))).resolves.toBe(true)
  })

  it("lets replays run once the gate is open", async () => {
    publishTopic("recovery.boot", { allowed: true })
    await expect(settled(whenBootReplayAllowed("scheduler-catch-up"))).resolves.toBe(true)
  })

  it("holds an entry until the gate opens, then releases it at once", async () => {
    publishTopic("recovery.boot", HELD)
    const waiting = whenBootReplayAllowed("connector-inbound")
    expect(await settled(waiting)).toBe(false)
    publishTopic("recovery.boot", { allowed: true })
    await expect(waiting).resolves.toBeUndefined()
  })

  it("releases a held entry when the publisher stops", async () => {
    publishTopic("recovery.boot", HELD)
    const waiting = whenBootReplayAllowed("squad-recovery")
    expect(await settled(waiting)).toBe(false)
    const { clearTopic } = await import("./topics")
    clearTopic("recovery.boot")
    await expect(waiting).resolves.toBeUndefined()
  })

  it("reports how much each entry holds and clears it when the gate opens", async () => {
    publishTopic("recovery.boot", HELD)
    const workflow = whenBootReplayAllowed("workflow-resume", async () => 3)
    const bots = whenBootReplayAllowed("bot-stale-delivery", () => 2)
    const none = whenBootReplayAllowed("bot-first-flush", () => 0)
    await settled(Promise.all([workflow, bots, none]))
    expect(readTopic("recovery.bootReplayHolds")).toEqual({
      "workflow-resume": 3,
      "bot-stale-delivery": 2,
    })
    publishTopic("recovery.boot", { allowed: true })
    await Promise.all([workflow, bots, none])
    expect(readTopic("recovery.bootReplayHolds")).toEqual({})
  })

  it("still holds when the count cannot be read", async () => {
    publishTopic("recovery.boot", HELD)
    const waiting = whenBootReplayAllowed("work-submission-outbox", async () => {
      throw new Error("db closed")
    })
    expect(await settled(waiting)).toBe(false)
    expect(readTopic("recovery.bootReplayHolds") ?? {}).toEqual({})
    publishTopic("recovery.boot", { allowed: true })
    await expect(waiting).resolves.toBeUndefined()
  })

  it("does not report a count read after the gate already opened", async () => {
    publishTopic("recovery.boot", HELD)
    let finishCount!: (n: number) => void
    const waiting = whenBootReplayAllowed(
      "background-task-resume",
      () => new Promise<number>((resolve) => (finishCount = resolve))
    )
    publishTopic("recovery.boot", { allowed: true })
    finishCount(4)
    await waiting
    expect(readTopic("recovery.bootReplayHolds")).toEqual({})
  })

  it("holds only work accepted before this realm started, and only while held", () => {
    const before = performance.timeOrigin - 1_000
    const after = Date.now() + 1_000
    expect(heldAsLeftOver(before)).toBe(false)
    publishTopic("recovery.boot", HELD)
    expect(heldAsLeftOver(before)).toBe(true)
    expect(heldAsLeftOver(after)).toBe(false)
    publishTopic("recovery.boot", { allowed: true })
    expect(heldAsLeftOver(before)).toBe(false)
  })

  it("lists every entry once", () => {
    expect(new Set(BOOT_REPLAY_ENTRIES).size).toBe(BOOT_REPLAY_ENTRIES.length)
  })
})

/**
 * Every entry is wired where it replays, and its owner tests the held and
 * released behaviour (ADR-0260 S5). A new entry fails here until both exist.
 */
describe("every boot replay entry waits on the gate", () => {
  const read = (path: string) => readFileSync(path, "utf8")

  const WIRING: Record<(typeof BOOT_REPLAY_ENTRIES)[number], { source: string; test: string }> = {
    "workflow-resume": {
      source: "lib/workflow/runtime/resume-controller.ts",
      test: "lib/workflow/runtime/resume-controller.test.ts",
    },
    "connector-inbound": {
      source: "lib/connectors/bus.ts",
      test: "lib/connectors/bus.turn-queue.test.ts",
    },
    "bot-stale-delivery": {
      source: "lib/bot/runtime/delivery-runner.ts",
      test: "lib/bot/runtime/delivery-runner.test.ts",
    },
    "bot-first-flush": {
      source: "lib/bot/runtime/delivery-runner.ts",
      test: "lib/bot/runtime/delivery-runner.test.ts",
    },
    "scheduler-pending-start": {
      source: "lib/scheduler/task-scheduler.ts",
      test: "lib/scheduler/task-scheduler.integration.test.ts",
    },
    "scheduler-catch-up": {
      source: "lib/scheduler/task-scheduler.ts",
      test: "lib/scheduler/task-scheduler.integration.test.ts",
    },
    "work-submission-outbox": {
      source: "lib/work-submission/outbox-runner.ts",
      test: "lib/work-submission/outbox-runner.test.ts",
    },
    "squad-recovery": { source: "lib/squads/bootstrap.ts", test: "lib/squads/bootstrap.test.ts" },
    "background-task-resume": {
      source: "lib/background-tasks/redispatch.ts",
      test: "lib/background-tasks/redispatch.test.ts",
    },
  }

  it.each(BOOT_REPLAY_ENTRIES)("%s waits for the gate and is tested held", (entry) => {
    const { source, test } = WIRING[entry]
    const wait = new RegExp(`whenBootReplayAllowed\\(\\s*"${entry}"`)
    expect(read(source)).toMatch(wait)
    const tested = read(test)
    expect(tested).toContain("ADR-0260 §4")
    expect(tested).toContain('"recovery.boot"')
  })

  // Drains that serve new work and left-over work alike hold only what was
  // accepted before the start, so new work keeps flowing while held.
  it.each([
    "lib/connectors/bus.ts",
    "lib/db/bot-event-deliveries.ts",
    "lib/bot/runtime/run-publication.ts",
    "lib/work-submission/outbox-runner.ts",
  ])("%s filters left-over work out of its live drain", (path) => {
    expect(read(path)).toMatch(/heldAsLeftOver\(/)
  })

  it("starts the connector runtime's own recovery as a boot replay", () => {
    expect(read("lib/connectors/bootstrap/install-connector-runtime.ts")).toMatch(
      /resumeDurableInboundJobs\(\{\s*reclaimRunning: true,\s*bootReplay: true\s*\}\)/
    )
  })
})
