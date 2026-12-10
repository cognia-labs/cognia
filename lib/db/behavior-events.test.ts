import {
  appendBehaviorEvent,
  clearBehaviorEvents,
  exportBehaviorEvents,
  listBehaviorEvents,
  pruneBehaviorEvents,
} from "./behavior-events"
import { createDbTestFixture } from "./test-fixture"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

it("appends, lists newest first, exports, and clears behavior events", async () => {
  const now = Date.now()
  await appendBehaviorEvent({
    id: "first",
    at: now - 1000,
    eventName: "chat.message.sent",
    sessionId: "session-1",
    attributes: { provider: "anthropic" },
  })
  await appendBehaviorEvent({
    id: "second",
    at: now,
    eventName: "workflow.run.started",
    attributes: { source: "manual" },
  })

  expect((await listBehaviorEvents()).map((row) => row.id)).toEqual(["second", "first"])
  expect(JSON.parse(await exportBehaviorEvents())).toHaveLength(2)

  await clearBehaviorEvents()
  expect(await listBehaviorEvents()).toEqual([])
})

it("generates identity and time when callers omit them", async () => {
  const row = await appendBehaviorEvent({
    eventName: "telemetry.preference.changed",
    attributes: { enabled: true },
  })
  expect(row.id).toMatch(/\S+/)
  expect(row.at).toBeGreaterThan(0)
  expect(row.sessionId).toBeUndefined()
})

it("enforces age and count retention when appending", async () => {
  const now = 3 * 24 * 60 * 60 * 1000
  jest.spyOn(Date, "now").mockReturnValue(now)
  await appendBehaviorEvent(
    { id: "expired", at: 0, eventName: "chat.message.sent", attributes: {} },
    { maxEntries: 2, maxAgeDays: 1 }
  )
  await appendBehaviorEvent(
    { id: "middle", at: now - 2, eventName: "chat.message.sent", attributes: {} },
    { maxEntries: 2, maxAgeDays: 1 }
  )
  await appendBehaviorEvent(
    { id: "latest", at: now - 1, eventName: "workflow.run.completed", attributes: {} },
    { maxEntries: 2, maxAgeDays: 1 }
  )
  await appendBehaviorEvent(
    { id: "newest", at: now, eventName: "connector.message.sent", attributes: {} },
    { maxEntries: 2, maxAgeDays: 1 }
  )

  expect((await listBehaviorEvents(0)).map((row) => row.id)).toEqual(["newest", "latest"])
  jest.restoreAllMocks()
})

it("exports RFC 4180 CSV without flattening typed attributes", async () => {
  jest.spyOn(Date, "now").mockReturnValue(1000)
  try {
    await appendBehaviorEvent({
      id: "csv-1",
      at: 123,
      eventName: "connector.message.sent",
      sessionId: "session,1",
      attributes: { outcome: "failed", errorCode: 'bad "gateway"' },
    })

    const csv = await exportBehaviorEvents("csv")
    expect(csv).toBe(
      "id,eventName,at,sessionId,attributes\r\n" +
        'csv-1,connector.message.sent,123,"session,1","{""outcome"":""failed"",""errorCode"":""bad \\""gateway\\""""}"\r\n'
    )
  } finally {
    jest.restoreAllMocks()
  }
})

it("prunes and excludes expired events on read and export without a subsequent write (audit F03)", async () => {
  const clock = jest.spyOn(Date, "now").mockReturnValue(1_000)
  try {
    await appendBehaviorEvent(
      {
        id: "expired-after-opt-out",
        eventName: "app.screen.viewed",
        attributes: { route: "/settings" },
      },
      { maxEntries: 1000, maxAgeDays: 1 }
    )
    // Advance clock past the 1-day retention window with zero new writes.
    clock.mockReturnValue(1_000 + 2 * 24 * 60 * 60 * 1000)

    expect(await listBehaviorEvents()).toEqual([])
    expect(JSON.parse(await exportBehaviorEvents("json"))).toEqual([])
    expect(await exportBehaviorEvents("csv")).toBe("id,eventName,at,sessionId,attributes\r\n")
  } finally {
    clock.mockRestore()
  }
})

it("supports standalone retention sweeps via pruneBehaviorEvents (audit F03)", async () => {
  const day = 24 * 60 * 60 * 1000
  const now = 10 * day
  jest.spyOn(Date, "now").mockReturnValue(now)
  try {
    await appendBehaviorEvent({
      id: "stale",
      at: now - 5 * day,
      eventName: "app.screen.viewed",
      attributes: { route: "/settings" },
    })
    await appendBehaviorEvent({
      id: "fresh",
      at: now - 1000,
      eventName: "app.screen.viewed",
      attributes: { route: "/settings" },
    })

    const removed = await pruneBehaviorEvents({ maxAgeDays: 2, maxEntries: 100 }, now)
    expect(removed).toBe(1)
    expect((await listBehaviorEvents()).map((row) => row.id)).toEqual(["fresh"])
  } finally {
    jest.restoreAllMocks()
  }
})
