import type { ChatSession, SessionFolder } from "@cognia/agent-config-types"

import type { ConversationSection } from "@/lib/chat/conversation-list-model"
import {
  freezeConversationLayout,
  mergeFrozenOrder,
  projectFrozenSections,
} from "@/lib/chat/conversation-order-freeze"

function row(id: string, overrides: Partial<ChatSession> = {}): ChatSession {
  return { id, title: id, createdAt: 0, updatedAt: 0, ...overrides } as ChatSession
}

function dateSection(bucket: "today" | "yesterday", ids: string[]): ConversationSection {
  return { kind: "date", bucket, sessions: ids.map((id) => row(id)) }
}

function folderSection(id: string, ids: string[]): ConversationSection {
  return {
    kind: "folder",
    folder: { id, name: id, order: 0, createdAt: 0, updatedAt: 0 } as SessionFolder,
    sessions: ids.map((r) => row(r)),
    collapsed: false,
  }
}

function groupSection(axis: "team" | "workspace", id: string, ids: string[]): ConversationSection {
  return {
    kind: "group",
    axis,
    group: { id, name: id },
    sessions: ids.map((r) => row(r)),
    collapsed: false,
  }
}

describe("mergeFrozenOrder", () => {
  it("passes the live order straight through when nothing is frozen", () => {
    const live = ["a", "b"]
    expect(mergeFrozenOrder([], live)).toBe(live)
  })

  it("returns the live array itself when it already agrees with the frozen order", () => {
    // Identity matters: this runs on every live-query emit and feeds memo deps.
    const live = ["a", "b", "c"]
    expect(mergeFrozenOrder(["a", "b", "c"], live)).toBe(live)
  })

  it("restores the frozen relative order of rows that moved", () => {
    // "c" got a message and jumped to the top; the reader keeps their list.
    expect(mergeFrozenOrder(["a", "b", "c"], ["c", "a", "b"])).toEqual(["a", "b", "c"])
  })

  it("drops rows that are gone rather than holding a row that opens nothing", () => {
    expect(mergeFrozenOrder(["a", "b", "c"], ["c", "a"])).toEqual(["a", "c"])
  })

  it("lets a new row through, where the live order puts it relative to the frozen ones", () => {
    // Freezing insertions would fight the new-conversation reveal.
    expect(mergeFrozenOrder(["a", "b"], ["a", "new", "b"])).toEqual(["a", "new", "b"])
  })

  it("puts a new row that precedes everything at the very top", () => {
    expect(mergeFrozenOrder(["a", "b"], ["new", "b", "a"])).toEqual(["new", "a", "b"])
  })

  it("keeps several new rows in their live order", () => {
    expect(mergeFrozenOrder(["a"], ["n1", "n2", "a", "n3"])).toEqual(["n1", "n2", "a", "n3"])
  })

  it("handles a live order with nothing in common with the frozen one", () => {
    expect(mergeFrozenOrder(["a", "b"], ["x", "y"])).toEqual(["x", "y"])
  })

  it("emits every live id exactly once, whatever the churn", () => {
    const frozen = ["a", "b", "c", "d"]
    const live = ["d", "n1", "b", "n2", "a"]
    const out = mergeFrozenOrder(frozen, live)
    expect([...out].sort()).toEqual([...live].sort())
    expect(new Set(out).size).toBe(out.length)
  })

  it("is idempotent — re-merging its own output changes nothing", () => {
    const once = mergeFrozenOrder(["a", "b", "c"], ["c", "a", "b"])
    expect(mergeFrozenOrder(["a", "b", "c"], once)).toEqual(once)
  })
})

describe("projectFrozenSections", () => {
  it("hands back the live sections when nothing is frozen", () => {
    const live = [dateSection("today", ["a"])]
    expect(projectFrozenSections({ sections: [] }, live)).toEqual(live)
  })

  it("keeps a row in the bucket it was shown in when activity moves it", () => {
    // The loudest symptom under date grouping: the row you were reaching for is
    // not merely lower down, it has left the section entirely.
    const frozen = freezeConversationLayout([
      dateSection("today", ["a"]),
      dateSection("yesterday", ["b"]),
    ])
    const live = [dateSection("today", ["b", "a"])]
    const out = projectFrozenSections(frozen, live)
    expect(out.map((s) => [s.kind, s.sessions.map((r) => r.id)])).toEqual([
      ["date", ["a"]],
      ["date", ["b"]],
    ])
  })

  it("restores the frozen order inside a section", () => {
    const frozen = freezeConversationLayout([dateSection("today", ["a", "b", "c"])])
    const live = [dateSection("today", ["c", "a", "b"])]
    expect(projectFrozenSections(frozen, live)[0]!.sessions.map((r) => r.id)).toEqual([
      "a",
      "b",
      "c",
    ])
  })

  it("lets a new conversation through at its live position", () => {
    // Freezing insertions would fight the new-conversation reveal, which has to
    // be able to show a chat the user just created.
    const frozen = freezeConversationLayout([dateSection("today", ["a", "b"])])
    const live = [dateSection("today", ["new", "a", "b"])]
    expect(projectFrozenSections(frozen, live)[0]!.sessions.map((r) => r.id)).toEqual([
      "new",
      "a",
      "b",
    ])
  })

  it("drops a deleted row at once rather than leaving one that opens nothing", () => {
    const frozen = freezeConversationLayout([dateSection("today", ["a", "b"])])
    const live = [dateSection("today", ["a"])]
    expect(projectFrozenSections(frozen, live)[0]!.sessions.map((r) => r.id)).toEqual(["a"])
  })

  it("drops a frozen section that has emptied out", () => {
    const frozen = freezeConversationLayout([
      dateSection("today", ["a"]),
      dateSection("yesterday", ["b"]),
    ])
    const live = [dateSection("today", ["a"])]
    expect(projectFrozenSections(frozen, live)).toHaveLength(1)
  })

  it("keeps an emptied folder section — the model always emits those", () => {
    const frozen = freezeConversationLayout([folderSection("f1", ["a"])])
    const live = [folderSection("f1", [])]
    const out = projectFrozenSections(frozen, live)
    expect(out).toHaveLength(1)
    expect(out[0]!.sessions).toEqual([])
  })

  it("drops an emptied group section by default", () => {
    // A group that no longer holds anything is not a list entity — outside the
    // scope tree it has no header worth holding under the pointer.
    const frozen = freezeConversationLayout([groupSection("workspace", "w1", ["a"])])
    const live = [groupSection("workspace", "w1", [])]
    expect(projectFrozenSections(frozen, live)).toHaveLength(0)
  })

  it("holds an emptied group when preserveEmptyGroups is on — the scope-tree headers", () => {
    // A squad header is navigation chrome: folding, its context menu and its
    // "new conversation" affordance stay put even while every row inside is
    // filtering or archiving out from under the pointer.
    const frozen = freezeConversationLayout([groupSection("team", "t1", ["a"])])
    const live = [groupSection("team", "t1", [])]
    const out = projectFrozenSections(frozen, live, { preserveEmptyGroups: true })
    expect(out).toHaveLength(1)
    expect(out[0]!.sessions).toEqual([])
  })

  it("appends a section that only the live model has", () => {
    const frozen = freezeConversationLayout([dateSection("today", ["a"])])
    const live = [dateSection("today", ["a"]), dateSection("yesterday", ["b"])]
    expect(projectFrozenSections(frozen, live).map((s) => s.sessions.map((r) => r.id))).toEqual([
      ["a"],
      ["b"],
    ])
  })

  it("places a new section where the live model puts it, not after everything", () => {
    const frozen = freezeConversationLayout([dateSection("today", ["a"])])
    const live: ConversationSection[] = [
      { kind: "working", sessions: [row("w")] },
      dateSection("today", ["a"]),
    ]
    expect(projectFrozenSections(frozen, live).map((s) => s.kind)).toEqual(["working", "date"])
  })

  it("keeps a row where it was shown when the live model lifts it into a new section", () => {
    // The live band (ADR-0270 §4): a conversation that starts needing you while
    // the pointer is over the list stays put and is not listed twice; the band
    // takes it once the hold ends.
    const frozen = freezeConversationLayout([dateSection("today", ["a", "b"])])
    const live: ConversationSection[] = [
      { kind: "needs-you", sessions: [row("a")] },
      dateSection("today", ["b"]),
    ]
    const out = projectFrozenSections(frozen, live)
    expect(out.map((s) => [s.kind, s.sessions.map((r) => r.id)])).toEqual([["date", ["a", "b"]]])
  })

  it("shows a new section's rows the freeze has not placed", () => {
    const frozen = freezeConversationLayout([dateSection("today", ["a"])])
    const live: ConversationSection[] = [
      { kind: "needs-you", sessions: [row("a"), row("new")] },
      dateSection("today", []),
    ]
    const out = projectFrozenSections(frozen, live)
    expect(out.map((s) => [s.kind, s.sessions.map((r) => r.id)])).toEqual([
      ["needs-you", ["new"]],
      ["date", ["a"]],
    ])
  })

  it("uses fresh row data, so a rename or a new unread badge still lands", () => {
    // Positions are frozen; the rows themselves are not.
    const frozen = freezeConversationLayout([dateSection("today", ["a"])])
    const live: ConversationSection[] = [
      { kind: "date", bucket: "today", sessions: [row("a", { title: "renamed" })] },
    ]
    expect(projectFrozenSections(frozen, live)[0]!.sessions[0]!.title).toBe("renamed")
  })

  it("carries the live section's own metadata, so a collapse toggle still works", () => {
    const frozen = freezeConversationLayout([folderSection("f1", ["a"])])
    const live = [{ ...folderSection("f1", ["a"]), collapsed: true } as ConversationSection]
    const out = projectFrozenSections(frozen, live)[0]!
    expect(out.kind === "folder" && out.collapsed).toBe(true)
  })

  it("never duplicates or loses a live row", () => {
    const frozen = freezeConversationLayout([
      dateSection("today", ["a", "b"]),
      dateSection("yesterday", ["c"]),
    ])
    const live = [dateSection("today", ["c", "new", "a"]), dateSection("yesterday", ["b"])]
    const ids = projectFrozenSections(frozen, live).flatMap((s) => s.sessions.map((r) => r.id))
    expect([...ids].sort()).toEqual(["a", "b", "c", "new"])
    expect(new Set(ids).size).toBe(ids.length)
  })
})

// Activity never touches a folder: a person made it, filled it or deleted it, and
// waits to see that happen.
describe("folders are never held", () => {
  const shape = (sections: readonly ConversationSection[]) =>
    sections.map((s) => [
      s.kind === "folder" ? s.folder.id : s.kind,
      s.sessions.map((r) => r.id).join(),
    ])
  const project = (shown: ConversationSection[], live: ConversationSection[]) =>
    shape(projectFrozenSections(freezeConversationLayout(shown), live))
  const recent = (...ids: string[]): ConversationSection => ({
    kind: "recent",
    sessions: ids.map((id) => row(id)),
  })
  const band = (...ids: string[]): ConversationSection => ({
    kind: "needs-you",
    sessions: ids.map((id) => row(id)),
  })

  it("drops a deleted folder at once, empty or not, and lets its rows go home", () => {
    expect(project([folderSection("f1", []), recent("a")], [recent("a")])).toEqual([
      ["recent", "a"],
    ])
    expect(project([folderSection("f1", ["b"]), recent("a")], [recent("a", "b")])).toEqual([
      ["recent", "a,b"],
    ])
  })

  it("shows a new folder with the row that was just filed in it", () => {
    expect(project([recent("a", "b")], [folderSection("f1", ["b"]), recent("a")])).toEqual([
      ["f1", "b"],
      ["recent", "a"],
    ])
  })

  it("moves a row between folders, and out of one, as it is refiled", () => {
    const shown = [folderSection("f1", ["a"]), folderSection("f2", []), recent("b")]
    expect(
      project(shown, [folderSection("f1", []), folderSection("f2", ["a"]), recent("b")])
    ).toEqual([
      ["f1", ""],
      ["f2", "a"],
      ["recent", "b"],
    ])
    expect(
      project(shown, [folderSection("f1", []), folderSection("f2", []), recent("a", "b")])
    ).toEqual([
      ["f1", ""],
      ["f2", ""],
      ["recent", "a,b"],
    ])
  })

  it("follows a new folder order", () => {
    expect(
      project(
        [folderSection("f1", ["a"]), folderSection("f2", ["b"]), recent("c")],
        [folderSection("f2", ["b"]), folderSection("f1", ["a"]), recent("c")]
      )
    ).toEqual([
      ["f2", "b"],
      ["f1", "a"],
      ["recent", "c"],
    ])
  })

  it("still holds a filed row that starts or stops needing you", () => {
    expect(project([folderSection("f1", ["a"])], [band("a"), folderSection("f1", [])])).toEqual([
      ["f1", "a"],
    ])
    expect(project([band("a"), folderSection("f1", [])], [folderSection("f1", ["a"])])).toEqual([
      ["needs-you", "a"],
      ["f1", ""],
    ])
  })

  it("holds a filed row that is pinned, like any other", () => {
    const pinned: ConversationSection = { kind: "pinned", sessions: [row("a")] }
    expect(project([folderSection("f1", ["a"])], [pinned, folderSection("f1", [])])).toEqual([
      ["f1", "a"],
    ])
    expect(project([pinned, folderSection("f1", [])], [folderSection("f1", ["a"])])).toEqual([
      ["pinned", "a"],
      ["f1", ""],
    ])
  })

  it("shows a new folder even while the row filed in it is held elsewhere", () => {
    expect(project([band("a")], [folderSection("f1", ["a"])])).toEqual([
      ["needs-you", "a"],
      ["f1", ""],
    ])
  })
})

describe("projectFrozenSections over date-split groups", () => {
  function splitGroup(id: string, runs: Array<["today" | "yesterday" | "older", string[]]>) {
    const scope = `team:${id}`
    const dateRuns = runs.map(([bucket, ids]) => ({
      kind: "date" as const,
      bucket,
      scope,
      sessions: ids.map((r) => row(r)),
    }))
    return {
      kind: "group",
      axis: "team",
      group: { id, name: id },
      collapsed: false,
      dateRuns,
      sessions: dateRuns.flatMap((r) => r.sessions),
    } as ConversationSection
  }
  const runsOf = (section: ConversationSection) =>
    section.kind === "group"
      ? section.dateRuns!.map((r) => [r.bucket, r.sessions.map((s) => s.id)])
      : null

  it("holds a row in the run it was shown in", () => {
    // `b` picks up a message while the pointer is over the list: live, it is
    // Today's; held, it stays under Yesterday where the reader was aiming.
    const frozen = freezeConversationLayout([
      splitGroup("t1", [
        ["today", ["a"]],
        ["yesterday", ["b", "c"]],
      ]),
    ])
    const live = [
      splitGroup("t1", [
        ["today", ["b", "a"]],
        ["yesterday", ["c"]],
      ]),
    ]
    const out = projectFrozenSections(frozen, live)
    expect(out).toHaveLength(1)
    expect(runsOf(out[0]!)).toEqual([
      ["today", ["a"]],
      ["yesterday", ["b", "c"]],
    ])
    expect(out[0]!.sessions.map((s) => s.id)).toEqual(["a", "b", "c"])
  })

  it("lets a new run in, placed by the header order", () => {
    const frozen = freezeConversationLayout([splitGroup("t1", [["older", ["a"]]])])
    const live = [
      splitGroup("t1", [
        ["today", ["new"]],
        ["older", ["a"]],
      ]),
    ]
    expect(runsOf(projectFrozenSections(frozen, live)[0]!)).toEqual([
      ["today", ["new"]],
      ["older", ["a"]],
    ])
    expect(
      runsOf(
        projectFrozenSections(frozen, live, {
          bucketOrder: ["older", "prev30", "prev7", "yesterday", "today"],
        })[0]!
      )
    ).toEqual([
      ["older", ["a"]],
      ["today", ["new"]],
    ])
  })

  it("keeps an emptied squad's header only when empty groups are preserved", () => {
    const frozen = freezeConversationLayout([splitGroup("t1", [["today", ["a"]]])])
    const live = [{ ...splitGroup("t1", []), dateRuns: [] } as ConversationSection]
    expect(projectFrozenSections(frozen, live)).toEqual([])
    const kept = projectFrozenSections(frozen, live, { preserveEmptyGroups: true })
    expect(kept).toHaveLength(1)
    expect(kept[0]!.sessions).toEqual([])
  })
})
