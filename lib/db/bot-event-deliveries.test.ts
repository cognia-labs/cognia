/** @jest-environment jsdom */

import "fake-indexeddb/auto"

import type { BotEventEnvelopeV1 } from "@cognia/plugin-contract/types/bot/event"

import {
  BOT_DELIVERY_LEASE_MS,
  BOT_DELIVERY_RETENTION_MS,
  botCorrelationKey,
  botDeliveryRange,
  botDeliveryDedupKey,
  claimBotDelivery,
  completeBotDelivery,
  countActiveBotDeliveriesForKey,
  countLeftOverBotDeliveries,
  countRunningBotDeliveriesForInstallation,
  dismissBotDelivery,
  enqueueBotDelivery,
  failBotDelivery,
  handBotReplyToWaitingRun,
  openBotEventWait,
  isTerminalBotDelivery,
  listBotDeliveries,
  listDueBotDeliveries,
  markBotDeliveryRunning,
  parkBotDelivery,
  pruneSettledBotDeliveries,
  recoverAbandonedBotDelivery,
  recoverStaleBotDeliveries,
  renewBotDeliveryLease,
  replayBotDelivery,
  takeBotEventReply,
  wakeParkedBotDelivery,
  type BotDeadletterSettler,
} from "./bot-event-deliveries"
import {
  BOT_RUN_RESULT_STEP,
  completeBotRunStep,
  getBotRunStep,
  listBotRunSteps,
  putBotRunResult,
} from "./bot-run-steps"
import { __resetDbForTesting, getDb } from "./schema"
import { __resetTopicsForTesting, publishTopic } from "@/lib/runtime/topics"

const NOW = 1_700_000_000_000

/** A recovery settler that leaves the row as the queue derived it. */
const keep: BotDeadletterSettler = async (row) => row

function envelope(overrides: Partial<BotEventEnvelopeV1> = {}): BotEventEnvelopeV1 {
  return {
    eventId: "evt_1",
    deliveryId: "del_1",
    source: "integration",
    type: "pull_request.opened",
    installationId: "boti_1",
    triggerId: "opened",
    occurredAt: NOW,
    receivedAt: NOW,
    payload: { number: 42 },
    provenance: { selfProduced: false, depth: 0 },
    ...overrides,
  }
}

describe("botDeliveryDedupKey", () => {
  it("scopes the key to the installation, not the event", () => {
    // The same event legitimately fans out to several installations, and a
    // global key would let the first recipient swallow everyone else's copy.
    expect(botDeliveryDedupKey("boti_1", "evt_1", "opened")).not.toBe(
      botDeliveryDedupKey("boti_2", "evt_1", "opened")
    )
  })

  it("keeps one event's triggers apart", () => {
    expect(botDeliveryDedupKey("boti_1", "evt_1", "opened")).not.toBe(
      botDeliveryDedupKey("boti_1", "evt_1", "another")
    )
  })
})

describe("isTerminalBotDelivery", () => {
  it("counts dismissed as finished and failed as not", () => {
    expect(isTerminalBotDelivery("succeeded")).toBe(true)
    expect(isTerminalBotDelivery("deadletter")).toBe(true)
    expect(isTerminalBotDelivery("dismissed")).toBe(true)
    // `failed` is a retry state, so a runner may still pick it up.
    expect(isTerminalBotDelivery("failed")).toBe(false)
    expect(isTerminalBotDelivery("pending")).toBe(false)
  })
})

describe("botEventDeliveries", () => {
  beforeEach(async () => {
    __resetDbForTesting()
    await getDb().botEventDeliveries.clear()
  }, 15_000)

  it("rolls back new admission when in-memory readiness is revoked at insertion", async () => {
    await expect(
      enqueueBotDelivery({
        envelope: envelope(),
        assertReady: () => {
          throw new Error("registration revoked")
        },
      })
    ).rejects.toThrow("registration revoked")
    expect(await getDb().botEventDeliveries.count()).toBe(0)
  })

  it("indexes new deliveries after the first query without reading installation history again", async () => {
    const db = getDb()
    const scope = { resourceId: "issue#2:comment:7" }
    const table = db.botEventDeliveries
    await botDeliveryRange(db, "install", scope)
    const first = await enqueueBotDelivery({
      envelope: envelope({
        installationId: "install",
        resource: { id: scope.resourceId, kind: "comment" },
      }),
    })
    const reads = jest.spyOn(table, "where")
    try {
      const range = await botDeliveryRange(db, "install", scope)
      expect(await range.primaryKeys()).toEqual([first.id])
      expect(reads).not.toHaveBeenCalledWith("installationId")
    } finally {
      reads.mockRestore()
    }
  })

  it("returns an existing receipt without requiring its registration to remain active", async () => {
    const original = await enqueueBotDelivery({ envelope: envelope() })
    const assertReady = jest.fn(() => {
      throw new Error("registration revoked")
    })
    expect((await enqueueBotDelivery({ envelope: envelope(), assertReady })).id).toBe(original.id)
    expect(assertReady).not.toHaveBeenCalled()
  })

  it("does not age paused accepted work out and grants it a fresh window on resume", async () => {
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    await getDb().botInstallations.put({ id: "boti_1", status: "enabled", paused: true } as never)
    await pruneSettledBotDeliveries(NOW + BOT_DELIVERY_RETENTION_MS * 2)
    expect((await getDb().botEventDeliveries.get("del_1"))?.status).toBe("pending")
    const { setBotInstallationPaused } = await import("./bot-installations")
    await setBotInstallationPaused("boti_1", false)
    await pruneSettledBotDeliveries(NOW + BOT_DELIVERY_RETENTION_MS * 2)
    expect((await getDb().botEventDeliveries.get("del_1"))?.status).toBe("pending")
  })

  it("retains paused work, fences intake and claims, and does not starve other installations", async () => {
    const db = getDb()
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    await db.botInstallations.put({ id: "boti_1", status: "enabled", paused: true } as never)
    expect(await claimBotDelivery("del_1", "host", NOW)).toBeUndefined()
    await expect(
      enqueueBotDelivery({ envelope: envelope({ eventId: "late", deliveryId: "late" }), now: NOW })
    ).rejects.toMatchObject({ code: "bot_intake_paused" })
    await enqueueBotDelivery({
      envelope: envelope({ installationId: "other", eventId: "other", deliveryId: "other" }),
      now: NOW,
    })
    expect((await listDueBotDeliveries(1, NOW, true)).map((row) => row.id)).toEqual(["other"])
    expect((await db.botEventDeliveries.get("del_1"))?.status).toBe("pending")
    await db.botInstallations.update("boti_1", { paused: false } as never)
    expect(await claimBotDelivery("del_1", "host", NOW)).toBeDefined()
  })

  it("does not revive cancelled work through late start, completion, failure, park or replay", async () => {
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    await claimBotDelivery("del_1", "host", NOW)
    await dismissBotDelivery("del_1", "cancelled", NOW + 1)
    await markBotDeliveryRunning("del_1", "run", NOW + 2)
    await completeBotDelivery("del_1", NOW + 2)
    await failBotDelivery("del_1", new Error("late"), NOW + 2)
    await parkBotDelivery("del_1", NOW + 100, NOW + 2)
    expect(await replayBotDelivery("del_1", NOW + 2)).toBeUndefined()
    expect((await getDb().botEventDeliveries.get("del_1"))?.status).toBe("dismissed")
  })

  it("keeps unrelated resources and accounts even with a shared serialization key", async () => {
    for (const [id, resource, account] of [
      ["one", "42", "a"],
      ["two", "43", "a"],
      ["three", "42", "b"],
    ]) {
      await enqueueBotDelivery({
        envelope: envelope({
          eventId: id,
          deliveryId: id,
          resource: { kind: "incident", id: resource },
          binding: { integrationAccountId: account },
        }),
        concurrencyKey: "serial",
        coalesce: "latest",
        notBefore: NOW + 5000,
        now: NOW,
      })
    }
    expect((await listDueBotDeliveries(10, NOW + 6000)).map((row) => row.id).sort()).toEqual([
      "one",
      "three",
      "two",
    ])
  })

  it("does not let a delayed older dispatch supersede the newer arrival", async () => {
    const enqueue = (id: string, at: number) =>
      enqueueBotDelivery({
        envelope: envelope({ eventId: id, deliveryId: id }),
        concurrencyKey: "same",
        coalesce: "latest",
        notBefore: at + 5000,
        now: at,
      })
    await enqueue("newer", NOW + 2)
    expect((await enqueue("older", NOW + 1)).status).toBe("dismissed")
    expect((await listDueBotDeliveries(10, NOW + 6000)).map((row) => row.id)).toEqual(["newer"])
  })

  describe("latest follows the order the source accepted the events", () => {
    const enqueue = (id: string, acceptedAt: number, handedOverAt: number, windowMs = 50) =>
      enqueueBotDelivery({
        envelope: envelope({ eventId: id, deliveryId: id, receivedAt: acceptedAt }),
        concurrencyKey: "same",
        coalesce: "latest",
        notBefore: handedOverAt + windowMs,
        now: handedOverAt,
      })
    const statusOf = async (id: string) => (await getDb().botEventDeliveries.get(id))?.status

    it("keeps the newest event when an older one is handed over after it", async () => {
      await enqueue("newer", NOW + 10, NOW + 100)
      expect((await enqueue("older", NOW, NOW + 101)).status).toBe("dismissed")
      expect(await statusOf("newer")).toBe("pending")
      // The same event delivered twice changes nothing either.
      await enqueue("older", NOW, NOW + 102)
      await enqueue("newer", NOW + 10, NOW + 103)
      expect([await statusOf("newer"), await statusOf("older")]).toEqual(["pending", "dismissed"])
    })

    it("does not run an older event of a burst whose newest already ran", async () => {
      await enqueue("newer", NOW + 10, NOW + 100)
      await getDb().botEventDeliveries.update("newer", {
        status: "succeeded",
        settledAt: NOW + 160,
      })
      expect(await enqueue("older", NOW, NOW + 500)).toMatchObject({
        status: "dismissed",
        lastError: "Superseded by a newer event in the debounce window",
      })
    })

    it("still runs a late event that no newer one followed within the window", async () => {
      await enqueue("newer", NOW + 90, NOW + 100)
      await getDb().botEventDeliveries.update("newer", {
        status: "succeeded",
        settledAt: NOW + 160,
      })
      expect((await enqueue("older", NOW, NOW + 500)).status).toBe("pending")
    })
  })

  it("coalesces latest events atomically within the same resource debounce window", async () => {
    const enqueue = (n: number, overrides: Partial<BotEventEnvelopeV1> = {}) =>
      enqueueBotDelivery({
        envelope: envelope({
          eventId: `latest_${n}`,
          deliveryId: `latest_${n}`,
          resource: { kind: "incident", id: "42" },
          ...overrides,
        }),
        coalesce: "latest",
        notBefore: NOW + 5000 + n,
        now: NOW + n,
      })
    await Promise.all([enqueue(1), enqueue(2), enqueue(3)])
    const rows = await getDb().botEventDeliveries.toArray()
    expect(rows.filter((row) => row.status === "pending").map((row) => row.id)).toEqual([
      "latest_3",
    ])
    expect(rows.filter((row) => row.status === "dismissed")).toHaveLength(2)
    await enqueue(1)
    expect((await listDueBotDeliveries(10, NOW + 6000)).map((row) => row.id)).toEqual(["latest_3"])
    await enqueue(4, { resource: { kind: "incident", id: "other" } })
    await enqueue(5, { triggerId: "another" })
    expect((await listDueBotDeliveries(10, NOW + 6000)).map((row) => row.id).sort()).toEqual([
      "latest_3",
      "latest_4",
      "latest_5",
    ])
  })

  it("does not coalesce all-policy, started, retried, mirrored or closed-window deliveries", async () => {
    for (const [n, patch] of [
      [1, { coalesce: "all" }],
      [2, { status: "running", runId: "run" }],
      [3, { status: "parked" }],
      [4, { attempts: 1 }],
      [5, { syncedFromHost: true }],
      [6, { notBefore: NOW - 1 }],
    ] as const) {
      const row = await enqueueBotDelivery({
        envelope: envelope({ eventId: `keep_${n}`, deliveryId: `keep_${n}` }),
        concurrencyKey: "shared",
        coalesce: "latest",
        notBefore: NOW + 5000,
        now: NOW,
      })
      await getDb().botEventDeliveries.update(row.id, patch)
    }
    await enqueueBotDelivery({
      envelope: envelope({ eventId: "new", deliveryId: "new" }),
      concurrencyKey: "shared",
      coalesce: "latest",
      notBefore: NOW + 6000,
      now: NOW + 1,
    })
    expect(
      (await getDb().botEventDeliveries.toArray()).filter((row) => row.status === "dismissed")
    ).toHaveLength(0)
  })

  it("enqueues a pending delivery carrying its whole envelope", async () => {
    const row = await enqueueBotDelivery({ envelope: envelope(), now: NOW })

    expect(row.id).toBe("del_1")
    expect(row.status).toBe("pending")
    expect(row.attempts).toBe(0)
    expect(row.nextAttemptAt).toBe(NOW)
    // The envelope rides along so the delivery is independently replayable.
    expect(row.envelope.payload).toEqual({ number: 42 })
  })

  it("is enqueue-once for the same event and installation", async () => {
    const first = await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    const second = await enqueueBotDelivery({
      envelope: envelope({ deliveryId: "del_2" }),
      now: NOW + 1,
    })

    expect(second.id).toBe(first.id)
    expect(await getDb().botEventDeliveries.count()).toBe(1)
  })

  it("admits an armed-trigger delivery only while the installation is enabled and the trigger armed (B07)", async () => {
    const db = getDb()
    const opened = { id: "opened" }
    await db.botInstallations.put({ id: "boti_1", status: "enabled" } as never)
    await db.botInstallations.update("boti_1", { triggerOverrides: { opened: false } } as never)
    await expect(
      enqueueBotDelivery({ envelope: envelope(), now: NOW, armedTrigger: opened })
    ).rejects.toMatchObject({ reason: "disarmed" })

    await db.botInstallations.put({ id: "boti_1", status: "disabled" } as never)
    await expect(
      enqueueBotDelivery({ envelope: envelope(), now: NOW, armedTrigger: opened })
    ).rejects.toMatchObject({ reason: "disabled" })
    // A trigger shipped off by default is disarmed until someone arms it.
    await db.botInstallations.put({ id: "boti_1", status: "enabled" } as never)
    await expect(
      enqueueBotDelivery({
        envelope: envelope(),
        now: NOW,
        armedTrigger: { id: "opened", enabledByDefault: false },
      })
    ).rejects.toMatchObject({ reason: "disarmed" })
    expect(await db.botEventDeliveries.count()).toBe(0)

    await enqueueBotDelivery({ envelope: envelope(), now: NOW, armedTrigger: opened })
    expect(await db.botEventDeliveries.count()).toBe(1)
  })

  it("fans the same event out to two installations", async () => {
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    await enqueueBotDelivery({
      envelope: envelope({ deliveryId: "del_2", installationId: "boti_2" }),
      now: NOW,
    })

    expect(await getDb().botEventDeliveries.count()).toBe(2)
  })

  it("holds a debounced delivery until its notBefore", async () => {
    const row = await enqueueBotDelivery({
      envelope: envelope(),
      notBefore: NOW + 5_000,
      now: NOW,
    })

    expect(row.nextAttemptAt).toBe(NOW + 5_000)
    expect(await listDueBotDeliveries(10, NOW)).toEqual([])
    expect((await listDueBotDeliveries(10, NOW + 5_000)).map((r) => r.id)).toEqual(["del_1"])
  })

  it("applies runnable batch limits after selecting distinct unblocked keys", async () => {
    for (let index = 0; index < 6; index++) {
      await enqueueBotDelivery({
        envelope: envelope({ eventId: `evt_${index}`, deliveryId: `del_${index}` }),
        concurrencyKey: index < 5 ? "busy" : "monitor",
        now: NOW + index,
      })
    }
    expect((await listDueBotDeliveries(2, NOW + 10, true)).map((row) => row.id)).toEqual([
      "del_0",
      "del_5",
    ])
    await claimBotDelivery("del_0", "runner", NOW + 10)
    expect((await listDueBotDeliveries(2, NOW + 10, true)).map((row) => row.id)).toEqual(["del_5"])
    await parkBotDelivery("del_0", NOW + 10, NOW + 10)
    expect((await listDueBotDeliveries(2, NOW + 10, true)).map((row) => row.id)).toEqual([
      "del_5",
      "del_0",
    ])
  })

  it("claims a due delivery and refuses a second claimant while the lease lives", async () => {
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })

    const claimed = await claimBotDelivery("del_1", "runner-a", NOW)
    expect(claimed?.leaseOwner).toBe("runner-a")
    expect(claimed?.leaseExpiresAt).toBe(NOW + BOT_DELIVERY_LEASE_MS)

    expect(await claimBotDelivery("del_1", "runner-b", NOW + 1)).toBeUndefined()
  })

  it("rejects same-owner reclaims while the lease is live to prevent overlapping passes", async () => {
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    await claimBotDelivery("del_1", "runner-a", NOW)
    expect(await claimBotDelivery("del_1", "runner-a", NOW + 1)).toBeUndefined()
  })

  it("treats an expired lease as due again", async () => {
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    await claimBotDelivery("del_1", "runner-a", NOW)

    const after = NOW + BOT_DELIVERY_LEASE_MS + 1
    // The runner that held it is gone. Leaving it leased forever is the
    // difference between a crash costing one retry and costing the event.
    expect((await listDueBotDeliveries(10, after)).map((r) => r.id)).toEqual(["del_1"])
    expect(await claimBotDelivery("del_1", "runner-b", after)).toBeDefined()
  })

  it("renews only for the owner that holds the lease", async () => {
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    await claimBotDelivery("del_1", "runner-a", NOW)

    expect(await renewBotDeliveryLease("del_1", "runner-b", NOW + 1)).toBe(false)
    expect(await renewBotDeliveryLease("del_1", "runner-a", NOW + 1)).toBe(true)
  })

  it("attaches the run it started, then settles and clears the lease", async () => {
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    await claimBotDelivery("del_1", "runner-a", NOW)
    await markBotDeliveryRunning("del_1", "run_9", NOW + 1)
    await completeBotDelivery("del_1", NOW + 2)

    const row = await getDb().botEventDeliveries.get("del_1")
    expect(row?.status).toBe("succeeded")
    expect(row?.runId).toBe("run_9")
    expect(row?.settledAt).toBe(NOW + 2)
    expect("leaseOwner" in (row ?? {})).toBe(false)
  })

  it("backs off a retryable failure and keeps the delivery pending", async () => {
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    const next = await failBotDelivery("del_1", new Error("upstream 500"), NOW, () => 0)

    expect(next?.status).toBe("pending")
    expect(next?.attempts).toBe(1)
    expect(next?.nextAttemptAt).toBeGreaterThan(NOW)
    expect(next?.lastError).toContain("upstream 500")
  })

  it("dead-letters an error that will always fail, rather than burning attempts", async () => {
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    const next = await failBotDelivery("del_1", new Error("403 forbidden"), NOW)

    expect(next?.status).toBe("deadletter")
    expect(next?.settledAt).toBe(NOW)
  })

  it("dead-letters once the attempt budget is spent", async () => {
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    let last
    for (let i = 0; i < 5; i++) {
      last = await failBotDelivery("del_1", new Error("upstream 500"), NOW, () => 0)
    }
    expect(last?.status).toBe("deadletter")
  })

  it("honors the trigger's snapshotted retry budget, dead-lettering after it", async () => {
    await enqueueBotDelivery({
      envelope: envelope(),
      retry: { maxAttempts: 2 },
      now: NOW,
    })

    const first = await failBotDelivery("del_1", new Error("upstream 500"), NOW, () => 0)
    expect(first?.status).toBe("pending")

    const second = await failBotDelivery("del_1", new Error("upstream 500"), NOW, () => 0)
    expect(second?.status).toBe("deadletter")
    expect(second?.attempts).toBe(2)
  })

  it("stores the retry snapshot on the row so the decision needs no definition", async () => {
    await enqueueBotDelivery({
      envelope: envelope(),
      retry: { maxAttempts: 1, baseDelayMs: 90_000 },
      now: NOW,
    })

    const row = await getDb().botEventDeliveries.get("del_1")
    expect(row?.retry).toEqual({ maxAttempts: 1, baseDelayMs: 90_000 })

    // maxAttempts 1: the first failure is already the whole budget.
    const next = await failBotDelivery("del_1", new Error("upstream 500"), NOW, () => 0)
    expect(next?.status).toBe("deadletter")
  })

  it("lets the snapshot raise the retry delay above the host floor", async () => {
    await enqueueBotDelivery({
      envelope: envelope(),
      retry: { baseDelayMs: 30_000 },
      now: NOW,
    })
    const next = await failBotDelivery("del_1", new Error("upstream 500"), NOW, () => 0)
    expect(next?.status).toBe("pending")
    expect(next?.nextAttemptAt).toBeGreaterThanOrEqual(NOW + 30_000)
  })

  it("keeps a dismissal apart from a failure", async () => {
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    await dismissBotDelivery("del_1", "superseded by a later edit", NOW + 1)

    const row = await getDb().botEventDeliveries.get("del_1")
    // A coalesced burst is not a broken queue.
    expect(row?.status).toBe("dismissed")
    expect(row?.lastError).toBe("superseded by a later edit")
  })

  it("replays a dead letter back to a clean pending row", async () => {
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    await failBotDelivery("del_1", new Error("403 forbidden"), NOW)

    const replayed = await replayBotDelivery("del_1", NOW + 10)
    expect(replayed?.status).toBe("pending")
    expect(replayed?.attempts).toBe(0)
    expect("settledAt" in (replayed ?? {})).toBe(false)
    expect("lastError" in (replayed ?? {})).toBe(false)
  })

  it("counts only genuinely in-flight deliveries for a concurrency key", async () => {
    await enqueueBotDelivery({ envelope: envelope(), concurrencyKey: "repo#1", now: NOW })
    await enqueueBotDelivery({
      envelope: envelope({ eventId: "evt_2", deliveryId: "del_2" }),
      concurrencyKey: "repo#1",
      now: NOW,
    })

    expect(await countActiveBotDeliveriesForKey("repo#1", NOW)).toBe(0)

    await claimBotDelivery("del_1", "runner-a", NOW)
    expect(await countActiveBotDeliveriesForKey("repo#1", NOW)).toBe(1)

    // An expired lease is not in flight, or one crashed runner would block the
    // key forever.
    expect(await countActiveBotDeliveriesForKey("repo#1", NOW + BOT_DELIVERY_LEASE_MS + 1)).toBe(0)
  })

  it("lists by installation and status, newest first", async () => {
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    await enqueueBotDelivery({
      envelope: envelope({ eventId: "evt_2", deliveryId: "del_2" }),
      now: NOW + 1,
    })
    await enqueueBotDelivery({
      envelope: envelope({ eventId: "evt_3", deliveryId: "del_3", installationId: "boti_2" }),
      now: NOW + 2,
    })

    expect((await listBotDeliveries({ installationId: "boti_1" })).map((r) => r.id)).toEqual([
      "del_2",
      "del_1",
    ])
    await completeBotDelivery("del_1", NOW + 3)
    expect((await listBotDeliveries({ status: "succeeded" })).map((r) => r.id)).toEqual(["del_1"])
  })

  it("prunes settled rows past the retention window and leaves live ones", async () => {
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    await enqueueBotDelivery({
      envelope: envelope({ eventId: "evt_2", deliveryId: "del_2" }),
      now: NOW,
    })
    await completeBotDelivery("del_1", NOW)

    expect(await pruneSettledBotDeliveries(NOW + 1)).toBe(0)
    expect(await pruneSettledBotDeliveries(NOW + BOT_DELIVERY_RETENTION_MS + 1)).toBe(1)
    expect((await getDb().botEventDeliveries.toArray()).map((r) => r.id)).toEqual(["del_2"])
  })

  it("tombstones the pruned deliveries for paired clients and none of the retained ones", async () => {
    await getDb().syncTombstones.clear()
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    await enqueueBotDelivery({
      envelope: envelope({ eventId: "evt_2", deliveryId: "del_2" }),
      now: NOW,
    })
    await enqueueBotDelivery({
      envelope: envelope({ eventId: "evt_3", deliveryId: "del_3" }),
      now: NOW,
    })
    await completeBotDelivery("del_1", NOW)
    await dismissBotDelivery("del_3", "not needed", NOW)

    // Nothing is past the window yet, so nothing is tombstoned.
    expect(await pruneSettledBotDeliveries(NOW + 1)).toBe(0)
    expect(await getDb().syncTombstones.where("table").equals("botEventDeliveries").count()).toBe(0)

    const pruneAt = NOW + BOT_DELIVERY_RETENTION_MS + 1
    expect(await pruneSettledBotDeliveries(pruneAt)).toBe(2)

    const tombs = await getDb().syncTombstones.where("table").equals("botEventDeliveries").toArray()
    expect(tombs.map((t) => t.id).sort()).toEqual(["del_1", "del_3"])
    // The prune's clock is where the stamp starts; it still passes every row.
    expect(tombs.every((t) => t.deletedAt >= pruneAt)).toBe(true)
  })

  it("drops a pruned delivery's run checkpoints with it and keeps a live run's (B21)", async () => {
    const steps = getDb().botRunSteps
    await steps.clear()
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    await enqueueBotDelivery({
      envelope: envelope({ eventId: "evt_2", deliveryId: "del_2" }),
      now: NOW,
    })
    await markBotDeliveryRunning("del_1", "run_bot_del_1", NOW)
    await completeBotDelivery("del_1", NOW)
    await markBotDeliveryRunning("del_2", "run_bot_del_2", NOW)
    await putBotRunResult("run_bot_del_1", { output: "done" }, NOW)
    await completeBotRunStep("run_bot_del_1", "fetch", ["item"], NOW)
    await completeBotRunStep("run_bot_del_2", "fetch", ["item"], NOW)

    expect(await pruneSettledBotDeliveries(NOW + BOT_DELIVERY_RETENTION_MS + 1)).toBe(1)
    expect(await listBotRunSteps("run_bot_del_1")).toEqual([])
    expect((await listBotRunSteps("run_bot_del_2")).map((step) => step.name)).toEqual(["fetch"])
    expect(await getBotRunStep("run_bot_del_1", BOT_RUN_RESULT_STEP)).toBeUndefined()
  })
})

/**
 * A host that stops mid-attempt used to leave the delivery `running` forever:
 * nothing listed it, nothing pruned it, and it counted against its own
 * concurrency key, so that key was retired along with it.
 */
describe("botEventDeliveries recovery after a host stops mid-attempt", () => {
  const AFTER_LEASE = NOW + BOT_DELIVERY_LEASE_MS + 1

  beforeEach(async () => {
    __resetDbForTesting()
    await getDb().botEventDeliveries.clear()
  }, 15_000)

  async function abandonedRunningDelivery(concurrencyKey?: string) {
    await enqueueBotDelivery({
      envelope: envelope(),
      now: NOW,
      ...(concurrencyKey ? { concurrencyKey } : {}),
    })
    await claimBotDelivery("del_1", "runner-a", NOW)
    await markBotDeliveryRunning("del_1", "run_bot_del_1", NOW)
  }

  it("makes a running delivery due again once its lease expires", async () => {
    await abandonedRunningDelivery()

    expect(await listDueBotDeliveries(10, NOW)).toEqual([])
    expect((await listDueBotDeliveries(10, AFTER_LEASE)).map((r) => r.id)).toEqual(["del_1"])
  })

  it("frees the concurrency key a crashed running delivery held", async () => {
    await abandonedRunningDelivery("repo#1")

    expect(await countActiveBotDeliveriesForKey("repo#1", NOW)).toBe(1)
    expect(await countActiveBotDeliveriesForKey("repo#1", AFTER_LEASE)).toBe(0)
  })

  it("charges one attempt and backs the delivery off rather than re-running it", async () => {
    await abandonedRunningDelivery()

    expect(await recoverAbandonedBotDelivery("del_1", keep, AFTER_LEASE, () => 0)).toBe("recovered")

    const row = await getDb().botEventDeliveries.get("del_1")
    expect(row?.status).toBe("pending")
    expect(row?.attempts).toBe(1)
    expect(row?.nextAttemptAt).toBeGreaterThan(AFTER_LEASE)
    expect(row?.lastError).toContain("interrupted")
    expect("leaseOwner" in (row ?? {})).toBe(false)
  })

  it("leaves a delivery that is not abandoned alone", async () => {
    await abandonedRunningDelivery()
    expect(await recoverAbandonedBotDelivery("del_1", keep, NOW)).toBeNull()
    expect((await getDb().botEventDeliveries.get("del_1"))?.status).toBe("running")
  })

  it("dead-letters a delivery that keeps killing whatever runs it", async () => {
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })

    let outcome: string | null = null
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const at = NOW + (attempt + 1) * (BOT_DELIVERY_LEASE_MS + 1)
      await claimBotDelivery("del_1", "runner-a", at)
      await markBotDeliveryRunning("del_1", "run_bot_del_1", at)
      outcome = await recoverAbandonedBotDelivery(
        "del_1",
        keep,
        at + BOT_DELIVERY_LEASE_MS + 1,
        () => 0
      )
      if (outcome === "deadlettered") break
    }

    expect(outcome).toBe("deadlettered")
    const row = await getDb().botEventDeliveries.get("del_1")
    expect(row?.status).toBe("deadletter")
    expect(row?.settledAt).toBeDefined()
  })

  it("hands only a dead-lettered row to the settler and stores what it returns (B06)", async () => {
    await enqueueBotDelivery({ envelope: envelope(), retry: { maxAttempts: 2 }, now: NOW })
    const settle = jest.fn<ReturnType<BotDeadletterSettler>, Parameters<BotDeadletterSettler>>(
      async (row) => ({ ...row, lastError: "settled by the run owner" })
    )
    await claimBotDelivery("del_1", "desktop:acct", NOW)
    await recoverStaleBotDeliveries({ owner: "desktop:acct", settle, now: NOW, random: () => 0 })
    // Retried, not dead-lettered: the run stays open and the settler is not asked.
    expect(settle).not.toHaveBeenCalled()
    expect((await getDb().botEventDeliveries.get("del_1"))?.status).toBe("pending")

    const at = NOW + 60 * 60_000
    await claimBotDelivery("del_1", "desktop:acct", at)
    await recoverStaleBotDeliveries({ owner: "desktop:acct", settle, now: at, random: () => 0 })
    expect(settle).toHaveBeenCalledWith(expect.objectContaining({ status: "deadletter" }), at)
    expect(await getDb().botEventDeliveries.get("del_1")).toMatchObject({
      status: "deadletter",
      lastError: "settled by the run owner",
    })
  })

  it("refuses a claim while another owner's lease on a running row is alive", async () => {
    await abandonedRunningDelivery()
    expect(await claimBotDelivery("del_1", "runner-b", NOW)).toBeUndefined()
    expect(await claimBotDelivery("del_1", "runner-b", AFTER_LEASE)).toBeDefined()
  })

  it("reclaims only this host's own rows at boot, before their leases expire", async () => {
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    await enqueueBotDelivery({
      envelope: envelope({ eventId: "evt_2", deliveryId: "del_2" }),
      now: NOW,
    })
    await claimBotDelivery("del_1", "desktop:acct", NOW)
    await markBotDeliveryRunning("del_1", "run_bot_del_1", NOW)
    await claimBotDelivery("del_2", "brain:acct", NOW)

    expect(
      await recoverStaleBotDeliveries({
        owner: "desktop:acct",
        settle: keep,
        now: NOW,
        random: () => 0,
      })
    ).toBe(1)

    expect((await getDb().botEventDeliveries.get("del_1"))?.status).toBe("pending")
    // A peer is still working on its own row; a blanket sweep would yank it.
    expect((await getDb().botEventDeliveries.get("del_2"))?.status).toBe("leased")
  })

  it("retires a delivery left unsettled for longer than the retention window", async () => {
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })

    await pruneSettledBotDeliveries(NOW + BOT_DELIVERY_RETENTION_MS + 1)

    const row = await getDb().botEventDeliveries.get("del_1")
    expect(row?.status).toBe("dismissed")
    expect(row?.lastError).toContain("retention")
  })
})

/**
 * A mirrored row is here to be READ. The run id is derived from the delivery
 * id and `executionRuns` is itself synced, so a companion that drained one
 * would mint the same run id as the Host that owns it.
 */
describe("botEventDeliveries mirrored from a Host", () => {
  beforeEach(async () => {
    __resetDbForTesting()
    await getDb().botEventDeliveries.clear()
  }, 15_000)

  async function mirroredDelivery() {
    await enqueueBotDelivery({ envelope: envelope(), concurrencyKey: "repo#1", now: NOW })
    const row = await getDb().botEventDeliveries.get("del_1")
    await getDb().botEventDeliveries.put({ ...row!, syncedFromHost: true })
  }

  it("is never due", async () => {
    await mirroredDelivery()
    expect(await listDueBotDeliveries(10, NOW)).toEqual([])
  })

  it("cannot be claimed", async () => {
    await mirroredDelivery()
    expect(await claimBotDelivery("del_1", "runner-a", NOW)).toBeUndefined()
  })

  it("does not hold a concurrency key against local work", async () => {
    await mirroredDelivery()
    const row = await getDb().botEventDeliveries.get("del_1")
    await getDb().botEventDeliveries.put({ ...row!, status: "running" })

    expect(await countActiveBotDeliveriesForKey("repo#1", NOW)).toBe(0)
  })

  it("is not recovered or retired on the owning Host's behalf", async () => {
    await mirroredDelivery()
    const row = await getDb().botEventDeliveries.get("del_1")
    await getDb().botEventDeliveries.put({ ...row!, status: "running", leaseOwner: "host-a" })

    expect(await recoverAbandonedBotDelivery("del_1", keep, NOW + 10 * 60_000)).toBeNull()
    expect(await recoverStaleBotDeliveries({ owner: "host-a", settle: keep, now: NOW })).toBe(0)

    await pruneSettledBotDeliveries(NOW + BOT_DELIVERY_RETENTION_MS + 1)
    expect((await getDb().botEventDeliveries.get("del_1"))?.status).toBe("running")
  })
})

/**
 * A run waiting on a person is not failing. It leaves the queue so the runner
 * can serve other Bots, and comes back on its own clock.
 */
describe("botEventDeliveries parked on a question", () => {
  beforeEach(async () => {
    __resetDbForTesting()
    await getDb().botEventDeliveries.clear()
  }, 15_000)

  it("is due again at its resume time, and not before", async () => {
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    await claimBotDelivery("del_1", "runner-a", NOW)
    await parkBotDelivery("del_1", NOW + 20_000, NOW)

    expect(await listDueBotDeliveries(10, NOW + 1_000)).toEqual([])
    expect((await listDueBotDeliveries(10, NOW + 20_000)).map((r) => r.id)).toEqual(["del_1"])
  })

  it("spends no attempt, because thinking time is not a failure", async () => {
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    await failBotDelivery("del_1", new Error("transient"), NOW)
    const before = (await getDb().botEventDeliveries.get("del_1"))?.attempts

    await parkBotDelivery("del_1", NOW + 20_000, NOW)

    expect((await getDb().botEventDeliveries.get("del_1"))?.attempts).toBe(before)
  })

  it("clears the lease, so any host can resume the run", async () => {
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    await claimBotDelivery("del_1", "runner-a", NOW)
    await parkBotDelivery("del_1", NOW + 20_000, NOW)

    const row = await getDb().botEventDeliveries.get("del_1")
    expect("leaseOwner" in (row ?? {})).toBe(false)
    expect(await claimBotDelivery("del_1", "runner-b", NOW + 20_000)).toBeDefined()
  })

  it("still holds its concurrency key while the question is open", async () => {
    // A sibling push must not start while the first one is waiting for a
    // decision. That is the whole reason parked is not a flavour of pending.
    await enqueueBotDelivery({ envelope: envelope(), concurrencyKey: "repo#1", now: NOW })
    await parkBotDelivery("del_1", NOW + 20_000, NOW)

    expect(await countActiveBotDeliveriesForKey("repo#1", NOW + 60_000)).toBe(1)
  })

  it("is retired if it is still parked past the retention window", async () => {
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    await parkBotDelivery("del_1", NOW + 20_000, NOW)

    await pruneSettledBotDeliveries(NOW + BOT_DELIVERY_RETENTION_MS + 1)

    expect((await getDb().botEventDeliveries.get("del_1"))?.status).toBe("dismissed")
  })
})

describe("installation run slots", () => {
  beforeEach(async () => {
    __resetDbForTesting()
    await getDb().botEventDeliveries.clear()
  })

  async function enqueueN(n: number) {
    for (let i = 1; i <= n; i += 1) {
      await enqueueBotDelivery({
        envelope: envelope({ eventId: `evt_${i}`, deliveryId: `del_${i}` }),
        now: NOW,
      })
    }
  }

  it("counts only live, executing attempts of the installation", async () => {
    await enqueueN(4)
    await claimBotDelivery("del_1", "host", NOW)
    await claimBotDelivery("del_2", "host", NOW)
    await markBotDeliveryRunning("del_2", "run_2", NOW)
    await claimBotDelivery("del_3", "host", NOW)
    await markBotDeliveryRunning("del_3", "run_3", NOW)
    await parkBotDelivery("del_3", NOW + 60_000, NOW)

    // leased + running count; parked and pending do not.
    expect(await countRunningBotDeliveriesForInstallation("boti_1", NOW)).toBe(2)
    expect(await countRunningBotDeliveriesForInstallation("boti_1", NOW, "del_1")).toBe(1)
    // An abandoned lease frees its slot.
    expect(
      await countRunningBotDeliveriesForInstallation("boti_1", NOW + BOT_DELIVERY_LEASE_MS + 1)
    ).toBe(0)
    expect(await countRunningBotDeliveriesForInstallation("boti_2", NOW)).toBe(0)
  })

  it("refuses a claim once the installation's slots are full", async () => {
    await enqueueN(2)
    expect(await claimBotDelivery("del_1", "host", NOW, { maxConcurrentRuns: 1 })).toBeDefined()
    expect(await claimBotDelivery("del_2", "host", NOW, { maxConcurrentRuns: 1 })).toBeUndefined()
    expect(await claimBotDelivery("del_2", "host", NOW, { maxConcurrentRuns: 2 })).toBeDefined()
  })
})

/**
 * One rule decides whether a delivery answers a run's `waitForEvent`, and the
 * waiting step and the runner both apply it (B11).
 */
describe("event waits", () => {
  const KEY = "boti_1::pr-7"
  const waiter = { runId: "run_bot_del_w", installationId: "boti_1" }
  const wait = { step: "answer", key: KEY, triggerId: "answer", deadline: NOW + 100 }

  beforeEach(async () => {
    __resetDbForTesting()
    await getDb().botEventDeliveries.clear()
  }, 15_000)

  async function reply(id: string, overrides: Partial<BotEventEnvelopeV1> = {}, now = NOW) {
    return enqueueBotDelivery({
      envelope: envelope({
        eventId: `evt_${id}`,
        deliveryId: id,
        triggerId: "answer",
        correlation: KEY,
        ...overrides,
      }),
      now,
    })
  }

  it("scopes a wait key to the installation once, as deliveries carry it", () => {
    expect(botCorrelationKey("boti_1", "pr-7")).toBe(KEY)
    expect(botCorrelationKey("boti_1", KEY)).toBe(KEY)
  })

  it("leaves a reply for another trigger to run on its own", async () => {
    await reply("other", { triggerId: "other" })
    expect(await takeBotEventReply(waiter, wait, NOW + 1)).toBeUndefined()
    expect((await getDb().botEventDeliveries.get("other"))?.status).toBe("pending")
  })

  it("takes a reply received by the deadline even when it is read later", async () => {
    await reply("late", {}, NOW + 101)
    await reply("in-time", {}, NOW + 99)
    expect((await takeBotEventReply(waiter, wait, NOW + 130))?.deliveryId).toBe("in-time")
    // A re-entry of the same wait finds what it consumed, never the late one.
    expect((await takeBotEventReply(waiter, wait, NOW + 131))?.deliveryId).toBe("in-time")
    // Received after the deadline, it answers nothing and runs on its own.
    expect(await takeBotEventReply(waiter, { ...wait, step: "again" }, NOW + 132)).toBeUndefined()
    expect((await getDb().botEventDeliveries.get("late"))?.status).toBe("pending")
  })

  it("consumes a reply once: a later round does not get the earlier round's answer", async () => {
    await reply("first")
    expect((await takeBotEventReply(waiter, wait, NOW + 1))?.deliveryId).toBe("first")
    expect(await getDb().botEventDeliveries.get("first")).toMatchObject({
      status: "dismissed",
      consumedBy: { runId: waiter.runId, step: "answer" },
    })

    expect(await takeBotEventReply(waiter, { ...wait, step: "answer-2" }, NOW + 2)).toBeUndefined()
  })

  it("refuses a reply that was cancelled or already ran its own handler", async () => {
    const cancelled = await reply("cancelled")
    await getDb().botEventDeliveries.update(cancelled.id, {
      status: "dismissed",
      cancelledAt: NOW,
    })
    const ran = await reply("ran")
    await getDb().botEventDeliveries.update(ran.id, { status: "succeeded" })

    expect(await takeBotEventReply(waiter, wait, NOW + 1)).toBeUndefined()
  })

  it("hands an arriving reply to the open wait and wakes the parked run", async () => {
    await enqueueBotDelivery({ envelope: envelope({ deliveryId: "del_w" }), now: NOW })
    await getDb().botEventDeliveries.update("del_w", { runId: waiter.runId, eventWait: wait })
    await parkBotDelivery("del_w", NOW + 20_000, NOW)
    await reply("other", { triggerId: "other" })
    await reply("answer")

    // The wrong trigger is not swallowed: it runs on its own.
    expect(await handBotReplyToWaitingRun("other", NOW + 5)).toBeUndefined()
    expect((await getDb().botEventDeliveries.get("other"))?.status).toBe("pending")

    expect(await handBotReplyToWaitingRun("answer", NOW + 5)).toBe("consumed")
    expect((await getDb().botEventDeliveries.get("del_w"))?.nextAttemptAt).toBe(NOW + 5)
    // And the run, re-entering its step, accepts exactly what it was handed.
    expect((await takeBotEventReply(waiter, wait, NOW + 6))?.deliveryId).toBe("answer")
    expect((await getDb().botEventDeliveries.get("del_w"))?.eventWait).toBeUndefined()
  })

  describe("two replies to one wait", () => {
    beforeEach(async () => {
      await enqueueBotDelivery({ envelope: envelope({ deliveryId: "del_w" }), now: NOW })
      await getDb().botEventDeliveries.update("del_w", { runId: waiter.runId, eventWait: wait })
      await parkBotDelivery("del_w", NOW + 20_000, NOW)
    })

    it("gives the wait exactly one of two replies handed over at once", async () => {
      await reply("one")
      await reply("two", {}, NOW + 1)
      const outcomes = await Promise.all([
        handBotReplyToWaitingRun("one", NOW + 5),
        handBotReplyToWaitingRun("two", NOW + 5),
      ])
      expect(outcomes).toEqual(["consumed", "held"])
      expect(await getDb().botEventDeliveries.get("two")).toMatchObject({ status: "pending" })
      expect((await getDb().botEventDeliveries.get("two"))?.consumedBy).toBeUndefined()

      // Reading again, after a crash included, returns the same reply.
      expect((await takeBotEventReply(waiter, wait, NOW + 6))?.deliveryId).toBe("one")
      expect((await takeBotEventReply(waiter, wait, NOW + 7))?.deliveryId).toBe("one")
    })

    it("keeps the reply it was handed even when an older one is still queued", async () => {
      await reply("newer", {}, NOW + 2)
      await reply("older", {}, NOW + 1)
      expect(await handBotReplyToWaitingRun("newer", NOW + 5)).toBe("consumed")
      expect((await takeBotEventReply(waiter, wait, NOW + 6))?.deliveryId).toBe("newer")
      expect((await getDb().botEventDeliveries.get("older"))?.status).toBe("pending")
    })

    it("gives the second reply to the next step that waits for it", async () => {
      await reply("one")
      await reply("two", {}, NOW + 1)
      await handBotReplyToWaitingRun("one", NOW + 5)
      await handBotReplyToWaitingRun("two", NOW + 5)
      await takeBotEventReply(waiter, wait, NOW + 6)
      const next = { ...wait, step: "answer-2" }
      await openBotEventWait(waiter.runId, next, NOW + 7)
      expect((await takeBotEventReply(waiter, next, NOW + 7))?.deliveryId).toBe("two")
    })

    it("lets the second reply run on its own once the run has read the first and moved on", async () => {
      await reply("one")
      await reply("two", {}, NOW + 1)
      await handBotReplyToWaitingRun("one", NOW + 5)
      expect(await handBotReplyToWaitingRun("two", NOW + 5)).toBe("held")
      const held = await getDb().botEventDeliveries.get("two")
      expect(held).toMatchObject({ status: "pending", attempts: 0 })
      await takeBotEventReply(waiter, wait, NOW + 6)
      expect(await handBotReplyToWaitingRun("two", held!.nextAttemptAt)).toBeUndefined()
    })

    it.each(["pending", "leased"] as const)(
      "answers a run that is coming back to its wait (%s)",
      async (status) => {
        await getDb().botEventDeliveries.update("del_w", { status })
        await reply("one")
        expect(await handBotReplyToWaitingRun("one", NOW + 5)).toBe("consumed")
        expect((await takeBotEventReply(waiter, wait, NOW + 6))?.deliveryId).toBe("one")
      }
    )

    it("closes a wait that timed out, so a reply read later is not lost to it", async () => {
      expect(await takeBotEventReply(waiter, wait, wait.deadline)).toBeUndefined()
      expect((await getDb().botEventDeliveries.get("del_w"))?.eventWait).toBeUndefined()
      // Received in time, looked at only after the step gave up.
      await reply("in-time", {}, wait.deadline - 1)
      expect(await handBotReplyToWaitingRun("in-time", wait.deadline + 5)).toBeUndefined()
      expect((await getDb().botEventDeliveries.get("in-time"))?.status).toBe("pending")
    })
  })

  it("wakes a parked run whose answer is elsewhere, and leaves any other delivery alone", async () => {
    await enqueueBotDelivery({
      envelope: envelope({ deliveryId: "del_p" }),
      parentRunId: "execution:delegation:peer:m1",
      now: NOW,
    })
    await getDb().botEventDeliveries.update("del_p", { runId: "run_p" })
    await wakeParkedBotDelivery("run_p", NOW + 1)
    const before = await getDb().botEventDeliveries.get("del_p")
    // The run it works for travels with it, so its run can be made a child.
    expect(before).toMatchObject({ status: "pending", parentRunId: "execution:delegation:peer:m1" })
    expect(before!.updatedAt).toBe(NOW)

    await parkBotDelivery("del_p", NOW + 20_000, NOW)
    await wakeParkedBotDelivery("run_p", NOW + 5)
    expect((await getDb().botEventDeliveries.get("del_p"))?.nextAttemptAt).toBe(NOW + 5)
    await wakeParkedBotDelivery("unknown", NOW + 6)
  })
})

describe("botEventDeliveries held by the boot replay gate (ADR-0260 §4)", () => {
  beforeEach(async () => {
    __resetDbForTesting()
    await getDb().botEventDeliveries.clear()
  })
  afterEach(() => __resetTopicsForTesting())

  it("leaves work received before this start out of the runnable batch and counts it", async () => {
    const leftOver = await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    const since = Date.now()
    const fresh = await enqueueBotDelivery({
      envelope: envelope({ eventId: "evt_2", deliveryId: "del_2", receivedAt: since }),
      now: since,
    })
    publishTopic("recovery.boot", { allowed: false, reason: "safeBoot" })

    expect((await listDueBotDeliveries(10, since + 1, true)).map((row) => row.id)).toEqual([
      fresh.id,
    ])
    expect(await countLeftOverBotDeliveries()).toBe(1)

    publishTopic("recovery.boot", { allowed: true })
    expect((await listDueBotDeliveries(10, since + 1, true)).map((row) => row.id).sort()).toEqual(
      [leftOver.id, fresh.id].sort()
    )
    expect(await countLeftOverBotDeliveries()).toBe(0)
  })

  it("still lists held work for the console, which only shows it", async () => {
    await enqueueBotDelivery({ envelope: envelope(), now: NOW })
    publishTopic("recovery.boot", { allowed: false, reason: "safeBoot" })
    expect(await listDueBotDeliveries(10, NOW + 1)).toHaveLength(1)
  })
})
