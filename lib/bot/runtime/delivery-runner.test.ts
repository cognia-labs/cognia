/** @jest-environment jsdom */

import "fake-indexeddb/auto"
import { waitFor } from "@testing-library/dom"

import {
  claimBotDelivery,
  enqueueBotDelivery,
  markBotDeliveryRunning,
  parkBotDelivery,
} from "@/lib/db/bot-event-deliveries"
import { installBot, updateBotInstallation } from "@/lib/db/bot-installations"
import { __resetDbForTesting, getDb } from "@/lib/db/schema"
import { __resetBotsForTesting, registerBot } from "@/lib/plugin/registries/bot-registry"
import type { BotEventEnvelopeV1 } from "@cognia/plugin-contract/types/bot/event"
import type { PluginBotDef } from "@cognia/plugin-contract/types/plugin/plugin-bot"

import { __resetTopicsForTesting, publishTopic, readTopic } from "@/lib/runtime/topics"

import {
  drainBotDeliveries,
  recoverStaleBotAttempts,
  startBotDeliveryRunner,
} from "./delivery-runner"
import { __resetLiveBotRunsForTesting } from "./live-runs"

jest.mock("@/lib/bot/sources/bot-run", () => ({
  dispatchBotRunToBots: jest.fn().mockResolvedValue({}),
}))

const NOW = 1_700_000_000_000
const now = () => NOW

function envelope(overrides: Partial<BotEventEnvelopeV1> = {}): BotEventEnvelopeV1 {
  return {
    eventId: "bev_1",
    deliveryId: "bdl_1",
    source: "integration",
    type: "pull_request.opened",
    installationId: "boti_1",
    triggerId: "opened",
    occurredAt: NOW,
    receivedAt: NOW,
    payload: {},
    provenance: { selfProduced: false, depth: 0 },
    ...overrides,
  }
}

async function seedInstallation(handler = jest.fn(), policy?: PluginBotDef["policy"]) {
  const definition: PluginBotDef = {
    id: "digest",
    name: "Digest",
    version: "1.0.0",
    executor: "handler",
    triggers: [{ id: "opened", kind: "manual" }],
    ...(policy ? { policy } : {}),
  } as PluginBotDef
  registerBot("digest", { id: "acme:digest", definition, handler }, { pluginId: "acme" })
  return installBot({
    id: "boti_1",
    definitionId: "acme:digest",
    definitionSource: "plugin",
    pinnedVersion: "1.0.0",
    scope: { kind: "account" },
    now: NOW,
  })
}

beforeEach(async () => {
  __resetDbForTesting()
  __resetBotsForTesting()
  __resetLiveBotRunsForTesting()
  const db = getDb()
  await db.botInstallations.clear()
  await db.botEventDeliveries.clear()
  await db.botRunSteps.clear()
  await db.executionRuns.clear()
  await db.executionRunEvents.clear()
  await db.projects.clear()
}, 15_000)

describe("drainBotDeliveries", () => {
  it("rechecks pause after asynchronous workspace resolution without losing accepted work", async () => {
    const handler = jest.fn()
    await seedInstallation(handler)
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    await drainBotDeliveries({
      owner: "host",
      now,
      resolveCwd: async () => {
        await getDb().botInstallations.update("boti_1", { paused: true })
        return undefined
      },
    })
    expect(handler).not.toHaveBeenCalled()
    expect(await getDb().botEventDeliveries.get("bdl_1")).toMatchObject({
      status: "pending",
      attempts: 0,
    })
    await getDb().botInstallations.update("boti_1", { paused: false })
    expect((await drainBotDeliveries({ owner: "host", now }))[0].outcome.status).toBe("completed")
  })

  it("cancels an owned claim if host shutdown happens during workspace resolution", async () => {
    const handler = jest.fn()
    await seedInstallation(handler)
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    const controller = new AbortController()
    const result = await drainBotDeliveries({
      owner: "host",
      signal: controller.signal,
      resolveCwd: () => {
        controller.abort()
        return undefined
      },
    })
    expect(result[0].outcome.status).toBe("cancelled")
    expect(handler).not.toHaveBeenCalled()
    expect((await getDb().botEventDeliveries.get("bdl_1"))?.status).toBe("dismissed")
  })

  it("lets only one overlapping pass execute the same delivery", async () => {
    const handler = jest.fn()
    await seedInstallation(handler)
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    const results = await Promise.all([
      drainBotDeliveries({ owner: "host-a", now, organizationPolicy: {} }),
      drainBotDeliveries({ owner: "host-b", now }),
    ])
    expect(handler).toHaveBeenCalledTimes(1)
    expect(results.flat().filter((item) => item.outcome.status === "completed")).toHaveLength(1)
  })

  it.each(["disabled", "lease-lost"] as const)(
    "renews a long execution, then aborts it when %s",
    async (reason) => {
      let started!: () => void
      const ready = new Promise<void>((resolve) => {
        started = resolve
      })
      await seedInstallation(
        jest.fn(
          (ctx) =>
            new Promise((resolve) => {
              ctx.signal.addEventListener("abort", () => resolve({ summary: "stopped" }), {
                once: true,
              })
              started()
            })
        )
      )
      await enqueueBotDelivery({ envelope: envelope(), now: NOW })
      jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
      let clock = NOW
      try {
        const pass = drainBotDeliveries({ owner: "host", now: () => clock })
        await ready
        clock += 30_000
        await jest.advanceTimersByTimeAsync(30_000)
        expect((await getDb().botEventDeliveries.get("bdl_1"))?.leaseExpiresAt).toBe(
          clock + 120_000
        )
        if (reason === "disabled")
          await getDb().botInstallations.update("boti_1", { status: "disabled" })
        else await getDb().botEventDeliveries.update("bdl_1", { leaseOwner: "another-host" })
        clock += 30_000
        await jest.advanceTimersByTimeAsync(30_000)
        expect((await pass)[0].outcome.status).toBe("cancelled")
        if (reason === "lease-lost") {
          expect(await getDb().botEventDeliveries.get("bdl_1")).toMatchObject({
            leaseOwner: "another-host",
            status: "running",
          })
        }
      } finally {
        jest.useRealTimers()
      }
    }
  )

  it("continues monitoring behind a full batch of work blocked by a repository lease", async () => {
    const handler = jest.fn()
    await seedInstallation(handler)
    for (let index = 0; index < 8; index++) {
      await enqueueBotDelivery({
        envelope: envelope({ eventId: `event-${index}`, deliveryId: `delivery-${index}` }),
        concurrencyKey: "repo",
        now: NOW - 10 + index,
      })
    }
    await claimBotDelivery("delivery-0", "busy-host", NOW)
    await enqueueBotDelivery({
      envelope: envelope({ eventId: "poll", deliveryId: "poll" }),
      concurrencyKey: "monitor",
      now: NOW,
    })
    const attempts = await drainBotDeliveries({ owner: "host", now, batch: 5 })
    expect(attempts).toEqual([
      expect.objectContaining({
        deliveryId: "poll",
        outcome: { status: "completed", runId: "run_bot_poll" },
      }),
    ])
    expect(handler).toHaveBeenCalledTimes(1)
    expect((await getDb().botEventDeliveries.get("delivery-1"))?.status).toBe("pending")
  })
  it("allows other isolated work while approval is parked without concurrent execution", async () => {
    const { parkBotDelivery } = await import("@/lib/db/bot-event-deliveries")
    await seedInstallation()
    await enqueueBotDelivery({
      envelope: envelope(),
      concurrencyKey: "repo",
      holdConcurrencyWhileWaiting: false,
      now: NOW,
    })
    await parkBotDelivery("bdl_1", NOW + 1000, NOW)
    await enqueueBotDelivery({
      envelope: envelope({ eventId: "bev_2", deliveryId: "bdl_2" }),
      concurrencyKey: "repo",
      holdConcurrencyWhileWaiting: false,
      now: NOW,
    })
    const attempts = await drainBotDeliveries({ owner: "host", now })
    expect(attempts[0].deliveryId).toBe("bdl_2")
    expect(attempts[0].outcome.status).toBe("completed")
    expect((await getDb().botEventDeliveries.get("bdl_1"))?.status).toBe("parked")
  })
  it("resumes its own parked concurrency key without self-deadlocking", async () => {
    const { parkBotDelivery } = await import("@/lib/db/bot-event-deliveries")
    const handler = jest.fn().mockResolvedValue({ summary: "approved" })
    await seedInstallation(handler)
    await enqueueBotDelivery({ envelope: envelope(), concurrencyKey: "repo", now: NOW })
    await parkBotDelivery("bdl_1", NOW, NOW)
    expect((await drainBotDeliveries({ owner: "host", now }))[0].outcome.status).toBe("completed")
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it("atomically fences same-key claims from competing hosts", async () => {
    await seedInstallation()
    await enqueueBotDelivery({ envelope: envelope(), concurrencyKey: "repo", now: NOW })
    await enqueueBotDelivery({
      envelope: envelope({ eventId: "bev_2", deliveryId: "bdl_2" }),
      concurrencyKey: "repo",
      now: NOW,
    })
    const claims = await Promise.all([
      claimBotDelivery("bdl_1", "one", NOW),
      claimBotDelivery("bdl_2", "two", NOW),
    ])
    expect(claims.filter(Boolean)).toHaveLength(1)
  })
  it("does nothing when nothing is due", async () => {
    expect(await drainBotDeliveries({ owner: "host-a", now })).toEqual([])
  })

  it("runs a due delivery and reports the outcome", async () => {
    const handler = jest.fn().mockResolvedValue({ summary: "done" })
    await seedInstallation(handler)
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })

    const attempts = await drainBotDeliveries({ owner: "host-a", now })

    expect(attempts).toHaveLength(1)
    expect(attempts[0].outcome.status).toBe("completed")
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it("skips a delivery another runner already holds", async () => {
    await seedInstallation()
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    await claimBotDelivery("bdl_1", "host-b", NOW)

    const attempts = await drainBotDeliveries({ owner: "host-a", now })
    expect(attempts).toEqual([])
  })

  it("dismisses a delivery whose installation is gone", async () => {
    await seedInstallation()
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    await getDb().botInstallations.delete("boti_1")

    const attempts = await drainBotDeliveries({ owner: "host-a", now })
    expect(attempts[0].outcome).toEqual({ status: "skipped", reason: "not_runnable" })
    expect((await getDb().botEventDeliveries.get("bdl_1"))?.status).toBe("dismissed")
  })

  it("retires accepted work immediately when the installation is disabled", async () => {
    await seedInstallation()
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    await updateBotInstallation("boti_1", { status: "disabled" })

    // Waiting will not make a disabled installation runnable.
    const attempts = await drainBotDeliveries({ owner: "host-a", now })
    expect(attempts).toEqual([])
    expect(await getDb().botEventDeliveries.get("bdl_1")).toMatchObject({
      status: "dismissed",
      cancelledAt: expect.any(Number),
      attempts: 0,
    })
  })

  it("keeps accepted work through a registry gap and runs it once the Bot is back (B10)", async () => {
    const handler = jest.fn()
    await seedInstallation(handler)
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    const registered = (await import("@/lib/plugin/registries/bot-registry")).getBot("acme:digest")!
    // The plugin reloads: its Bots drop out of the registry for a moment.
    __resetBotsForTesting()

    const first = await drainBotDeliveries({ owner: "host-a", now })
    expect(first[0].outcome).toEqual({ status: "skipped", reason: "not_ready" })
    expect(await getDb().botEventDeliveries.get("bdl_1")).toMatchObject({
      status: "pending",
      attempts: 0,
      notReadySince: NOW,
      nextAttemptAt: NOW + 1_000,
    })

    registerBot("digest", registered, { pluginId: "acme" })
    const later = () => NOW + 1_000
    const second = await drainBotDeliveries({ owner: "host-a", now: later })

    expect(second[0].outcome.status).toBe("completed")
    expect(handler).toHaveBeenCalledTimes(1)
    expect((await getDb().botEventDeliveries.get("bdl_1"))?.notReadySince).toBeUndefined()
  })

  it("dead-letters work whose Bot never registers, so Retry can still run it (B10)", async () => {
    const { BOT_NOT_READY_WINDOW_MS, replayBotDelivery } =
      await import("@/lib/db/bot-event-deliveries")
    await seedInstallation()
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    __resetBotsForTesting()

    await drainBotDeliveries({ owner: "host-a", now })
    const expired = () => NOW + BOT_NOT_READY_WINDOW_MS
    const attempts = await drainBotDeliveries({ owner: "host-a", now: expired })

    expect(attempts[0].outcome).toEqual({ status: "skipped", reason: "not_runnable" })
    expect(await getDb().botEventDeliveries.get("bdl_1")).toMatchObject({
      status: "deadletter",
      attempts: 0,
    })
    expect(await replayBotDelivery("bdl_1", expired())).toMatchObject({ status: "pending" })
  })

  it("serialises deliveries that share a concurrency key", async () => {
    const handler = jest.fn()
    await seedInstallation(handler)
    await enqueueBotDelivery({
      envelope: envelope(),
      concurrencyKey: "repo#1",
      now: NOW,
    })
    await enqueueBotDelivery({
      envelope: envelope({ eventId: "bev_2", deliveryId: "bdl_2" }),
      concurrencyKey: "repo#1",
      now: NOW,
    })
    // Something else is already in flight on that key.
    await claimBotDelivery("bdl_1", "host-b", NOW)
    await markBotDeliveryRunning("bdl_1", "run_x", NOW)

    const attempts = await drainBotDeliveries({ owner: "host-a", now })
    expect(attempts).toEqual([])
    expect(handler).not.toHaveBeenCalled()
  })

  it("holds a delivery back while the installation runs its maxConcurrentRuns", async () => {
    const handler = jest.fn()
    await seedInstallation(handler, { maxConcurrentRuns: 1 })
    await enqueueBotDelivery({ envelope: envelope(), concurrencyKey: "repo#1", now: NOW })
    await enqueueBotDelivery({
      envelope: envelope({ eventId: "bev_2", deliveryId: "bdl_2" }),
      concurrencyKey: "repo#2",
      now: NOW,
    })
    // A different key is executing on another host: the slot is taken.
    await claimBotDelivery("bdl_1", "host-b", NOW)
    await markBotDeliveryRunning("bdl_1", "run_x", NOW)

    // Not even selected: an installation with no free slot does not spend a
    // batch place on work the runner could only throttle.
    const attempts = await drainBotDeliveries({ owner: "host-a", now })
    expect(attempts).toEqual([])
    expect(handler).not.toHaveBeenCalled()
    // Not charged: it waits for the slot, it did not fail.
    expect(await getDb().botEventDeliveries.get("bdl_2")).toMatchObject({
      status: "pending",
      attempts: 0,
    })
  })

  it("runs up to maxConcurrentRuns deliveries in one pass and no more", async () => {
    const handler = jest.fn()
    await seedInstallation(handler, { maxConcurrentRuns: 2 })
    for (const n of [1, 2, 3]) {
      await enqueueBotDelivery({
        envelope: envelope({ eventId: `bev_${n}`, deliveryId: `bdl_${n}` }),
        concurrencyKey: `repo#${n}`,
        now: NOW,
      })
    }
    // Hold every handler open so the attempts overlap.
    const releases: Array<() => void> = []
    handler.mockImplementation(() => new Promise<void>((resolve) => releases.push(resolve)))
    const pass = drainBotDeliveries({ owner: "host-a", now })
    while (releases.length < 2) await new Promise((resolve) => setTimeout(resolve, 10))
    for (const release of releases) release()
    const attempts = await pass
    expect(handler).toHaveBeenCalledTimes(2)
    expect(attempts.map((attempt) => attempt.deliveryId)).toEqual(["bdl_1", "bdl_2"])
    expect(await getDb().botEventDeliveries.get("bdl_3")).toMatchObject({
      status: "pending",
      attempts: 0,
    })
  })

  it("does not let an installation at capacity starve another one's ready work (B09)", async () => {
    const handler = jest.fn()
    await seedInstallation(handler, { maxConcurrentRuns: 1 })
    const other = jest.fn()
    registerBot(
      "other",
      {
        id: "acme:other",
        definition: {
          id: "other",
          name: "Other",
          version: "1.0.0",
          executor: "handler",
          triggers: [{ id: "opened", kind: "manual" }],
        } as PluginBotDef,
        handler: other,
      },
      { pluginId: "acme" }
    )
    await installBot({
      id: "boti_2",
      definitionId: "acme:other",
      definitionSource: "plugin",
      pinnedVersion: "1.0.0",
      scope: { kind: "account" },
      now: NOW,
    })
    // A holds its only slot on another host and has five more at the head.
    await enqueueBotDelivery({ envelope: envelope(), concurrencyKey: "a#0", now: NOW })
    await claimBotDelivery("bdl_1", "host-b", NOW)
    await markBotDeliveryRunning("bdl_1", "run_x", NOW)
    for (const n of [2, 3, 4, 5, 6]) {
      await enqueueBotDelivery({
        envelope: envelope({ eventId: `bev_${n}`, deliveryId: `bdl_${n}` }),
        concurrencyKey: `a#${n}`,
        now: NOW,
      })
    }
    await enqueueBotDelivery({
      envelope: envelope({ eventId: "bev_b", deliveryId: "bdl_b", installationId: "boti_2" }),
      now: NOW + 1,
    })

    const attempts = await drainBotDeliveries({ owner: "host-a", now: () => NOW + 1 })
    expect(attempts.map((attempt) => attempt.deliveryId)).toEqual(["bdl_b"])
    expect(other).toHaveBeenCalledTimes(1)
    expect(handler).not.toHaveBeenCalled()
  })

  it("does not count a run parked on a person against maxConcurrentRuns", async () => {
    const handler = jest.fn()
    await seedInstallation(handler, { maxConcurrentRuns: 1 })
    await enqueueBotDelivery({ envelope: envelope(), concurrencyKey: "repo#1", now: NOW })
    await enqueueBotDelivery({
      envelope: envelope({ eventId: "bev_2", deliveryId: "bdl_2" }),
      concurrencyKey: "repo#2",
      now: NOW,
    })
    await claimBotDelivery("bdl_1", "host-a", NOW)
    await markBotDeliveryRunning("bdl_1", "run_x", NOW)
    await parkBotDelivery("bdl_1", NOW + 60_000, NOW)

    await drainBotDeliveries({ owner: "host-a", now })
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it("runs deliveries with different concurrency keys in the same pass", async () => {
    const handler = jest.fn()
    await seedInstallation(handler)
    await enqueueBotDelivery({ envelope: envelope(), concurrencyKey: "repo#1", now: NOW })
    await enqueueBotDelivery({
      envelope: envelope({ eventId: "bev_2", deliveryId: "bdl_2" }),
      concurrencyKey: "repo#2",
      now: NOW,
    })

    await drainBotDeliveries({ owner: "host-a", now })
    expect(handler).toHaveBeenCalledTimes(2)
  })

  it("recovers an abandoned attempt instead of re-running it in the same pass", async () => {
    const handler = jest.fn()
    await seedInstallation(handler)
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    await claimBotDelivery("bdl_1", "runner-a", NOW)
    await markBotDeliveryRunning("bdl_1", "run_bot_bdl_1", NOW)

    const later = NOW + 5 * 60_000
    const attempts = await drainBotDeliveries({ owner: "runner-b", now: () => later })

    expect(attempts).toEqual([
      { deliveryId: "bdl_1", outcome: { status: "skipped", reason: "recovered" } },
    ])
    // The point of the backoff: the row comes back on a later pass, not this one.
    expect(handler).not.toHaveBeenCalled()
    const row = await getDb().botEventDeliveries.get("bdl_1")
    expect(row?.status).toBe("pending")
    expect(row?.attempts).toBe(1)
  })

  it("does not let a Bot waiting on a human hold up the others", async () => {
    // The whole point of parking. `drainBotDeliveries` walks its batch, so an
    // in-place poll used to stall every other Bot until the approval expired.
    const { BotRunParkedError } = await import("./step")
    await seedInstallation(
      jest.fn(() => {
        throw new BotRunParkedError("run_bot_bdl_1", "send", NOW + 20_000, "interrupt-1")
      })
    )
    const second = jest.fn()
    registerBot(
      "other",
      {
        id: "acme:other",
        definition: {
          id: "other",
          name: "Other",
          version: "1.0.0",
          executor: "handler",
          triggers: [{ id: "opened", kind: "manual" }],
        } as PluginBotDef,
        handler: second,
      },
      { pluginId: "acme" }
    )
    await installBot({
      id: "boti_2",
      definitionId: "acme:other",
      definitionSource: "plugin",
      pinnedVersion: "1.0.0",
      scope: { kind: "account" },
      now: NOW,
    })
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    await enqueueBotDelivery({
      envelope: envelope({ eventId: "bev_2", deliveryId: "bdl_2", installationId: "boti_2" }),
      now: NOW,
    })

    const attempts = await drainBotDeliveries({ owner: "host-a", now })

    expect(attempts.find((a) => a.deliveryId === "bdl_1")?.outcome).toMatchObject({
      status: "parked",
    })
    expect(second).toHaveBeenCalled()
  })

  it("takes only one delivery per concurrency key in a pass", async () => {
    // The serialisation check reads the database BEFORE the claim, so two
    // siblings started together would both see nothing in flight.
    const handler = jest.fn()
    await seedInstallation(handler)
    await enqueueBotDelivery({ envelope: envelope(), concurrencyKey: "repo#1", now: NOW })
    await enqueueBotDelivery({
      envelope: envelope({ eventId: "bev_2", deliveryId: "bdl_2" }),
      concurrencyKey: "repo#1",
      now: NOW,
    })

    const attempts = await drainBotDeliveries({ owner: "host-a", now })

    expect(attempts).toHaveLength(1)
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it("hands a correlated event to the run already waiting for it", async () => {
    const { parkBotDelivery } = await import("@/lib/db/bot-event-deliveries")
    const handler = jest.fn()
    await seedInstallation(handler)
    await enqueueBotDelivery({ envelope: envelope({ correlation: "boti_1::ci:42" }), now: NOW })
    // What `step.waitForEvent` records on the run's delivery when it opens.
    await getDb().botEventDeliveries.update("bdl_1", {
      runId: "run_bot_bdl_1",
      eventWait: { step: "ci", key: "boti_1::ci:42", deadline: NOW + 60_000 },
    })
    await parkBotDelivery("bdl_1", NOW + 20_000, NOW)
    await enqueueBotDelivery({
      envelope: envelope({
        eventId: "bev_2",
        deliveryId: "bdl_2",
        correlation: "boti_1::ci:42",
      }),
      now: NOW,
    })

    const attempts = await drainBotDeliveries({ owner: "host-a", now })

    expect(attempts.find((a) => a.deliveryId === "bdl_2")?.outcome).toEqual({
      status: "skipped",
      reason: "consumed_by_wait",
    })
    // The row survives, because the waiting run reads its envelope on re-entry.
    expect(await getDb().botEventDeliveries.get("bdl_2")).toMatchObject({
      consumedBy: { runId: "run_bot_bdl_1", step: "ci" },
    })
    expect(handler).not.toHaveBeenCalled()
  })

  it("queues a second reply behind an unread first one instead of spending both on one wait", async () => {
    const { parkBotDelivery } = await import("@/lib/db/bot-event-deliveries")
    const handler = jest.fn()
    await seedInstallation(handler)
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    await getDb().botEventDeliveries.update("bdl_1", {
      runId: "run_bot_bdl_1",
      eventWait: { step: "ci", key: "boti_1::ci:42", deadline: NOW + 60_000 },
    })
    await parkBotDelivery("bdl_1", NOW + 20_000, NOW)
    for (const id of ["2", "3"])
      await enqueueBotDelivery({
        envelope: envelope({
          eventId: `bev_${id}`,
          deliveryId: `bdl_${id}`,
          correlation: "boti_1::ci:42",
        }),
        now: NOW,
      })

    const attempts = await drainBotDeliveries({ owner: "host-a", now })

    expect(attempts.map((attempt) => [attempt.deliveryId, attempt.outcome])).toEqual([
      ["bdl_2", { status: "skipped", reason: "consumed_by_wait" }],
      ["bdl_3", { status: "skipped", reason: "held_for_wait" }],
    ])
    expect(await getDb().botEventDeliveries.get("bdl_3")).toMatchObject({
      status: "pending",
      attempts: 0,
    })
    expect(handler).not.toHaveBeenCalled()
  })

  it("runs a reply the open wait would refuse on its own, instead of swallowing it (B11)", async () => {
    const { parkBotDelivery } = await import("@/lib/db/bot-event-deliveries")
    const handler = jest.fn()
    await seedInstallation(handler)
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    await getDb().botEventDeliveries.update("bdl_1", {
      runId: "run_bot_bdl_1",
      eventWait: { step: "ci", key: "boti_1::ci:42", triggerId: "answer", deadline: NOW + 60_000 },
    })
    await parkBotDelivery("bdl_1", NOW + 20_000, NOW)
    // Same key, another trigger: the wait names `answer`, so this is not its reply.
    await enqueueBotDelivery({
      envelope: envelope({ eventId: "bev_2", deliveryId: "bdl_2", correlation: "boti_1::ci:42" }),
      now: NOW,
    })

    const attempts = await drainBotDeliveries({ owner: "host-a", now })

    expect(attempts.find((a) => a.deliveryId === "bdl_2")?.outcome.status).toBe("completed")
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it("bounds one pass, so one Bot cannot starve the others", async () => {
    await seedInstallation()
    for (let i = 0; i < 4; i++) {
      await enqueueBotDelivery({
        envelope: envelope({ eventId: `bev_${i}`, deliveryId: `bdl_${i}` }),
        now: NOW,
      })
    }

    expect(await drainBotDeliveries({ owner: "host-a", batch: 2, now })).toHaveLength(2)
  })

  it("hands the run the directory the caller resolved", async () => {
    const handler = jest.fn()
    await seedInstallation(handler)
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })

    await drainBotDeliveries({
      owner: "host-a",
      now,
      resolveCwd: () => "/repo",
    })
    expect(handler.mock.calls[0][0].cwd).toBe("/repo")
  })

  it("resolves a directory itself when the caller supplies none", async () => {
    // The bug this pins: both production call sites omitted `resolveCwd`, so
    // every agent-turn Bot refused before it started.
    const handler = jest.fn()
    await seedInstallation(handler)
    await updateBotInstallation("boti_1", {
      scope: { kind: "workspace", workspaceId: "proj_1" },
      now: NOW,
    })
    await getDb().projects.add({
      id: "proj_1",
      name: "Web",
      roots: [{ path: "/repos/web", isPrimary: true }],
      createdAt: NOW,
      updatedAt: NOW,
    } as never)
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })

    await drainBotDeliveries({ owner: "host-a", now })

    expect(handler.mock.calls[0][0].cwd).toBe("/repos/web")
  })
})

describe("startBotDeliveryRunner", () => {
  it("bounds overlapping passes and aborts an active handler on shutdown", async () => {
    let started!: () => void
    const ready = new Promise<void>((resolve) => {
      started = resolve
    })
    const handler = jest.fn(
      (ctx) =>
        new Promise((resolve) => {
          ctx.signal.addEventListener("abort", () => resolve({ summary: "stopped" }), {
            once: true,
          })
          started()
        })
    )
    await seedInstallation(handler)
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    await enqueueBotDelivery({
      envelope: envelope({ eventId: "second", deliveryId: "second" }),
      now: NOW,
    })
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    const handle = startBotDeliveryRunner({ owner: "host", intervalMs: 5, batch: 1, now })
    try {
      await jest.advanceTimersByTimeAsync(5)
      await ready
      await jest.advanceTimersByTimeAsync(20)
      expect(handler).toHaveBeenCalledTimes(1)
      handle.stop()
      await jest.advanceTimersByTimeAsync(20)
      expect(handler.mock.calls[0][0].signal.aborted).toBe(true)
      expect(handler).toHaveBeenCalledTimes(1)
    } finally {
      handle.stop()
      jest.useRealTimers()
    }
  })

  it("prunes settled deliveries hourly and survives a failed prune", async () => {
    // IndexedDB completes on real macrotasks, so observe pruning rather than
    // assuming that advancing a polling timer also finishes its transaction.
    let clock = NOW
    const prune = jest
      .spyOn(getDb().botEventDeliveries, "bulkDelete")
      .mockRejectedValueOnce(new Error("temporary storage failure"))
    await enqueueBotDelivery({ envelope: envelope(), now: NOW - 30 * 24 * 60 * 60_000 })
    await getDb().botEventDeliveries.update("bdl_1", {
      status: "succeeded",
      updatedAt: NOW - 30 * 24 * 60 * 60_000,
      settledAt: NOW - 30 * 24 * 60 * 60_000,
    })
    const handle = startBotDeliveryRunner({ owner: "host", intervalMs: 5, now: () => clock })
    try {
      clock += 60 * 60_000
      await waitFor(() => expect(prune).toHaveBeenCalledTimes(1))
      clock += 60 * 60_000
      await waitFor(() => expect(prune).toHaveBeenCalledTimes(2))
    } finally {
      handle.stop()
      prune.mockRestore()
    }
  })

  it("dispatches an event a stopped host left staged, on its first pass (B05)", async () => {
    const source = await import("@/lib/bot/sources/bot-run")
    const dispatch = jest.mocked(source.dispatchBotRunToBots)
    dispatch.mockClear()
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    await getDb().botEventDeliveries.update("bdl_1", {
      status: "succeeded",
      runId: "run_bot_bdl_1",
      settledAt: NOW,
      runPublication: { status: "completed", botId: "acme:digest", stagedAt: NOW },
    })
    const handle = startBotDeliveryRunner({ owner: "host", intervalMs: 5, now })
    try {
      await waitFor(() =>
        expect(dispatch).toHaveBeenCalledWith(
          expect.objectContaining({ runId: "run_bot_bdl_1", status: "completed" })
        )
      )
      await waitFor(async () =>
        expect((await getDb().botEventDeliveries.get("bdl_1"))?.runPublication).toBeUndefined()
      )
    } finally {
      handle.stop()
    }
  })

  it("stops cleanly and idempotently", () => {
    const handle = startBotDeliveryRunner({ owner: "host-a", intervalMs: 10_000, now })
    handle.stop()
    expect(() => handle.stop()).not.toThrow()
  })

  it("keeps looping after a pass throws", async () => {
    // A dead runner is a queue that silently stops draining, so a thrown pass
    // must not kill the loop.
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    const failing = jest.spyOn(getDb().botEventDeliveries, "where").mockImplementationOnce(() => {
      throw new Error("transient")
    })

    const handle = startBotDeliveryRunner({ owner: "host-a", intervalMs: 5, now })
    try {
      await jest.advanceTimersByTimeAsync(20)
      expect(failing).toHaveBeenCalled()
    } finally {
      handle.stop()
      jest.useRealTimers()
      failing.mockRestore()
    }
  })
})

describe("boot replay gate (ADR-0260 §4)", () => {
  // Fixture rows are received at NOW, long before this test process started,
  // so they are left over; `Date.now()` rows are new work.
  const HELD = { allowed: false, reason: "safeBoot" as const }
  afterEach(() => __resetTopicsForTesting())

  it("leaves work received before the start while held, and runs new work", async () => {
    const handler = jest.fn()
    await seedInstallation(handler)
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    const fresh = Date.now()
    await enqueueBotDelivery({
      envelope: envelope({ eventId: "fresh", deliveryId: "fresh" }),
      now: fresh,
    })
    publishTopic("recovery.boot", HELD)

    const held = await drainBotDeliveries({ owner: "host", now: Date.now })
    expect(held.map((attempt) => attempt.deliveryId)).toEqual(["fresh"])
    expect((await getDb().botEventDeliveries.get("bdl_1"))?.status).toBe("pending")

    publishTopic("recovery.boot", { allowed: true })
    const released = await drainBotDeliveries({ owner: "host", now: Date.now })
    expect(released.map((attempt) => attempt.deliveryId)).toEqual(["bdl_1"])
  })

  it("reclaims this host's abandoned attempts only once the gate opens", async () => {
    await seedInstallation()
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    await getDb().botEventDeliveries.update("bdl_1", {
      status: "running",
      leaseOwner: "host",
      leaseExpiresAt: NOW + 60_000,
      attempts: 1,
    })
    publishTopic("recovery.boot", HELD)

    await expect(recoverStaleBotAttempts({ owner: "host", now: NOW })).resolves.toBe(0)
    await waitFor(() =>
      expect(readTopic("recovery.bootReplayHolds")?.["bot-stale-delivery"]).toBe(1)
    )
    expect((await getDb().botEventDeliveries.get("bdl_1"))?.status).toBe("running")

    publishTopic("recovery.boot", { allowed: true })
    await waitFor(async () =>
      expect((await getDb().botEventDeliveries.get("bdl_1"))?.status).not.toBe("running")
    )
    expect(readTopic("recovery.bootReplayHolds")).toEqual({})
  })

  it("flushes an event staged before the start as soon as the gate opens", async () => {
    const source = await import("@/lib/bot/sources/bot-run")
    const dispatch = jest.mocked(source.dispatchBotRunToBots)
    dispatch.mockClear()
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    await getDb().botEventDeliveries.update("bdl_1", {
      status: "succeeded",
      runId: "run_bot_bdl_1",
      settledAt: NOW,
      runPublication: { status: "completed", botId: "acme:digest", stagedAt: NOW },
    })
    publishTopic("recovery.boot", HELD)
    const handle = startBotDeliveryRunner({ owner: "host", intervalMs: 5, now })
    try {
      await waitFor(() =>
        expect(readTopic("recovery.bootReplayHolds")?.["bot-first-flush"]).toBe(1)
      )
      // Several ticks pass; the held event stays staged.
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(dispatch).not.toHaveBeenCalled()

      publishTopic("recovery.boot", { allowed: true })
      await waitFor(() =>
        expect(dispatch).toHaveBeenCalledWith(
          expect.objectContaining({ runId: "run_bot_bdl_1", status: "completed" })
        )
      )
    } finally {
      handle.stop()
    }
  })
})

describe("delivery heartbeat resilience", () => {
  it("lets a paused active attempt finish (ADR-0174)", async () => {
    let started!: () => void
    let finishRun!: () => void
    const ready = new Promise<void>((resolve) => (started = resolve))
    const done = new Promise<void>((resolve) => (finishRun = resolve))
    await seedInstallation(
      jest.fn(async (ctx) => {
        started()
        await Promise.race([
          done,
          new Promise<void>((resolve) =>
            ctx.signal.addEventListener("abort", () => resolve(), { once: true })
          ),
        ])
        return { summary: "ok" }
      })
    )
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    let clock = NOW
    try {
      const pass = drainBotDeliveries({ owner: "host", now: () => clock })
      await ready
      // Pausing the installation must NOT abort the active attempt.
      await getDb().botInstallations.update("boti_1", { paused: true })
      clock += 30_000
      await jest.advanceTimersByTimeAsync(30_000)
      expect((await getDb().botEventDeliveries.get("bdl_1"))?.leaseExpiresAt).toBe(clock + 120_000)
      finishRun()
      expect((await pass)[0].outcome.status).toBe("completed")
    } finally {
      jest.useRealTimers()
    }
  })

  it("cancels without extending lease on disable and survives a transient heartbeat read error", async () => {
    let started!: () => void
    const ready = new Promise<void>((resolve) => (started = resolve))
    await seedInstallation(
      jest.fn(
        (ctx) =>
          new Promise((resolve) => {
            ctx.signal.addEventListener("abort", () => resolve({ summary: "stopped" }), {
              once: true,
            })
            started()
          })
      )
    )
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    const db = getDb()
    const getInstSpy = jest.spyOn(db.botInstallations, "get")
    const putDeliverySpy = jest.spyOn(db.botEventDeliveries, "put")
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    let clock = NOW
    try {
      const pass = drainBotDeliveries({ owner: "host", now: () => clock })
      await ready

      // One transient Dexie read failure must not abort the active run.
      getInstSpy.mockRejectedValueOnce(new Error("transient read failure"))
      clock += 30_000
      await jest.advanceTimersByTimeAsync(30_000)
      expect((await db.botEventDeliveries.get("bdl_1"))?.status).toBe("running")

      // Disabling the installation aborts immediately without renewing the lease.
      putDeliverySpy.mockClear()
      await db.botInstallations.update("boti_1", { status: "disabled" })
      clock += 30_000
      await jest.advanceTimersByTimeAsync(30_000)
      expect((await pass)[0].outcome.status).toBe("cancelled")
      const renewedWrite = putDeliverySpy.mock.calls.some(
        ([row]) =>
          row &&
          typeof row === "object" &&
          (row as { leaseExpiresAt?: number }).leaseExpiresAt === clock + 120_000
      )
      expect(renewedWrite).toBe(false)
    } finally {
      putDeliverySpy.mockRestore()
      getInstSpy.mockRestore()
      jest.useRealTimers()
    }
  })

  it("cancels immediately when a local Bot definition is deleted (no 60s plugin reload grace)", async () => {
    const { createBotDefinition } = await import("@/lib/db/bot-definitions")
    const def = await createBotDefinition({
      name: "Local Bot",
      executor: "agent-turn",
      prompt: "hello",
      character: "char-1",
      triggers: [{ id: "manual", kind: "manual" }],
    })
    await getDb().botInstallations.put({
      id: "boti_local",
      definitionId: def.id,
      definitionSource: "local",
      pinnedVersion: def.version,
      scope: { kind: "workspace", workspaceId: "ws_1" },
      status: "enabled",
      credentialBindings: {},
      config: {},
      createdAt: NOW,
      updatedAt: NOW,
    })
    let started!: () => void
    const ready = new Promise<void>((resolve) => (started = resolve))
    const { BOT_EXECUTORS } = await import("./executors")
    const orig = BOT_EXECUTORS["agent-turn"]
    BOT_EXECUTORS["agent-turn"] = jest.fn(
      (ctx) =>
        new Promise((resolve) => {
          ctx.signal.addEventListener("abort", () => resolve({ summary: "stopped" }), {
            once: true,
          })
          started()
        })
    )
    await enqueueBotDelivery({
      envelope: envelope({
        deliveryId: "bdl_local",
        installationId: "boti_local",
        triggerId: "manual",
      }),
      now: NOW,
    })
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    let clock = NOW
    try {
      const pass = drainBotDeliveries({
        owner: "host",
        now: () => clock,
        resolveCwd: () => "/repo",
      })
      await ready
      await getDb().botDefinitions.delete(def.id)
      clock += 30_000
      await jest.advanceTimersByTimeAsync(30_000)
      expect((await pass)[0].outcome.status).toBe("cancelled")
    } finally {
      BOT_EXECUTORS["agent-turn"] = orig
      jest.useRealTimers()
    }
  })

  it("tolerates a transient plugin reload miss and cancels only after the grace window", async () => {
    let started!: () => void
    const ready = new Promise<void>((resolve) => (started = resolve))
    const handler = jest.fn(
      (ctx: { signal: AbortSignal }) =>
        new Promise<void>((resolve) => {
          ctx.signal.addEventListener("abort", () => resolve(), { once: true })
          started()
        })
    )
    await seedInstallation(handler)
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    let clock = NOW
    try {
      const pass = drainBotDeliveries({ owner: "host", now: () => clock })
      await ready

      // Simulate transient plugin reload: unregister before first 30s tick.
      const { unregisterBotsByPlugin } = await import("@/lib/plugin/registries/bot-registry")
      unregisterBotsByPlugin("acme")
      clock += 30_000
      await jest.advanceTimersByTimeAsync(30_000)
      // Still alive inside the 60s reload grace window.
      expect((await getDb().botEventDeliveries.get("bdl_1"))?.status).toBe("running")

      // Still unregistered 60s after first miss -> cancelled without extending lease.
      clock += 60_000
      await jest.advanceTimersByTimeAsync(60_000)
      expect((await pass)[0].outcome.status).toBe("cancelled")
    } finally {
      jest.useRealTimers()
    }
  })
})
