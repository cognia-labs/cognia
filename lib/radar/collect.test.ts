import { collectRadarItems, computeHeatmap } from "./collect"
import { listMemories } from "@/lib/db/memories"
import type { Memory } from "@cognia/plugin-contract/types/memory/memory"
import type { RadarDataItem } from "@cognia/plugin-contract/types/radar/index"

jest.mock("@/lib/db/memories", () => ({ listMemories: jest.fn() }))
jest.mock("@/lib/db/captured-items", () => ({ listCapturedItemsSince: jest.fn(async () => []) }))
const mockList = listMemories as jest.Mock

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

beforeEach(() => jest.clearAllMocks())

describe("collectRadarItems", () => {
  it("maps in-window memories and drops out-of-window ones", async () => {
    mockList.mockResolvedValue([
      mem("recent", "learned about vector databases today", NOW - 86_400_000),
      mem("old", "ancient note", NOW - 40 * 86_400_000),
    ])
    const out = await collectRadarItems({ windowDays: 14, now: NOW })
    expect(out.map((i) => i.id)).toEqual(["recent"])
    expect(out[0].source).toBe("memory")
  })

  it("drops items that would leak PII", async () => {
    mockList.mockResolvedValue([
      mem("clean", "notes about rust ownership", NOW),
      mem("leak", "email me at bob@example.com", NOW),
    ])
    const out = await collectRadarItems({ windowDays: 14, now: NOW })
    expect(out.map((i) => i.id)).toEqual(["clean"])
  })

  // X13: the request carries each text with its whitespace collapsed, which
  // joins a phone number the stored text splits across lines.
  it("drops an item whose collapsed text would leak PII", async () => {
    mockList.mockResolvedValue([
      mem("clean", "notes about rust ownership", NOW),
      mem("split", "call +86 138\n1234\n5678 tomorrow", NOW),
    ])
    const out = await collectRadarItems({ windowDays: 14, now: NOW })
    expect(out.map((i) => i.id)).toEqual(["clean"])
  })

  it("folds in extra items (captures)", async () => {
    mockList.mockResolvedValue([])
    const extra: RadarDataItem[] = [
      { id: "cap1", text: "saved article about kubernetes", source: "capture", at: NOW },
    ]
    const out = await collectRadarItems({ windowDays: 14, now: NOW, extra })
    expect(out.map((i) => i.id)).toEqual(["cap1"])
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
    const out = await collectRadarItems({ windowDays: 14, now: NOW })
    expect(out.map((i) => i.id)).toEqual(["valid", "proc-verified"])
  })

  it("includes local high-value obligations and PII-filters them (F6)", async () => {
    mockList.mockResolvedValue([])
    const out = await collectRadarItems({
      windowDays: 14,
      now: NOW,
      loadObligations: async () => [
        {
          id: "draft:d1",
          text: "Pending outbound draft awaiting approval: Q4 launch update",
          source: "obligation",
          at: NOW - 1000,
          importance: 8,
          kind: "pending-draft",
        },
        {
          id: "draft:pii",
          text: "Pending outbound draft to secret@example.com",
          source: "obligation",
          at: NOW - 500,
          importance: 8,
          kind: "pending-draft",
        },
      ],
    })
    expect(out.map((i) => i.id)).toEqual(["draft:d1"])
    expect(out[0]?.source).toBe("obligation")
  })

  it("collects opted-in external personal sources and respects per-source toggles (F6)", async () => {
    mockList.mockResolvedValue([])
    const loadExternalSignals = jest.fn(async () => [
      {
        id: "ext:gmail:email:m1",
        text: "Unread email awaiting reply (Gmail): Launch checklist",
        source: "external" as const,
        at: NOW - 1000,
        importance: 8,
        kind: "external-email",
      },
    ])

    // When all external sources are disabled, loader is never invoked.
    const disabled = await collectRadarItems({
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
    })
    expect(loadExternalSignals).toHaveBeenCalledWith({ gmail: true, lark: false }, NOW, undefined)
    expect(enabled.map((i) => i.id)).toEqual(["ext:gmail:email:m1"])
    expect(enabled[0]?.source).toBe("external")
  })
})

describe("collectRadarItems Wave 7 phone & credential-path scrubbing (Decision 2)", () => {
  it("scrubs phone numbers and credential paths from surviving obligations while still dropping strong PII leaks", async () => {
    mockList.mockResolvedValue([])
    const items = await collectRadarItems({
      windowDays: 14,
      now: NOW,
      loadObligations: async () => [
        {
          id: "draft:phone-path",
          text: "Follow up at 13800138000 about ~/.ssh/id_rsa rotation",
          source: "obligation",
          at: NOW - 1000,
          importance: 9,
          kind: "pending-draft",
        },
        {
          id: "draft:email-leak",
          text: "Send contract to bob@example.com",
          source: "obligation",
          at: NOW - 1000,
          importance: 9,
          kind: "pending-draft",
        },
      ],
    })
    expect(items.map((i) => i.id)).toEqual(["draft:phone-path"])
    expect(items[0]?.text).not.toContain("13800138000")
    expect(items[0]?.text).not.toContain(".ssh/id_rsa")
  })
})

describe("computeHeatmap", () => {
  it("produces one cell per window day with correct counts", () => {
    const items: RadarDataItem[] = [
      { id: "a", text: "x", source: "memory", at: NOW },
      { id: "b", text: "y", source: "memory", at: NOW },
      { id: "c", text: "z", source: "memory", at: NOW - 86_400_000 },
    ]
    const heat = computeHeatmap(items, 3, NOW)
    expect(heat).toHaveLength(3)
    const today = new Date(NOW).toISOString().slice(0, 10)
    expect(heat.find((h) => h.day === today)?.count).toBe(2)
  })
})
