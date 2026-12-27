import type { IssueEvent } from "@cognia/plugin-contract/types/issues/index"
import { syncActorFor } from "@cognia/plugin-contract/types/issues/index"
import { lastLocalChangeAt, localEditorOf } from "./field-clock"

const HUMAN = { kind: "human" as const }

function event(
  kind: IssueEvent["kind"],
  ts: number,
  by: import("@cognia/plugin-contract/types/issues/index").IssueActor = HUMAN
): IssueEvent {
  return {
    id: `e${ts}`,
    issueId: "i1",
    kind,
    ts,
    payload: { kind, by } as unknown as IssueEvent["payload"],
  }
}

describe("lastLocalChangeAt", () => {
  it("keeps the newest change per field after the watermark", () => {
    const clock = lastLocalChangeAt(
      [
        event("created", 1),
        event("title_changed", 5),
        event("title_changed", 9),
        event("priority_changed", 7),
        event("label_added", 3),
      ],
      4
    )
    expect([...clock.entries()]).toEqual([
      ["title", 9],
      ["priority", 7],
    ])
  })

  it("ignores the sync engine's own writes", () => {
    const clock = lastLocalChangeAt(
      [event("title_changed", 5, syncActorFor("github")), event("status_changed", 6)],
      0
    )
    expect([...clock.keys()]).toEqual(["status"])
  })

  it("treats the watermark as exclusive", () => {
    expect(lastLocalChangeAt([event("title_changed", 5)], 5).size).toBe(0)
  })

  it("counts keeping the local side of a conflict, however old the conflict is", () => {
    const conflict = {
      ...event("sync_conflict", 2, syncActorFor("github")),
      payload: { kind: "sync_conflict", field: "title", by: syncActorFor("github") } as never,
    }
    const resolved = (kept: "local" | "remote"): IssueEvent => ({
      ...event("sync_conflict_resolved", 9),
      payload: {
        kind: "sync_conflict_resolved",
        conflictEventId: conflict.id,
        kept,
        by: HUMAN,
      } as never,
    })
    expect([...lastLocalChangeAt([conflict, resolved("local")], 5)]).toEqual([["title", 9]])
    expect(lastLocalChangeAt([conflict, resolved("remote")], 5).size).toBe(0)
    expect(lastLocalChangeAt([resolved("local")], 5).size).toBe(0)
  })

  it("can count only what a person did", () => {
    const events = [event("status_changed", 5, { kind: "agent" }), event("title_changed", 6)]
    expect([...lastLocalChangeAt(events, 0, "person").keys()]).toEqual(["title"])
  })
})

describe("localEditorOf (ADR-0239)", () => {
  const AGENT = { kind: "agent" as const, id: "agent-1" }
  const fields = new Set(["title", "status"] as const)

  it("is a person when every edit to the fields was a person's", () => {
    expect(localEditorOf([event("title_changed", 5), event("status_changed", 6)], 0, fields)).toBe(
      "person"
    )
  })

  it("is automation when any edit to the fields was an agent's, or names nobody", () => {
    expect(
      localEditorOf([event("title_changed", 5), event("status_changed", 6, AGENT)], 0, fields)
    ).toBe("automation")
    const anonymous = { ...event("title_changed", 5), payload: { kind: "title_changed" } }
    expect(localEditorOf([anonymous as unknown as IssueEvent], 0, fields)).toBe("automation")
  })

  it("ignores the sync engine's own events, older edits and other fields", () => {
    const events = [
      event("title_changed", 2, AGENT),
      event("title_changed", 5, syncActorFor("github", "GitHub")),
      event("priority_changed", 6, AGENT),
      event("status_changed", 7),
    ]
    expect(localEditorOf(events, 3, fields)).toBe("person")
  })

  it("is automation when there is no local edit at all", () => {
    expect(localEditorOf([], 0, fields)).toBe("automation")
  })
})
