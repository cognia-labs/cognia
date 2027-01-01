import { visibleThread, type BranchedMessage } from "./branch-visibility"
import {
  idsCutAfter,
  planMessageRemoval,
  planThreadTruncation,
  withoutRemoved,
} from "./thread-removal"

type Meta = { branchGroupId?: string; branchIndex?: number; branchOwnerId?: string }
const row = (id: string, metadata?: Meta): BranchedMessage => ({
  id,
  role: id.startsWith("u") ? "user" : "assistant",
  ...(metadata ? { metadata } : {}),
})
const shown = (rows: BranchedMessage[], picks: Record<string, string>) =>
  visibleThread(rows, picks).map((r) => r.id)

// One question asked twice: u1 → a1, and its edit u2 → a2.
const twoVersions = [
  row("u1", { branchGroupId: "g", branchIndex: 0 }),
  row("a1", { branchOwnerId: "u1" }),
  row("u2", { branchGroupId: "g", branchIndex: 1 }),
  row("a2", { branchOwnerId: "u2" }),
]

describe("planThreadTruncation", () => {
  it("removes nothing of the other version of an earlier question", () => {
    expect(planThreadTruncation(twoVersions, { g: "u1" }, "a1")).toEqual({
      ids: ["a1"],
      visibleIds: ["a1"],
      otherVersionRemains: false,
    })
  })

  it("keeps the anchor's other version and says so", () => {
    expect(planThreadTruncation(twoVersions, { g: "u1" }, "u1")).toEqual({
      ids: ["u1", "a1"],
      visibleIds: ["u1", "a1"],
      otherVersionRemains: true,
    })
  })

  it("takes every version, and what hangs off it, of a message after the anchor", () => {
    const rows = [row("u0"), row("a0"), ...twoVersions]
    const plan = planThreadTruncation(rows, { g: "u1" }, "a0")
    expect(plan?.ids).toEqual(["a0", "u1", "a1", "u2", "a2"])
    expect(plan?.visibleIds).toEqual(["a0", "u1", "a1"])
  })

  it("follows the list's order, not the clock, so a tied earlier row stays", () => {
    const rows = [row("u1"), row("a"), row("b"), row("c")].map((r) => ({ ...r, createdAt: 7 }))
    expect(planThreadTruncation(rows, {}, "b")?.ids).toEqual(["b", "c"])
    expect(planThreadTruncation(rows, {}, "a", { inclusive: false })?.ids).toEqual(["b", "c"])
  })

  it("has no plan for a message the thread does not show", () => {
    expect(planThreadTruncation(twoVersions, { g: "u1" }, "a2")).toBeNull()
    expect(planThreadTruncation(twoVersions, { g: "u1" }, "gone")).toBeNull()
  })
})

describe("planMessageRemoval", () => {
  it("takes a version's own replies, so they never show under the other one", () => {
    const plan = planMessageRemoval(twoVersions, "u2")!
    expect(plan).toEqual({ ids: ["u2", "a2"], adopt: [] })
    const left = twoVersions.filter((r) => !plan.ids.includes(r.id))
    expect(shown(left, { g: "u2" })).toEqual(["u1", "a1"])
  })

  it("leaves the continuation of an only version in the thread", () => {
    const rows = [
      row("u1", { branchGroupId: "g", branchIndex: 0, branchOwnerId: "u0" }),
      row("a1", { branchOwnerId: "u1" }),
    ]
    expect(planMessageRemoval(rows, "u1")).toEqual({
      ids: ["u1"],
      adopt: [{ id: "a1", ownerId: "u0" }],
    })
  })

  it("removes one message of an unbranched thread and nothing else", () => {
    expect(planMessageRemoval([row("u1"), row("a1")], "u1")).toEqual({ ids: ["u1"], adopt: [] })
    expect(planMessageRemoval([row("u1")], "gone")).toBeNull()
  })
})

describe("idsCutAfter", () => {
  it("cuts the version shown, everything when no message is named", () => {
    expect(idsCutAfter(twoVersions, { g: "u1" }, "u1")).toEqual(["a1"])
    expect(idsCutAfter(twoVersions, {}, undefined)).toEqual(["u1", "a1", "u2", "a2"])
    expect(idsCutAfter(twoVersions, { g: "u1" }, "a2")).toBeNull()
  })
})

describe("withoutRemoved", () => {
  it("drops what went and re-parents what stayed", () => {
    const rows = [
      row("u1", { branchGroupId: "g", branchIndex: 0 }),
      row("a1", { branchOwnerId: "u1" }),
      row("u9"),
    ]
    const left = withoutRemoved(rows, planMessageRemoval(rows, "u1")!)
    expect(left).toEqual([{ id: "a1", role: "assistant", metadata: {} }, row("u9")])
    expect(left[1]).toBe(rows[2])
  })
})
