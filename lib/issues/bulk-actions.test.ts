jest.mock("@/lib/db/issues", () => ({
  addIssueBlocker: jest.fn(async () => true),
  addIssueComment: jest.fn(async () => true),
  linkIssueExternal: jest.fn(async () => true),
  removeIssueBlocker: jest.fn(async () => true),
  setIssueCycle: jest.fn(async () => true),
  setIssueDueDate: jest.fn(async () => true),
  setIssueEstimate: jest.fn(async () => true),
  setIssueStage: jest.fn(async () => true),
  setIssueTriage: jest.fn(async () => true),
  setIssueParent: jest.fn(async () => true),
  unlinkIssueExternal: jest.fn(async () => true),
  addIssueLabel: jest.fn(async () => true),
  deleteIssue: jest.fn(async () => true),
  getIssue: jest.fn(async () => undefined),
  moveIssue: jest.fn(async () => null),
  moveIssueToProject: jest.fn(async () => true),
  removeIssueLabel: jest.fn(async () => true),
  setIssueAssignee: jest.fn(async () => true),
  updateIssue: jest.fn(async () => true),
}))

import {
  addIssueBlocker,
  addIssueComment,
  linkIssueExternal,
  removeIssueBlocker,
  setIssueCycle,
  setIssueDueDate,
  setIssueEstimate,
  setIssueStage,
  setIssueTriage,
  setIssueParent,
  unlinkIssueExternal,
  addIssueLabel,
  deleteIssue,
  moveIssue,
  moveIssueToProject,
  removeIssueLabel,
  setIssueAssignee,
  updateIssue,
} from "@/lib/db/issues"
import { statusCategoryOf } from "@cognia/plugin-contract/types/issues/index"
import type { IssueActor, IssueStatus } from "@cognia/plugin-contract/types/issues/index"
import type { UnifiedIssueItem } from "@/types/issues/unified"
import { FULL_ISSUE_CAPABILITIES, READ_ONLY_ISSUE_CAPABILITIES } from "@/types/issues/unified"
import {
  applyIssueBulkAction,
  canApplyBulkAction,
  countApplicableItems,
  type IssueBulkAction,
} from "./bulk-actions"
import { getIssueSourceRegistry, resetIssueSourceRegistry } from "./sources/registry"

const BY: IssueActor = { kind: "human" }

let seq = 0
function item(over: Partial<UnifiedIssueItem> = {}): UnifiedIssueItem {
  seq += 1
  const kind = over.kind ?? "local"
  const sourceId = over.sourceId ?? `s${seq}`
  const status: IssueStatus = over.status ?? "todo"
  return {
    unifiedId: `${kind}:${sourceId}`,
    kind,
    sourceId,
    identifier: `MERC-${seq}`,
    title: `Issue ${seq}`,
    status,
    statusCategory: statusCategoryOf(status),
    priority: "none",
    labelIds: [],
    order: seq,
    createdAt: seq,
    updatedAt: seq,
    origin: { deepLinkHref: "/issues" },
    capabilities: kind === "local" ? FULL_ISSUE_CAPABILITIES : READ_ONLY_ISSUE_CAPABILITIES,
    ...over,
  }
}

const NONE = new Set<string>()

beforeEach(() => {
  seq = 0
  jest.clearAllMocks()
})

describe("canApplyBulkAction", () => {
  it("allows every action on a local row at rest", () => {
    const local = item()
    const actions: IssueBulkAction[] = [
      { kind: "status", to: "done" },
      { kind: "title", to: "Renamed" },
      { kind: "description", to: "Because" },
      { kind: "priority", to: "high" },
      { kind: "assignee", to: null },
      { kind: "addLabel", labelId: "l1" },
      { kind: "removeLabel", labelId: "l1" },
      { kind: "project", issueProjectId: "p1" },
      { kind: "delete" },
    ]
    for (const action of actions) {
      expect(canApplyBulkAction(local, action, false)).toEqual({ ok: true })
    }
  })

  it("refuses every action on a federated row", () => {
    const remote = item({ kind: "github", sourceId: "o/r#1" })
    expect(canApplyBulkAction(remote, { kind: "priority", to: "high" }, false)).toEqual({
      ok: false,
      reason: "federated-read-only",
    })
    expect(canApplyBulkAction(remote, { kind: "delete" }, false)).toEqual({
      ok: false,
      reason: "federated-read-only",
    })
  })

  it("honours a missing capability bit even on a local row", () => {
    const locked = item({ capabilities: { ...FULL_ISSUE_CAPABILITIES, canAssign: false } })
    expect(canApplyBulkAction(locked, { kind: "assignee", to: null }, false)).toEqual({
      ok: false,
      reason: "federated-read-only",
    })
    // A different action needing a different bit is unaffected.
    expect(canApplyBulkAction(locked, { kind: "priority", to: "low" }, false)).toEqual({ ok: true })
  })

  it("refuses to delete a running issue, with the runtime reason", () => {
    expect(canApplyBulkAction(item(), { kind: "delete" }, true)).toEqual({
      ok: false,
      reason: "runtime-owned",
    })
  })

  it("skips a running issue in a bulk delete instead of orphaning its engine", async () => {
    const running = item({ sourceId: "busy" })
    const idle = item({ sourceId: "idle" })
    const outcome = await applyIssueBulkAction(
      [running, idle],
      { kind: "delete" },
      BY,
      new Set([running.unifiedId])
    )
    expect(outcome).toEqual({
      applied: 1,
      queued: 0,
      skipped: 1,
      failed: 0,
      reason: "runtime-owned",
    })
    expect(deleteIssue).toHaveBeenCalledTimes(1)
    expect(deleteIssue).toHaveBeenCalledWith("idle")
  })

  it("refuses a status change on a running issue, with the runtime reason", () => {
    expect(canApplyBulkAction(item(), { kind: "status", to: "in_progress" }, true)).toEqual({
      ok: false,
      reason: "runtime-owned",
    })
  })

  it("still allows a non-status edit on a running issue", () => {
    expect(canApplyBulkAction(item(), { kind: "priority", to: "urgent" }, true)).toEqual({
      ok: true,
    })
  })
})

describe("countApplicableItems", () => {
  it("counts only the rows an action would touch", () => {
    const items = [item(), item({ kind: "github", sourceId: "o/r#1" }), item()]
    expect(countApplicableItems(items, { kind: "priority", to: "high" }, NONE)).toBe(2)
  })

  it("accounts for the run guard", () => {
    const running = item()
    const idle = item()
    expect(
      countApplicableItems(
        [running, idle],
        { kind: "status", to: "in_progress" },
        new Set([running.unifiedId])
      )
    ).toBe(1)
  })
})

describe("applyIssueBulkAction", () => {
  it("routes each action to its own writer", async () => {
    await applyIssueBulkAction([item()], { kind: "priority", to: "high" }, BY)
    expect(updateIssue).toHaveBeenCalledWith("s1", { priority: "high" }, BY)

    await applyIssueBulkAction([item()], { kind: "assignee", to: null }, BY)
    expect(setIssueAssignee).toHaveBeenCalledWith("s2", null, BY)

    await applyIssueBulkAction([item()], { kind: "addLabel", labelId: "l1" }, BY)
    expect(addIssueLabel).toHaveBeenCalledWith("s3", "l1", BY)

    await applyIssueBulkAction([item()], { kind: "removeLabel", labelId: "l1" }, BY)
    expect(removeIssueLabel).toHaveBeenCalledWith("s4", "l1", BY)

    await applyIssueBulkAction([item()], { kind: "project", issueProjectId: "p1" }, BY)
    expect(moveIssueToProject).toHaveBeenCalledWith("s5", "p1", BY)

    await applyIssueBulkAction([item()], { kind: "delete" }, BY)
    expect(deleteIssue).toHaveBeenCalledWith("s6")

    await applyIssueBulkAction([item()], { kind: "status", to: "done" }, BY)
    expect(moveIssue).toHaveBeenCalledWith({ id: "s7", to: "done", by: BY })

    await applyIssueBulkAction([item()], { kind: "title", to: "Renamed" }, BY)
    expect(updateIssue).toHaveBeenCalledWith("s8", { title: "Renamed" }, BY)

    await applyIssueBulkAction([item()], { kind: "description", to: "Because" }, BY)
    expect(updateIssue).toHaveBeenCalledWith("s9", { description: "Because" }, BY)
  })

  it("routes the v223 planning and relation actions to their writers", async () => {
    await applyIssueBulkAction([item({ sourceId: "p1" })], { kind: "cycle", cycleId: "c1" }, BY)
    expect(setIssueCycle).toHaveBeenCalledWith("p1", "c1", BY)
    await applyIssueBulkAction([item({ sourceId: "p2" })], { kind: "dueDate", to: 5 }, BY)
    expect(setIssueDueDate).toHaveBeenCalledWith("p2", 5, BY)
    await applyIssueBulkAction([item({ sourceId: "p3" })], { kind: "estimate", to: null }, BY)
    expect(setIssueEstimate).toHaveBeenCalledWith("p3", null, BY)
    await applyIssueBulkAction([item({ sourceId: "p3" })], { kind: "stage", to: 2 }, BY)
    expect(setIssueStage).toHaveBeenCalledWith("p3", 2, BY)
    await applyIssueBulkAction([item({ sourceId: "p3" })], { kind: "triage", to: null }, BY)
    expect(setIssueTriage).toHaveBeenCalledWith("p3", null, BY)
    await applyIssueBulkAction([item({ sourceId: "p4" })], { kind: "parent", parentId: "x" }, BY)
    expect(setIssueParent).toHaveBeenCalledWith("p4", "x", BY)
    await applyIssueBulkAction(
      [item({ sourceId: "p5" })],
      { kind: "addBlocker", blockerId: "b" },
      BY
    )
    expect(addIssueBlocker).toHaveBeenCalledWith("p5", "b", BY)
    await applyIssueBulkAction(
      [item({ sourceId: "p6" })],
      { kind: "removeBlocker", blockerId: "b" },
      BY
    )
    expect(removeIssueBlocker).toHaveBeenCalledWith("p6", "b", BY)
    const ref = { provider: "lark-task", externalId: "g" }
    await applyIssueBulkAction([item({ sourceId: "p7" })], { kind: "linkExternal", ref }, BY)
    expect(linkIssueExternal).toHaveBeenCalledWith("p7", ref, BY)
    await applyIssueBulkAction([item({ sourceId: "p8" })], { kind: "unlinkExternal", ref }, BY)
    expect(unlinkIssueExternal).toHaveBeenCalledWith("p8", ref, BY)
    await applyIssueBulkAction([item({ sourceId: "p9" })], { kind: "comment", body: "hi" }, BY)
    expect(addIssueComment).toHaveBeenCalledWith("p9", "hi", BY)
  })

  it("gates the planning actions on canEdit and comment on canComment", () => {
    const readOnly = item({ capabilities: { ...FULL_ISSUE_CAPABILITIES, canEdit: false } })
    expect(canApplyBulkAction(readOnly, { kind: "cycle", cycleId: null }, false).ok).toBe(false)
    expect(canApplyBulkAction(readOnly, { kind: "parent", parentId: null }, false).ok).toBe(false)
    expect(canApplyBulkAction(readOnly, { kind: "comment", body: "x" }, false).ok).toBe(true)
    const mute = item({ capabilities: { ...FULL_ISSUE_CAPABILITIES, canComment: false } })
    expect(canApplyBulkAction(mute, { kind: "comment", body: "x" }, false).ok).toBe(false)
  })

  it("refuses a title or description edit on a federated row", async () => {
    const outcome = await applyIssueBulkAction(
      [item({ kind: "github", sourceId: "o/r#1" })],
      { kind: "title", to: "Renamed" },
      BY
    )
    expect(outcome).toMatchObject({ applied: 0, skipped: 1, reason: "federated-read-only" })
    expect(updateIssue).not.toHaveBeenCalled()
  })

  it("passes the source id, not the unified id, to the writer", async () => {
    await applyIssueBulkAction([item({ sourceId: "abc" })], { kind: "delete" }, BY)
    expect(deleteIssue).toHaveBeenCalledWith("abc")
  })

  it("counts what it applied", async () => {
    const outcome = await applyIssueBulkAction(
      [item(), item(), item()],
      { kind: "priority", to: "low" },
      BY
    )
    expect(outcome).toEqual({ applied: 3, queued: 0, skipped: 0, failed: 0 })
  })

  it("skips federated rows instead of failing the whole batch", async () => {
    const outcome = await applyIssueBulkAction(
      [item(), item({ kind: "github", sourceId: "o/r#1" }), item()],
      { kind: "priority", to: "low" },
      BY
    )
    expect(outcome).toEqual({
      applied: 2,
      queued: 0,
      skipped: 1,
      failed: 0,
      reason: "federated-read-only",
    })
    expect(updateIssue).toHaveBeenCalledTimes(2)
  })

  it("reports the run guard's own reason, not a generic one", async () => {
    const running = item()
    const outcome = await applyIssueBulkAction(
      [running],
      { kind: "status", to: "in_progress" },
      BY,
      new Set([running.unifiedId])
    )
    expect(outcome).toMatchObject({ applied: 0, skipped: 1, reason: "runtime-owned" })
    expect(moveIssue).not.toHaveBeenCalled()
  })

  it("keeps going after a row that throws, and counts it", async () => {
    ;(updateIssue as jest.Mock).mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce(true)
    const outcome = await applyIssueBulkAction(
      [item(), item()],
      { kind: "priority", to: "low" },
      BY
    )
    expect(outcome).toEqual({ applied: 1, queued: 0, skipped: 0, failed: 1 })
  })

  it("reports a late denial from moveIssue with its reason, not as a success", async () => {
    ;(moveIssue as jest.Mock).mockResolvedValueOnce("runtime-owned")
    const outcome = await applyIssueBulkAction([item()], { kind: "status", to: "done" }, BY)
    expect(outcome).toEqual({
      applied: 0,
      queued: 0,
      skipped: 1,
      failed: 0,
      reason: "runtime-owned",
    })
  })

  it("counts a vanished row as skipped, since nothing was written", async () => {
    ;(updateIssue as jest.Mock).mockResolvedValueOnce(false)
    expect(
      await applyIssueBulkAction([item(), item()], { kind: "title", to: "Renamed" }, BY)
    ).toEqual({ applied: 1, queued: 0, skipped: 1, failed: 0 })
    ;(moveIssue as jest.Mock).mockResolvedValueOnce("issue-not-found")
    const outcome = await applyIssueBulkAction([item()], { kind: "status", to: "done" }, BY)
    expect(outcome).toEqual({ applied: 0, queued: 0, skipped: 1, failed: 0 })
  })

  it("writes nothing for an empty selection", async () => {
    expect(await applyIssueBulkAction([], { kind: "delete" }, BY)).toEqual({
      applied: 0,
      queued: 0,
      skipped: 0,
      failed: 0,
    })
    expect(deleteIssue).not.toHaveBeenCalled()
  })

  it("writes sequentially so the activity trail keeps a deterministic order", async () => {
    const order: string[] = []
    ;(updateIssue as jest.Mock).mockImplementation(async (id: string) => {
      order.push(`start:${id}`)
      await Promise.resolve()
      order.push(`end:${id}`)
      return true
    })
    await applyIssueBulkAction([item(), item()], { kind: "priority", to: "low" }, BY)
    expect(order).toEqual(["start:s1", "end:s1", "start:s2", "end:s2"])
  })
})

describe("shared rows and the collaboration plane (ADR-0149 §10)", () => {
  const ADA = "usr_aaaaaaaaaaaaaaaaaaaaaaaa"
  const ME: IssueBulkAction = { kind: "assignee", to: { kind: "human", label: "Me" } }
  const shared = () => item({ kind: "collab", capabilities: FULL_ISSUE_CAPABILITIES })

  afterEach(() => resetIssueSourceRegistry())

  it("refuses Me on a shared row when nobody is signed in, naming why", () => {
    expect(canApplyBulkAction(shared(), ME, false, { collabSelfUserId: null })).toEqual({
      ok: false,
      reason: "collab-actor",
      refusal: "anonymous-human",
    })
  })

  it("lets Me through once someone is signed in, and always lets unassign through", () => {
    expect(canApplyBulkAction(shared(), ME, false, { collabSelfUserId: ADA })).toEqual({
      ok: true,
    })
    expect(
      canApplyBulkAction(shared(), { kind: "assignee", to: null }, false, {
        collabSelfUserId: null,
      })
    ).toEqual({ ok: true })
  })

  it("leaves the decision to the source while who is signed in is unknown", () => {
    expect(canApplyBulkAction(shared(), ME, false)).toEqual({ ok: true })
  })

  it("never narrows a local row", () => {
    expect(canApplyBulkAction(item(), ME, false, { collabSelfUserId: null })).toEqual({ ok: true })
  })

  it("counts only the rows that can take the assignee", () => {
    expect(countApplicableItems([item(), shared()], ME, NONE, { collabSelfUserId: null })).toBe(1)
    expect(countApplicableItems([item(), shared()], ME, NONE, { collabSelfUserId: ADA })).toBe(2)
  })

  it("skips a refused shared row without a state-machine reason and never writes it", async () => {
    const mutate = jest.fn(async () => undefined)
    getIssueSourceRegistry().register({
      kind: "collab",
      label: "Shared",
      list: async () => [],
      subscribe: () => () => undefined,
      mutate,
    })

    const outcome = await applyIssueBulkAction([item(), shared()], ME, BY, NONE, {
      collabSelfUserId: null,
    })

    expect(outcome).toEqual({ applied: 1, queued: 0, skipped: 1, failed: 0 })
    expect(setIssueAssignee).toHaveBeenCalledTimes(1)
    expect(mutate).not.toHaveBeenCalled()
  })

  it("hands a nameable assignee to the shared source", async () => {
    const mutate = jest.fn(async () => undefined)
    getIssueSourceRegistry().register({
      kind: "collab",
      label: "Shared",
      list: async () => [],
      subscribe: () => () => undefined,
      mutate,
    })
    const row = shared()

    const outcome = await applyIssueBulkAction([row], ME, BY, NONE, { collabSelfUserId: ADA })

    expect(outcome).toEqual({ applied: 0, queued: 1, skipped: 0, failed: 0 })
    expect(mutate).toHaveBeenCalledWith(row.sourceId, ME, BY, undefined)
  })
})

describe("completion hold (ADR-0264 §2)", () => {
  const AGENT: IssueActor = { kind: "agent", id: "agent-1" }
  const HOLD = { rootRunId: "root-1", profile: "code", since: 1 }

  it("refuses an automated move to done on a held row, naming acceptance", () => {
    const held = item({ completionHold: HOLD })
    expect(
      canApplyBulkAction(held, { kind: "status", to: "done" }, false, { actorKind: "agent" })
    ).toEqual({ ok: false, reason: "acceptance-required" })
  })

  it("lets an automated move through once the cycle was accepted", () => {
    const accepted = item({
      completionHold: {
        ...HOLD,
        accepted: { at: 2, by: BY, runId: "run-1", deliveryId: "d1", digest: "x" },
      },
    })
    expect(
      canApplyBulkAction(accepted, { kind: "status", to: "done" }, false, { actorKind: "agent" })
    ).toEqual({ ok: true })
  })

  it("never refuses a person, so a preview without an actor stays open", () => {
    const held = item({ completionHold: HOLD })
    expect(canApplyBulkAction(held, { kind: "status", to: "done" }, false)).toEqual({ ok: true })
  })

  it("leaves other moves on a held row alone", () => {
    const held = item({ completionHold: HOLD })
    expect(
      canApplyBulkAction(held, { kind: "status", to: "in_review" }, false, { actorKind: "agent" })
    ).toEqual({ ok: true })
  })

  it("skips an agent's bulk completion with the acceptance reason and writes nothing", async () => {
    const outcome = await applyIssueBulkAction(
      [item({ completionHold: HOLD }), item()],
      { kind: "status", to: "done" },
      AGENT
    )
    expect(outcome).toEqual({
      applied: 1,
      queued: 0,
      skipped: 1,
      failed: 0,
      reason: "acceptance-required",
    })
    expect(moveIssue).toHaveBeenCalledTimes(1)
    expect(moveIssue).toHaveBeenCalledWith({ id: "s2", to: "done", by: AGENT })
  })

  it("says why when only the write knows that a result waits for a person", async () => {
    jest.mocked(moveIssue).mockResolvedValueOnce("acceptance-required")
    await expect(
      applyIssueBulkAction([item(), item()], { kind: "status", to: "done" }, AGENT)
    ).resolves.toEqual({
      applied: 1,
      queued: 0,
      skipped: 1,
      failed: 0,
      reason: "acceptance-required",
    })
  })

  it("hands a person's override reason to the writer", async () => {
    await applyIssueBulkAction(
      [item({ completionHold: HOLD })],
      { kind: "status", to: "done", overrideReason: "Shipped by hand" },
      BY
    )
    expect(moveIssue).toHaveBeenCalledWith({
      id: "s1",
      to: "done",
      by: BY,
      overrideReason: "Shipped by hand",
    })
  })
})

describe("shared rows", () => {
  const WRITABLE = { ...READ_ONLY_ISSUE_CAPABILITIES, canEdit: true, canMove: true }
  const shared = (over: Partial<UnifiedIssueItem> = {}) =>
    item({ kind: "collab", capabilities: WRITABLE, ...over })

  afterEach(resetIssueSourceRegistry)

  it("counts a shared edit as queued, apart from what was written here", async () => {
    const mutate = jest.fn(async () => {})
    getIssueSourceRegistry().register({
      kind: "collab",
      label: "Shared",
      list: async () => [],
      subscribe: () => () => {},
      mutate,
    })
    const outcome = await applyIssueBulkAction(
      [item(), shared()],
      { kind: "title", to: "Renamed" },
      BY
    )
    expect(outcome).toEqual({ applied: 1, queued: 1, skipped: 0, failed: 0 })
  })

  it("hands the source the revision the edit started from", async () => {
    const mutate = jest.fn(async () => {})
    getIssueSourceRegistry().register({
      kind: "collab",
      label: "Shared",
      list: async () => [],
      subscribe: () => () => {},
      mutate,
    })
    const row = shared({ revision: 9 })
    const action: IssueBulkAction = { kind: "title", to: "Renamed" }
    await applyIssueBulkAction([row], action, BY, NONE, { baseRevision: 7 })
    expect(mutate).toHaveBeenCalledWith(row.sourceId, action, BY, { baseRevision: 7 })
  })

  it("refuses a field the source has nowhere to store before anything is sent", () => {
    for (const action of [
      { kind: "cycle", cycleId: null },
      { kind: "dueDate", to: 1 },
      { kind: "estimate", to: 1 },
    ] as IssueBulkAction[]) {
      expect(canApplyBulkAction(shared(), action, false)).toEqual({
        ok: false,
        reason: "federated-read-only",
      })
    }
  })
})

describe("cycles", () => {
  const cycleProjects = new Map([
    ["sprint", undefined],
    ["milestone", "p1"],
  ])

  it("counts only the rows whose container the milestone can plan", () => {
    const rows = [item({ issueProjectId: "p1" }), item({ issueProjectId: "p2" })]
    const count = (cycleId: string | null) =>
      countApplicableItems(rows, { kind: "cycle", cycleId }, NONE, { cycleProjects })
    expect(count("milestone")).toBe(1)
    expect(count("sprint")).toBe(2)
    expect(count(null)).toBe(2)
  })

  it("skips a row of another container instead of failing on it", async () => {
    const outcome = await applyIssueBulkAction(
      [item({ issueProjectId: "p2" })],
      { kind: "cycle", cycleId: "milestone" },
      BY,
      NONE,
      { cycleProjects }
    )
    expect(outcome).toEqual({ applied: 0, queued: 0, skipped: 1, failed: 0 })
    expect(setIssueCycle).not.toHaveBeenCalled()
  })
})
