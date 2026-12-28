import { enqueueConnectorInboundJob } from "@/lib/db/connector-inbound-jobs"
import { enqueueOutbound, markDeadlettered } from "@/lib/db/outbound-jobs"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { notify } from "@/lib/notifications/runtime"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/index"

import {
  arrivedAt,
  offPeriodHold,
  offPeriodUndecided,
  readConnectionBacklog,
  remindOffPeriodUndecided,
  wasOffSince,
} from "./off-period"

jest.mock("@/lib/notifications/runtime", () => ({ notify: jest.fn(async () => "n1") }))

beforeEach(setupDbTestFixture({ seeded: false }))

describe("offPeriodHold", () => {
  it("holds everything while the connection is off", () => {
    expect(offPeriodHold({ enabled: false }, 99)).toBe("wait")
    expect(offPeriodHold({ enabled: false, offPeriod: { recordUntil: 1 } }, 99)).toBe("wait")
  })

  it("holds what came before the switch until a person decides, and nothing after it", () => {
    const undecided = { enabled: true, offPeriod: { until: 10 } }
    expect(offPeriodHold(undecided, 9)).toBe("wait")
    expect(offPeriodHold(undecided, 10)).toBeUndefined()
    expect(offPeriodHold({ enabled: true }, 0)).toBeUndefined()
    expect(offPeriodHold({ enabled: true, offPeriod: { continuedAt: 10 } }, 9)).toBeUndefined()
  })

  it("keeps a record a record through every later time off", () => {
    const record = { recordUntil: 10 }
    expect(offPeriodHold({ enabled: true, offPeriod: record }, 9)).toBe("record")
    expect(offPeriodHold({ enabled: true, offPeriod: record }, 10)).toBeUndefined()
    expect(offPeriodHold({ enabled: false, offPeriod: record }, 9)).toBe("record")
    expect(offPeriodHold({ enabled: true, offPeriod: { ...record, until: 20 } }, 9)).toBe("record")
    expect(offPeriodHold({ enabled: true, offPeriod: { ...record, until: 20 } }, 15)).toBe("wait")
  })

  it("knows when nobody has decided", () => {
    expect(offPeriodUndecided({ enabled: true, offPeriod: { until: 10 } })).toBe(true)
    expect(offPeriodUndecided({ enabled: false, offPeriod: {} })).toBe(false)
    expect(offPeriodUndecided({ enabled: true, offPeriod: { recordUntil: 10 } })).toBe(false)
    expect(offPeriodUndecided({ enabled: true })).toBe(false)
  })
})

it("remembers that the connection was off although it is on again", () => {
  expect(wasOffSince({ enabled: false }, 50)).toBe(true)
  for (const offPeriod of [{ until: 60 }, { continuedAt: 60 }, { recordUntil: 60 }]) {
    expect(wasOffSince({ enabled: true, offPeriod }, 50)).toBe(true)
    expect(wasOffSince({ enabled: true, offPeriod }, 70)).toBe(false)
  }
  expect(wasOffSince({ enabled: true }, 50)).toBe(false)
})

it("does not take a date given to the second for an older message", () => {
  // Switched on at 12.4 s, sent at 12.9 s, dated 12 s, received at 13.2 s.
  expect(arrivedAt({ receivedAt: 12_000, createdAt: 13_200 })).toBeGreaterThan(12_400)
  // Sent well before, handed over after.
  expect(arrivedAt({ receivedAt: 9_000, createdAt: 13_200 })).toBeLessThan(12_400)
})

it("counts what waits for a decision on this connection only", async () => {
  const message = (adapterId: string, id: string) =>
    enqueueConnectorInboundJob(
      {
        platform: "telegram",
        adapterId,
        selfId: "bot",
        messageId: id,
        conversationKey: `telegram:${adapterId}:c`,
        conversationRef: { platform: "telegram", adapterId },
        sender: { id: "u", platform: "telegram", adapterId, remoteUserId: "u" },
        channel: { id: "c", kind: "private" },
        segments: [],
        plainText: "hi",
        mentions: { selfMentioned: false, users: [] },
        timestamp: 1_000,
        raw: {},
      } as NormalizedInboundEvent,
      "queue"
    )
  const reply = (adapterId: string, key: string) =>
    enqueueOutbound({
      adapterId,
      conversationKey: `telegram:${adapterId}:c`,
      request: {
        conversationRef: { platform: "telegram", adapterId },
        segments: [{ type: "text", text: key }],
        metadata: { idempotencyKey: key },
      },
      source: "manual",
    })
  await message("a", "1")
  await message("a", "2")
  await message("b", "3")
  await reply("a", "queued")
  await reply("b", "other")
  const held = await reply("a", "held")
  await markDeadlettered(held.id, "connection_off", "The connection is off")
  const failed = await reply("a", "failed")
  await markDeadlettered(failed.id, "max_attempts", "gave up")

  expect(await readConnectionBacklog({ id: "a", enabled: false, offPeriod: {} })).toEqual({
    messages: 2,
    replies: 2,
  })
  // On again: what was queued since then does not wait.
  await getDb().outboundQueue.where("idempotencyKey").equals("queued").modify({ createdAt: 6_000 })
  expect(
    await readConnectionBacklog({ id: "a", enabled: true, offPeriod: { until: 5_000 } })
  ).toEqual({ messages: 2, replies: 1 })
  // What stays a record since an earlier time off waits for nobody.
  const recordUntil = Date.now() + 1_000
  expect(
    await readConnectionBacklog({ id: "a", enabled: false, offPeriod: { recordUntil } })
  ).toEqual({ messages: 0, replies: 0 })
})

it("reminds the staff where to decide, and never fails over it", async () => {
  await remindOffPeriodUndecided({ id: "cai_1", displayName: "Shop", offPeriod: { until: 7 } })
  expect(notify).toHaveBeenCalledWith(
    expect.objectContaining({
      body: expect.stringContaining("Shop"),
      href: expect.stringContaining("adapter=cai_1"),
      dedupeKey: "off-period:cai_1:7",
    }),
    expect.objectContaining({ personalContext: expect.anything() })
  )
  jest.mocked(notify).mockRejectedValueOnce(new Error("no scope"))
  await expect(
    remindOffPeriodUndecided({ id: "cai_1", displayName: "Shop", offPeriod: { until: 7 } })
  ).resolves.toBeUndefined()
})
