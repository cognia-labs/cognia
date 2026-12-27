import type { IssueActor, IssueStatus } from "@cognia/plugin-contract/types/issues/index"
import { statusCategoryOf } from "@cognia/plugin-contract/types/issues/index"
import type { UnifiedIssueItem } from "@/types/issues/unified"
import {
  FULL_ISSUE_CAPABILITIES,
  makeUnifiedIssueId,
  READ_ONLY_ISSUE_CAPABILITIES,
} from "@/types/issues/unified"
import {
  actorKey,
  applyIssueFilter,
  buildIssueColumns,
  buildIssueGroups,
  buildIssueSwimlanes,
  collectIssueFilterOptions,
  columnDropId,
  countActiveIssueFilters,
  EMPTY_ISSUE_FILTER,
  isIssueFilterActive,
  ISSUE_BOARD_COLUMN_ORDER,
  issueRunHint,
  parseDndId,
  placeInIssueColumn,
  reorderIssueColumn,
  resolveIssueDrop,
  resolveIssueDropPreview,
  sortIssueColumn,
} from "./board-model"

const AT_REST = { runActive: false }

let seq = 0
function item(over: Partial<UnifiedIssueItem> = {}): UnifiedIssueItem {
  seq += 1
  const kind = over.kind ?? "local"
  const sourceId = over.sourceId ?? `s${seq}`
  const status: IssueStatus = over.status ?? "todo"
  return {
    unifiedId: makeUnifiedIssueId(kind, sourceId),
    kind,
    sourceId,
    identifier: `KEY-${seq}`,
    title: `Issue ${seq}`,
    status,
    statusCategory: statusCategoryOf(status),
    priority: "none",
    labelIds: [],
    order: 0,
    createdAt: seq,
    updatedAt: seq,
    origin: { deepLinkHref: `/issues?id=${sourceId}` },
    capabilities: kind === "local" ? FULL_ISSUE_CAPABILITIES : READ_ONLY_ISSUE_CAPABILITIES,
    ...over,
  }
}

const HUMAN: IssueActor = { kind: "human" }
const AGENT: IssueActor = { kind: "agent", id: "a1" }

beforeEach(() => {
  seq = 0
})

describe("actorKey", () => {
  it("collapses the id-less local human to one stable key", () => {
    expect(actorKey(HUMAN)).toBe("human:self")
  })

  it("distinguishes actors of the same kind", () => {
    expect(actorKey(AGENT)).toBe("agent:a1")
    expect(actorKey({ kind: "agent", id: "a2" })).toBe("agent:a2")
  })

  it("distinguishes an agent from a team with the same id", () => {
    expect(actorKey({ kind: "agent", id: "x" })).not.toBe(actorKey({ kind: "team", id: "x" }))
  })

  it("returns null for no assignee", () => {
    expect(actorKey(undefined)).toBeNull()
  })
})

describe("filtering", () => {
  it("treats the empty filter as inactive and returns a copy", () => {
    const items = [item()]
    expect(isIssueFilterActive(EMPTY_ISSUE_FILTER)).toBe(false)
    const result = applyIssueFilter(items, EMPTY_ISSUE_FILTER)
    expect(result).toEqual(items)
    expect(result).not.toBe(items)
  })

  it("matches the query against identifier, title and description", () => {
    const items = [
      item({ identifier: "MERC-1", title: "alpha" }),
      item({ identifier: "COG-2", title: "beta", description: "mentions alpha" }),
      item({ identifier: "COG-3", title: "gamma" }),
    ]
    expect(
      applyIssueFilter(items, { ...EMPTY_ISSUE_FILTER, query: "alpha" }).map((i) => i.identifier)
    ).toEqual(["MERC-1", "COG-2"])
    expect(
      applyIssueFilter(items, { ...EMPTY_ISSUE_FILTER, query: "merc" }).map((i) => i.identifier)
    ).toEqual(["MERC-1"])
  })

  it("keeps an issue carrying ANY of the selected labels", () => {
    const items = [item({ labelIds: ["bug"] }), item({ labelIds: ["chore"] }), item()]
    expect(
      applyIssueFilter(items, { ...EMPTY_ISSUE_FILTER, labelIds: ["bug", "docs"] })
    ).toHaveLength(1)
  })

  it("filters by priority, source and delivery container", () => {
    const items = [
      item({ priority: "urgent", kind: "local", issueProjectId: "p1" }),
      item({ priority: "low", kind: "github", issueProjectId: "p2" }),
    ]
    expect(applyIssueFilter(items, { ...EMPTY_ISSUE_FILTER, priorities: ["urgent"] })).toHaveLength(
      1
    )
    expect(applyIssueFilter(items, { ...EMPTY_ISSUE_FILTER, sources: ["github"] })).toHaveLength(1)
    expect(
      applyIssueFilter(items, { ...EMPTY_ISSUE_FILTER, issueProjectIds: ["p1"] })
    ).toHaveLength(1)
  })

  it("drops unassigned issues when an assignee facet is engaged", () => {
    const items = [item({ assignee: AGENT }), item()]
    expect(
      applyIssueFilter(items, { ...EMPTY_ISSUE_FILTER, assignees: ["agent:a1"] })
    ).toHaveLength(1)
  })

  it("drops container-less issues when a container facet is engaged", () => {
    const items = [item({ issueProjectId: "p1" }), item()]
    expect(
      applyIssueFilter(items, { ...EMPTY_ISSUE_FILTER, issueProjectIds: ["p1"] })
    ).toHaveLength(1)
  })

  it("ANDs facets together", () => {
    const items = [
      item({ priority: "urgent", labelIds: ["bug"] }),
      item({ priority: "urgent", labelIds: ["chore"] }),
    ]
    expect(
      applyIssueFilter(items, {
        ...EMPTY_ISSUE_FILTER,
        priorities: ["urgent"],
        labelIds: ["bug"],
      })
    ).toHaveLength(1)
  })

  it("counts engaged facets for the toolbar badge, ignoring a blank query", () => {
    expect(countActiveIssueFilters(EMPTY_ISSUE_FILTER)).toBe(0)
    expect(countActiveIssueFilters({ ...EMPTY_ISSUE_FILTER, query: "   " })).toBe(0)
    expect(
      countActiveIssueFilters({ ...EMPTY_ISSUE_FILTER, query: "a", priorities: ["low"] })
    ).toBe(2)
  })

  it("collects the distinct facet values actually present", () => {
    const options = collectIssueFilterOptions([
      item({ labelIds: ["bug"], assignee: AGENT, issueProjectId: "p1" }),
      item({ labelIds: ["bug", "chore"], kind: "github", issueProjectId: "p2" }),
    ])
    expect(options.labelIds).toEqual(["bug", "chore"])
    expect(options.assignees).toEqual([{ key: "agent:a1", actor: AGENT }])
    expect(options.sources).toEqual(["github", "local"])
    expect(options.issueProjectIds).toEqual(["p1", "p2"])
  })
})

describe("buildIssueColumns", () => {
  it("returns every column in canonical order even when empty", () => {
    const columns = buildIssueColumns([])
    expect(columns.map((c) => c.status)).toEqual([...ISSUE_BOARD_COLUMN_ORDER])
    expect(columns.every((c) => c.items.length === 0)).toBe(true)
  })

  it("routes each item to its own column", () => {
    const columns = buildIssueColumns([item({ status: "done" }), item({ status: "backlog" })])
    expect(columns.find((c) => c.status === "done")!.items).toHaveLength(1)
    expect(columns.find((c) => c.status === "backlog")!.items).toHaveLength(1)
  })
})

describe("sortIssueColumn", () => {
  it("orders by manual order first", () => {
    const sorted = sortIssueColumn([item({ order: 2 }), item({ order: 0 }), item({ order: 1 })])
    expect(sorted.map((i) => i.order)).toEqual([0, 1, 2])
  })

  it("breaks ties on recency, then id, and does not mutate the input", () => {
    const input = [
      item({ sourceId: "b", order: 0, updatedAt: 5 }),
      item({ sourceId: "a", order: 0, updatedAt: 9 }),
    ]
    const snapshot = [...input]
    expect(sortIssueColumn(input).map((i) => i.sourceId)).toEqual(["a", "b"])
    expect(input).toEqual(snapshot)
  })
})

describe("buildIssueSwimlanes", () => {
  it("draws one lane per assignee with the unassigned lane last, matching the list", () => {
    const items = [item({ assignee: AGENT }), item(), item({ assignee: HUMAN })]
    const lanes = buildIssueSwimlanes(items, "assignee")!
    expect(lanes.map((l) => l.key)).toEqual(["agent:a1", "human:self", ""])
    expect(lanes.map((l) => l.key)).toEqual(buildIssueGroups(items, "assignee").map((g) => g.key))
    expect(lanes.at(-1)!.itemCount).toBe(1)
  })

  it("gives every lane the six status columns, empty ones included", () => {
    const [lane] = buildIssueSwimlanes([item({ priority: "high", status: "done" })], "priority")!
    expect(lane!.key).toBe("high")
    expect(lane!.columns.map((c) => c.status)).toEqual([...ISSUE_BOARD_COLUMN_ORDER])
    expect(lane!.columns.find((c) => c.status === "done")!.items).toHaveLength(1)
    expect(lane!.columns.find((c) => c.status === "todo")!.items).toEqual([])
  })

  it("orders priority lanes by urgency and puts the no-project lane last", () => {
    expect(
      buildIssueSwimlanes(
        [item({ priority: "low" }), item({ priority: "urgent" })],
        "priority"
      )!.map((l) => l.key)
    ).toEqual(["urgent", "low"])
    expect(
      buildIssueSwimlanes(
        [item({ issueProjectId: undefined }), item({ issueProjectId: "p1" })],
        "project"
      )!.map((l) => l.key)
    ).toEqual(["p1", ""])
  })

  it("draws no lanes for status or none, nor for an empty board", () => {
    expect(buildIssueSwimlanes([item()], "status")).toBeNull()
    expect(buildIssueSwimlanes([item()], "none")).toBeNull()
    expect(buildIssueSwimlanes([], "assignee")).toBeNull()
  })
})

describe("buildIssueGroups", () => {
  it("returns a single group for `none`", () => {
    expect(buildIssueGroups([item(), item()], "none")).toHaveLength(1)
  })

  it("keeps the order items arrive in when told to, in groups, columns and lanes (audit A15)", () => {
    // Sorted by title already: Alpha before Zeta, against their manual order.
    const alpha = item({ title: "Alpha", order: 1, assignee: AGENT })
    const zeta = item({ title: "Zeta", order: 0, assignee: AGENT })
    const titles = (items: readonly UnifiedIssueItem[]) => items.map((i) => i.title)
    for (const groupBy of ["status", "none", "assignee"] as const) {
      expect(titles(buildIssueGroups([alpha, zeta], groupBy, "given")[0].items)).toEqual([
        "Alpha",
        "Zeta",
      ])
      expect(titles(buildIssueGroups([alpha, zeta], groupBy)[0].items)).toEqual(["Zeta", "Alpha"])
    }
    const todo = (columns: ReturnType<typeof buildIssueColumns>) =>
      titles(columns.find((column) => column.status === "todo")!.items)
    expect(todo(buildIssueColumns([alpha, zeta], "given"))).toEqual(["Alpha", "Zeta"])
    expect(todo(buildIssueColumns([alpha, zeta]))).toEqual(["Zeta", "Alpha"])
    expect(todo(buildIssueSwimlanes([alpha, zeta], "assignee", "given")![0].columns)).toEqual([
      "Alpha",
      "Zeta",
    ])
  })

  it("orders status groups by lifecycle, not alphabetically", () => {
    const groups = buildIssueGroups(
      [item({ status: "done" }), item({ status: "backlog" }), item({ status: "in_progress" })],
      "status"
    )
    expect(groups.map((g) => g.key)).toEqual(["backlog", "in_progress", "done"])
  })

  it("orders priority groups by urgency", () => {
    const groups = buildIssueGroups(
      [item({ priority: "low" }), item({ priority: "urgent" }), item({ priority: "medium" })],
      "priority"
    )
    expect(groups.map((g) => g.key)).toEqual(["urgent", "medium", "low"])
  })

  it("sinks the catch-all group to the end", () => {
    const groups = buildIssueGroups([item(), item({ assignee: AGENT })], "assignee")
    expect(groups.at(-1)!.key).toBe("")
  })

  it("groups by delivery container", () => {
    const groups = buildIssueGroups(
      [item({ issueProjectId: "p1" }), item({ issueProjectId: "p2" })],
      "project"
    )
    expect(groups.map((g) => g.key)).toEqual(["p1", "p2"])
  })
})

describe("issueRunHint", () => {
  it("counts running issues and those awaiting review", () => {
    const running = item({ status: "in_progress" })
    const hint = issueRunHint(
      [running, item({ status: "in_review" }), item({ status: "todo" })],
      new Set([running.unifiedId])
    )
    expect(hint).toEqual({ running: 1, awaitingReview: 1 })
  })

  it("is all zeroes for an empty board", () => {
    expect(issueRunHint([], new Set())).toEqual({ running: 0, awaitingReview: 0 })
  })
})

describe("dnd ids", () => {
  it("round-trips a column id", () => {
    expect(parseDndId(columnDropId("in_review"))).toEqual({ kind: "column", status: "in_review" })
  })

  it("treats anything else as a card", () => {
    expect(parseDndId("local:abc")).toEqual({ kind: "card", unifiedId: "local:abc" })
  })
})

describe("resolveIssueDrop", () => {
  function indexOf(items: UnifiedIssueItem[]) {
    return new Map(items.map((i) => [i.unifiedId, i]))
  }

  it("returns null for a no-op drop", () => {
    const a = item()
    const map = indexOf([a])
    expect(resolveIssueDrop(null, "x", map, AT_REST)).toBeNull()
    expect(resolveIssueDrop(a.unifiedId, a.unifiedId, map, AT_REST)).toBeNull()
    expect(resolveIssueDrop("local:missing", columnDropId("done"), map, AT_REST)).toBeNull()
  })

  it("returns null when a card is dropped back on its own column", () => {
    const a = item({ status: "todo" })
    expect(resolveIssueDrop(a.unifiedId, columnDropId("todo"), indexOf([a]), AT_REST)).toBeNull()
  })

  it("resolves a cross-column drop into a guarded move", () => {
    const a = item({ status: "todo" })
    expect(resolveIssueDrop(a.unifiedId, columnDropId("done"), indexOf([a]), AT_REST)).toEqual({
      type: "move",
      unifiedId: a.unifiedId,
      to: "done",
    })
  })

  it("infers the target column from the card that was dropped on", () => {
    const a = item({ status: "todo" })
    const b = item({ status: "done" })
    expect(resolveIssueDrop(a.unifiedId, b.unifiedId, indexOf([a, b]), AT_REST)).toEqual({
      type: "move",
      unifiedId: a.unifiedId,
      to: "done",
      beforeUnifiedId: b.unifiedId,
    })
  })

  it("resolves a same-column card drop into a reorder", () => {
    const a = item({ status: "todo", order: 0 })
    const b = item({ status: "todo", order: 1 })
    expect(resolveIssueDrop(a.unifiedId, b.unifiedId, indexOf([a, b]), AT_REST)).toEqual({
      type: "reorder",
      unifiedId: a.unifiedId,
      overUnifiedId: b.unifiedId,
    })
  })

  it("offers no reorder for a movable row whose order is not written from here", () => {
    const a = item({ kind: "collab", status: "todo", capabilities: FULL_ISSUE_CAPABILITIES })
    const b = item({ status: "todo" })
    expect(resolveIssueDrop(a.unifiedId, b.unifiedId, indexOf([a, b]), AT_REST)).toBeNull()
  })

  it("ignores a drop on a card the board does not hold", () => {
    const a = item({ status: "todo", order: 0 })
    expect(resolveIssueDrop(a.unifiedId, "local:elsewhere", indexOf([a]), AT_REST)).toBeNull()
  })

  it("denies a move on a federated row", () => {
    const a = item({ kind: "github", status: "todo" })
    expect(resolveIssueDrop(a.unifiedId, columnDropId("done"), indexOf([a]), AT_REST)).toEqual({
      type: "denied",
      unifiedId: a.unifiedId,
      reason: "federated-read-only",
    })
  })

  it("denies a same-column reorder on a federated row too", () => {
    const a = item({ kind: "github", status: "todo", order: 0 })
    const b = item({ kind: "github", status: "todo", order: 1 })
    expect(resolveIssueDrop(a.unifiedId, b.unifiedId, indexOf([a, b]), AT_REST)).toEqual({
      type: "denied",
      unifiedId: a.unifiedId,
      reason: "federated-read-only",
    })
  })

  it("denies moving into in_progress while a run is in flight", () => {
    const a = item({ status: "todo" })
    expect(
      resolveIssueDrop(a.unifiedId, columnDropId("in_progress"), indexOf([a]), { runActive: true })
    ).toEqual({ type: "denied", unifiedId: a.unifiedId, reason: "runtime-owned" })
  })
})

describe("reorderIssueColumn", () => {
  it("renumbers the column and returns only the rows that moved", () => {
    const a = item({ sourceId: "a", order: 0 })
    const b = item({ sourceId: "b", order: 1 })
    const c = item({ sourceId: "c", order: 2 })
    expect(reorderIssueColumn([a, b, c], c.unifiedId, 0)).toEqual([
      { sourceId: "c", order: 0 },
      { sourceId: "a", order: 1 },
      { sourceId: "b", order: 2 },
    ])
  })

  it("returns nothing when the position does not change", () => {
    const a = item({ sourceId: "a", order: 0 })
    const b = item({ sourceId: "b", order: 1 })
    expect(reorderIssueColumn([a, b], a.unifiedId, 0)).toEqual([])
  })

  it("clamps an out-of-range target index", () => {
    const a = item({ sourceId: "a", order: 0 })
    const b = item({ sourceId: "b", order: 1 })
    expect(reorderIssueColumn([a, b], a.unifiedId, 99)).toEqual([
      { sourceId: "b", order: 0 },
      { sourceId: "a", order: 1 },
    ])
  })

  it("ignores an unknown id", () => {
    expect(reorderIssueColumn([item()], "local:nope", 0)).toEqual([])
  })

  it("never emits an order write for a federated row", () => {
    const gh = item({ kind: "github", sourceId: "g", order: 0 })
    const local = item({ sourceId: "l", order: 1 })
    const changes = reorderIssueColumn([gh, local], local.unifiedId, 0)
    expect(changes.every((c) => c.sourceId === "l")).toBe(true)
  })
})

describe("placeInIssueColumn", () => {
  const moved = () => item({ sourceId: "m", status: "todo", order: 40 })
  const column = () => [
    item({ sourceId: "a", status: "done", order: 0 }),
    item({ sourceId: "hidden", status: "done", order: 1 }),
    item({ sourceId: "b", status: "done", order: 2 }),
  ]

  it("puts the card in front of the one it was dropped on", () => {
    expect(placeInIssueColumn(column(), moved(), { before: "local:a" })[0]).toEqual({
      sourceId: "m",
      order: 0,
    })
    expect(placeInIssueColumn(column(), moved(), { before: "local:b" })).toEqual([
      { sourceId: "m", order: 2 },
      { sourceId: "b", order: 3 },
    ])
  })

  it("puts the card behind an anchor, and last without one", () => {
    expect(placeInIssueColumn(column(), moved(), { after: "local:a" })).toEqual([
      { sourceId: "m", order: 1 },
      { sourceId: "hidden", order: 2 },
      { sourceId: "b", order: 3 },
    ])
    expect(placeInIssueColumn(column(), moved())).toEqual([{ sourceId: "m", order: 3 }])
    expect(placeInIssueColumn(column(), moved(), { before: "local:gone" })).toEqual([
      { sourceId: "m", order: 3 },
    ])
  })
})

describe("resolveIssueDropPreview", () => {
  function indexOf(items: UnifiedIssueItem[]) {
    return new Map(items.map((i) => [i.unifiedId, i]))
  }

  it("returns null without both ends of a drag", () => {
    const a = item()
    expect(resolveIssueDropPreview(null, columnDropId("done"), indexOf([a]), AT_REST)).toBeNull()
    expect(resolveIssueDropPreview(a.unifiedId, null, indexOf([a]), AT_REST)).toBeNull()
  })

  it("returns null for an unknown active card", () => {
    const a = item()
    expect(
      resolveIssueDropPreview("local:missing", columnDropId("done"), indexOf([a]), AT_REST)
    ).toBeNull()
  })

  it("returns null when the active id is a column, not a card", () => {
    const a = item()
    expect(
      resolveIssueDropPreview(columnDropId("todo"), columnDropId("done"), indexOf([a]), AT_REST)
    ).toBeNull()
  })

  it("appends to the end when hovering an empty column", () => {
    const a = item({ status: "todo" })
    expect(
      resolveIssueDropPreview(a.unifiedId, columnDropId("done"), indexOf([a]), AT_REST)
    ).toEqual({ status: "done", index: 0 })
  })

  it("appends after the existing cards when hovering a populated column", () => {
    const a = item({ status: "todo" })
    const b = item({ status: "done", order: 0 })
    const c = item({ status: "done", order: 1 })
    expect(
      resolveIssueDropPreview(a.unifiedId, columnDropId("done"), indexOf([a, b, c]), AT_REST)
    ).toEqual({ status: "done", index: 2 })
  })

  it("reports the hovered card's index when hovering a card", () => {
    const a = item({ status: "todo" })
    const b = item({ status: "done", order: 0 })
    const c = item({ status: "done", order: 1 })
    expect(resolveIssueDropPreview(a.unifiedId, c.unifiedId, indexOf([a, b, c]), AT_REST)).toEqual({
      status: "done",
      index: 1,
    })
  })

  it("excludes the dragged card from the target sequence", () => {
    // Dragging the FIRST card of a column onto the second: with the dragged
    // card excluded, the second card is now at index 0.
    const a = item({ status: "todo", order: 0 })
    const b = item({ status: "todo", order: 1 })
    expect(resolveIssueDropPreview(a.unifiedId, b.unifiedId, indexOf([a, b]), AT_REST)).toEqual({
      status: "todo",
      index: 0,
    })
  })

  it("previews a same-column reorder", () => {
    const a = item({ status: "todo", order: 0 })
    const b = item({ status: "todo", order: 1 })
    const c = item({ status: "todo", order: 2 })
    expect(resolveIssueDropPreview(c.unifiedId, a.unifiedId, indexOf([a, b, c]), AT_REST)).toEqual({
      status: "todo",
      index: 0,
    })
  })

  it("names the column but no place when the drop cannot choose one", () => {
    const local = item({ status: "todo" })
    const shared = item({
      kind: "collab",
      status: "todo",
      capabilities: { ...FULL_ISSUE_CAPABILITIES, canMoveProject: false },
    })
    const done = item({ status: "done" })
    const map = indexOf([local, shared, done])
    expect(resolveIssueDropPreview(local.unifiedId, done.unifiedId, map, AT_REST, "given")).toEqual(
      { status: "done", index: null }
    )
    expect(resolveIssueDropPreview(shared.unifiedId, done.unifiedId, map, AT_REST)).toEqual({
      status: "done",
      index: null,
    })
  })

  it("returns null for a federated row — it has no legal target at all", () => {
    const a = item({ kind: "github", sourceId: "o/r#1", status: "todo" })
    expect(
      resolveIssueDropPreview(a.unifiedId, columnDropId("done"), indexOf([a]), AT_REST)
    ).toBeNull()
  })

  it("returns null for a target the run guard would refuse", () => {
    const a = item({ status: "todo" })
    expect(
      resolveIssueDropPreview(a.unifiedId, columnDropId("in_progress"), indexOf([a]), {
        runActive: true,
      })
    ).toBeNull()
  })

  it("draws no indicator on exactly the columns resolveIssueDrop would refuse", () => {
    // The card's own column is excluded: dropping on your own column body is a
    // no-op for `resolveIssueDrop` but a legitimate reorder position to preview.
    const a = item({ status: "in_progress" })
    const map = indexOf([a])
    const foreign = ISSUE_BOARD_COLUMN_ORDER.filter((status) => status !== a.status)
    for (const status of foreign) {
      const drop = resolveIssueDrop(a.unifiedId, columnDropId(status), map, { runActive: true })
      const preview = resolveIssueDropPreview(a.unifiedId, columnDropId(status), map, {
        runActive: true,
      })
      expect(preview === null).toBe(drop?.type === "denied")
    }
  })

  it("still previews the card's own column, which is always a legal reorder", () => {
    const a = item({ status: "in_progress" })
    expect(
      resolveIssueDropPreview(a.unifiedId, columnDropId("in_progress"), indexOf([a]), {
        runActive: true,
      })
    ).toEqual({ status: "in_progress", index: 0 })
  })
})
