import {
  collectLocalObligations,
  collectRadarItems,
  computeHeatmap,
  readRadarObligation,
} from "./collect"
import { sourceRefKey } from "./news"
import * as obligations from "@/lib/db/obligations"
import { listCapturedItemsSince } from "@/lib/db/captured-items"
import type { ConnectorDraftRow, ConversationOverrideRow } from "@/lib/db/connector-types"
import type { DBScheduledTask } from "@/lib/db/scheduled-task-types"
import { listMemories } from "@/lib/db/memories"
import type { Goal } from "@cognia/plugin-contract/types/goal"
import type { Memory } from "@cognia/plugin-contract/types/memory/memory"
import type { RadarDataItem } from "@cognia/plugin-contract/types/radar/index"

jest.mock("@/lib/db/memories", () => ({ listMemories: jest.fn() }))
jest.mock("@/lib/db/captured-items", () => ({ listCapturedItemsSince: jest.fn(async () => []) }))
jest.mock("@/lib/db/obligations", () => ({
  ...jest.requireActual("@/lib/db/obligations"),
  listOverdueConversations: jest.fn(async () => []),
  listOpenDrafts: jest.fn(async () => []),
  listStalledGoals: jest.fn(async () => []),
  listFailedTasks: jest.fn(async () => []),
  readOpenObligation: jest.fn(async () => null),
}))
const mockList = listMemories as jest.Mock
const open = jest.mocked(obligations)

function mem(id: string, text: string, updatedAt: number, importance = 5): Memory {
  return {
    id,
    scope: "global",
    type: "semantic",
    text,
    tags: [],
    importance,
    createdAt: updatedAt,
    updatedAt,
    lastAccessedAt: updatedAt,
    accessCount: 0,
    version: 1,
    status: "active",
    pinned: false,
    provenance: "distilled",
  } as unknown as Memory
}

const NOW = 10 * 86_400_000

/** The items alone; coverage and activity have tests of their own. */
const collected = async (options: Parameters<typeof collectRadarItems>[0]) =>
  (await collectRadarItems(options)).items
const owed = (items: Omit<RadarDataItem, "source">[]) => async () => ({
  items: items.map((item): RadarDataItem => ({ ...item, source: "obligation" })),
  coverage: { source: "obligation" as const, status: "ok" as const },
})
const fakeIndexedDb = () => {
  const before = globalThis.indexedDB
  Object.defineProperty(globalThis, "indexedDB", { value: {}, configurable: true })
  return () => Object.defineProperty(globalThis, "indexedDB", { value: before, configurable: true })
}

beforeEach(() => {
  jest.clearAllMocks()
  mockList.mockResolvedValue([])
})

describe("collectRadarItems", () => {
  it("maps in-window memories and drops out-of-window ones", async () => {
    mockList.mockResolvedValue([
      mem("recent", "learned about vector databases today", NOW - 86_400_000),
      mem("old", "ancient note", NOW - 40 * 86_400_000),
    ])
    const out = await collected({ windowDays: 14, now: NOW })
    expect(out.map((i) => i.id)).toEqual(["recent"])
    expect(out[0].source).toBe("memory")
  })

  it("drops items that would leak PII", async () => {
    mockList.mockResolvedValue([
      mem("clean", "notes about rust ownership", NOW),
      mem("leak", "email me at bob@example.com", NOW),
    ])
    const out = await collected({ windowDays: 14, now: NOW })
    expect(out.map((i) => i.id)).toEqual(["clean"])
  })

  // X13: the request carries each text with its whitespace collapsed, which
  // joins a phone number the stored text splits across lines.
  it("drops an item whose collapsed text would leak PII", async () => {
    mockList.mockResolvedValue([
      mem("clean", "notes about rust ownership", NOW),
      mem("split", "call +86 138\n1234\n5678 tomorrow", NOW),
    ])
    const out = await collected({ windowDays: 14, now: NOW })
    expect(out.map((i) => i.id)).toEqual(["clean"])
  })

  it("folds in captures, cut to what a report can use of them", async () => {
    jest
      .mocked(listCapturedItemsSince)
      .mockResolvedValueOnce([
        { id: "cap1", kind: "page", text: "kubernetes ".repeat(5_000), capturedAt: NOW },
      ] as never)
    const out = await collected({ windowDays: 14, now: NOW })
    expect(out.map((i) => [i.id, i.source, i.kind])).toEqual([["cap1", "capture", "page"]])
    expect(out[0].text.length).toBeLessThanOrEqual(2_000)
  })

  it("applies standard recall governance: excludes expired, quarantined, conflict, and unverified procedural memories (B2)", async () => {
    mockList.mockResolvedValue([
      mem("valid", "verified architecture note", NOW),
      { ...mem("expired-ts", "expired by timestamp", NOW), expiresAt: NOW - 1 },
      { ...mem("expired-state", "marked stale expired", NOW), staleness: "expired" },
      { ...mem("quarantined", "untrusted injection", NOW), trustState: "quarantined" },
      { ...mem("conflict", "conflicting claim", NOW), reviewStatus: "conflict" },
      {
        ...mem("proc-unverified", "unverified runbook", NOW),
        type: "procedural",
        reviewStatus: "pending",
      },
      {
        ...mem("proc-verified", "verified release checklist", NOW),
        type: "procedural",
        reviewStatus: "verified",
      },
    ])
    const out = await collected({ windowDays: 14, now: NOW })
    expect(out.map((i) => i.id)).toEqual(["valid", "proc-verified"])
  })

  it("includes local high-value obligations and PII-filters them (F6)", async () => {
    mockList.mockResolvedValue([])
    const out = await collected({
      windowDays: 14,
      now: NOW,
      loadObligations: owed([
        {
          id: "draft:d1",
          text: "Pending outbound draft awaiting approval: Q4 launch update",
          at: NOW - 1000,
          importance: 8,
          kind: "pending-draft",
        },
        {
          id: "draft:pii",
          text: "Pending outbound draft to secret@example.com",
          at: NOW - 500,
          importance: 8,
          kind: "pending-draft",
        },
      ]),
    })
    expect(out.map((i) => i.id)).toEqual(["draft:d1"])
    expect(out[0]?.source).toBe("obligation")
  })

  it("collects opted-in external personal sources and respects per-source toggles (F6)", async () => {
    mockList.mockResolvedValue([])
    const sources = [{ source: "gmail" as const, status: "ok" as const }]
    const loadExternalSignals = jest.fn(async () => ({
      sources,
      items: [
        {
          id: "ext:gmail:email:m1",
          text: "Unread email awaiting reply (Gmail): Launch checklist",
          source: "external" as const,
          at: NOW - 1000,
          importance: 8,
          kind: "external-email",
        },
      ],
    }))

    // When all external sources are disabled, loader is never invoked.
    const disabled = await collected({
      windowDays: 14,
      now: NOW,
      externalSources: { gmail: false, lark: false },
      loadExternalSignals,
    })
    expect(disabled).toEqual([])
    expect(loadExternalSignals).not.toHaveBeenCalled()

    // When a source is enabled, external signals flow through into the Radar corpus.
    const enabled = await collectRadarItems({
      windowDays: 14,
      now: NOW,
      externalSources: { gmail: true, lark: false },
      loadExternalSignals,
      loadObligations: owed([]),
    })
    expect(loadExternalSignals).toHaveBeenCalledWith({ gmail: true, lark: false }, NOW, undefined)
    expect(enabled.items.map((i) => i.id)).toEqual(["ext:gmail:email:m1"])
    expect(enabled.items[0]?.source).toBe("external")
    expect(enabled.coverage).toEqual([{ source: "obligation", status: "ok" }, ...sources])
  })
})

describe("collectRadarItems Wave 7 phone & credential-path scrubbing (Decision 2)", () => {
  it("scrubs phone numbers and credential paths from surviving obligations while still dropping strong PII leaks", async () => {
    mockList.mockResolvedValue([])
    const items = await collected({
      windowDays: 14,
      now: NOW,
      loadObligations: owed([
        {
          id: "draft:phone-path",
          text: "Follow up at 13800138000 about ~/.ssh/id_rsa rotation",
          at: NOW - 1000,
          importance: 9,
          kind: "pending-draft",
        },
        {
          id: "draft:email-leak",
          text: "Send contract to bob@example.com",
          at: NOW - 1000,
          importance: 9,
          kind: "pending-draft",
        },
      ]),
    })
    expect(items.map((i) => i.id)).toEqual(["draft:phone-path"])
    expect(items[0]?.text).not.toContain("13800138000")
    expect(items[0]?.text).not.toContain(".ssh/id_rsa")
  })
})

describe("what a report is made of (R01, R02)", () => {
  it("keeps every obligation, however alike they read", async () => {
    const out = await collected({
      now: NOW,
      loadObligations: owed(
        Array.from({ length: 10 }, (_, i) => ({
          id: `sla:c${i}`,
          text: "Conversation response SLA overdue by 30 minutes",
          at: NOW - i,
          importance: 9,
        }))
      ),
    })
    expect(out).toHaveLength(10)
  })

  it("seats what is owed before what was saved, and fills the rest with knowledge", async () => {
    mockList.mockResolvedValue(
      Array.from({ length: 80 }, (_, i) =>
        mem(`m${i}`, `subject ${i * 7919} of note ${i}`, NOW, 10)
      )
    )
    const { items } = await collectRadarItems({
      now: NOW,
      loadObligations: owed([{ id: "sla:c", text: "Overdue reply", at: NOW, importance: 9 }]),
    })
    expect(items).toHaveLength(60)
    expect(items[0].id).toBe("sla:c")
  })

  it("leaves room for knowledge and says how many commitments did not fit", async () => {
    mockList.mockResolvedValue([mem("m", "learned about vector databases", NOW)])
    const { items, coverage } = await collectRadarItems({
      now: NOW,
      maxItems: 6,
      externalSources: { gmail: true },
      loadObligations: owed([
        { id: "draft:1", text: "one", at: NOW, importance: 9 },
        { id: "draft:2", text: "two", at: NOW, importance: 9 },
        { id: "draft:3", text: "three", at: NOW, importance: 7 },
      ]),
      loadExternalSignals: async () => ({
        items: ["a", "b", "c"].map((id) => ({
          id: `ext:gmail:email:${id}`,
          text: `mail ${id}`,
          source: "external" as const,
          at: NOW,
          importance: 8,
        })),
        sources: [{ source: "gmail", status: "partial", omitted: 2 }],
      }),
    })
    expect(items.map((item) => item.id)).toEqual([
      "draft:1",
      "draft:2",
      "ext:gmail:email:a",
      "ext:gmail:email:b",
      // One memory was saved, so the rest of its share is theirs again.
      "ext:gmail:email:c",
      "m",
    ])
    expect(coverage).toEqual([
      { source: "obligation", status: "partial", omitted: 1 },
      { source: "gmail", status: "partial", omitted: 2 },
    ])
  })
})

// C10
describe("what does not fit", () => {
  const drafts = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      id: `draft:${i}`,
      text: `subject ${i}`,
      at: NOW - i,
      importance: 8,
    }))
  const collect = (n: number, passedOver?: string[]) =>
    collectRadarItems({ now: NOW, maxItems: 6, passedOver, loadObligations: owed(drafts(n)) })

  it("is named, and goes before its equals the next time", async () => {
    const first = await collect(8)
    expect(first.items.map((item) => item.id)).toEqual(
      ["0", "1", "2", "3", "4", "5"].map((i) => `draft:${i}`)
    )
    expect(first.unlisted.map((item) => item.id)).toEqual(["draft:6", "draft:7"])
    const second = await collect(8, first.unlisted.map(sourceRefKey))
    expect(second.items.slice(0, 2).map((item) => item.id)).toEqual(["draft:6", "draft:7"])
  })

  it("never goes before what matters more", async () => {
    const { items } = await collectRadarItems({
      now: NOW,
      maxItems: 1,
      passedOver: [sourceRefKey({ ...drafts(1)[0], source: "obligation" })],
      loadObligations: owed([
        ...drafts(1),
        { id: "sla:c", text: "Overdue", at: NOW - 5, importance: 10 },
      ]),
    })
    expect(items.map((item) => item.id)).toEqual(["sla:c"])
  })
})

// C05
it("tells a memory by what it says, also past what the report reads of it", async () => {
  const long = "word ".repeat(1_000)
  const revOf = async (text: string, updatedAt = NOW) => {
    mockList.mockResolvedValue([mem("m", text, updatedAt)])
    return (await collected({ now: NOW }))[0].rev
  }
  const rev = await revOf(long)
  expect(rev).toBe(await revOf(long, NOW - 1_000))
  expect(rev).not.toBe(await revOf(`${long}corrected`))
  expect(rev).not.toContain("word")
})

// C13
it("does not call what it could not look up empty", async () => {
  expect((await collectLocalObligations(0, NOW)).coverage).toEqual({
    source: "obligation",
    status: "unavailable",
    reason: "failed",
  })
})

describe("collectLocalObligations", () => {
  let restore: () => void
  beforeEach(() => {
    restore = fakeIndexedDb()
  })
  afterEach(() => restore())

  const draft = (id: string, text: string, updatedAt = NOW) =>
    ({
      id,
      updatedAt,
      createdAt: updatedAt,
      segments: [{ type: "text", text }],
    }) as never as ConnectorDraftRow

  it("words each kind for what it is", async () => {
    open.listOverdueConversations.mockResolvedValueOnce([
      { id: "lark:c", nextResponseDueAt: NOW - 30 * 60_000 } as ConversationOverrideRow,
    ])
    open.listOpenDrafts.mockResolvedValueOnce([draft("d", "Q4 launch update")])
    open.listStalledGoals.mockResolvedValueOnce([
      { id: "g1", status: "paused", safeObjective: "Ship it", updatedAt: NOW },
      {
        id: "g2",
        status: "paused",
        safeObjective: "Write it",
        awaitingAcceptance: { turn: 1 },
        updatedAt: NOW,
      },
    ] as never as Goal[])
    open.listFailedTasks.mockResolvedValueOnce([
      { id: "t1", name: "Nightly", lastError: "no disk", updatedAt: new Date(NOW) },
      {
        id: "t2",
        name: "Digest",
        lastError: "needs approval",
        lastTerminalReason: "needs-approval",
        updatedAt: new Date(NOW),
      },
    ] as never as DBScheduledTask[])
    const { items, coverage } = await collectLocalObligations(0, NOW)
    expect(items.map((item) => [item.id, item.text])).toEqual([
      ["sla:lark:c", "Conversation response SLA overdue by 30 minutes"],
      ["draft:d", "Pending outbound draft awaiting approval: Q4 launch update"],
      ["goal:g1", "Goal requires attention (paused): Ship it"],
      ["goal:g2", "Finished goal waiting for the user to accept its result: Write it"],
      ["task:t1", "Scheduled task failed: Nightly — no disk"],
      ["task:t2", "Scheduled task stopped for an approval: Digest"],
    ])
    // What a report tells a change by (G03, C05): the state, not a time that moves on.
    const [sla, ...revs] = items.map((item) => item.rev)
    expect(sla).toBeUndefined()
    expect(new Set(revs).size).toBe(5)
    expect(coverage).toEqual({ source: "obligation", status: "ok" })
  })

  it("keeps an obligation whose words may not be sent, without the words", async () => {
    open.listOpenDrafts.mockResolvedValueOnce([draft("d", "Send it to bob@example.com")])
    const { items } = await collectLocalObligations(0, NOW)
    expect(items.map((item) => item.text)).toEqual(["Pending outbound draft awaiting approval"])
  })

  it("does not lose the other kinds to one that cannot be read, and says so", async () => {
    open.listStalledGoals.mockRejectedValueOnce(new Error("table is broken"))
    open.listOpenDrafts.mockResolvedValueOnce([draft("d", "x"), draft("old", "y", 1)])
    const { items, coverage } = await collectLocalObligations(2, NOW)
    expect(items.map((item) => item.id)).toEqual(["draft:d"])
    expect(coverage).toEqual({
      source: "obligation",
      status: "partial",
      reason: "failed",
      omitted: 1,
    })
  })

  it("reports all of them unavailable when none could be read", async () => {
    open.listOverdueConversations.mockRejectedValueOnce(new Error("x"))
    open.listOpenDrafts.mockRejectedValueOnce(new Error("x"))
    open.listStalledGoals.mockRejectedValueOnce(new Error("x"))
    open.listFailedTasks.mockRejectedValueOnce(new Error("x"))
    expect(await collectLocalObligations(0, NOW)).toEqual({
      items: [],
      coverage: { source: "obligation", status: "unavailable", reason: "failed" },
    })
  })
})

describe("readRadarObligation", () => {
  it("reads what an obligation is now, or null once it is settled", async () => {
    open.readOpenObligation.mockResolvedValueOnce({
      kind: "goal",
      row: { safeObjective: "Ship it" } as never,
    })
    expect(await readRadarObligation("goal:g")).toEqual({ kind: "goal", detail: "Ship it" })
    expect(await readRadarObligation("goal:g")).toBeNull()
  })
})

describe("computeHeatmap", () => {
  it("counts each day of the person's own calendar (R14)", () => {
    // 01:00 on the 23rd in Shanghai is still the 22nd in UTC.
    const now = Date.UTC(2026, 11, 22, 17)
    const heat = computeHeatmap([now, now, now - 2 * 3_600_000, 0], 3, now, "Asia/Shanghai")
    expect(heat).toEqual([
      { day: "2026-12-21", count: 0 },
      { day: "2026-12-22", count: 1 },
      { day: "2026-12-23", count: 2 },
    ])
  })

  it("has every day once across a clock change", () => {
    const now = Date.UTC(2026, 9, 26, 12)
    const days = computeHeatmap([], 5, now, "Europe/Berlin").map((cell) => cell.day)
    expect(days).toEqual(["2026-10-22", "2026-10-23", "2026-10-24", "2026-10-25", "2026-10-26"])
  })

  it("is counted from everything saved, not only from what the report was written from", async () => {
    mockList.mockResolvedValue([mem("a", "the same note", NOW), mem("b", "the same note", NOW - 1)])
    const { items, activity } = await collectRadarItems({ now: NOW })
    expect(items).toHaveLength(1)
    expect(activity).toEqual([NOW, NOW - 1])
  })
})
