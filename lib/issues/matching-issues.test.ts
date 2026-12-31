import type { IssueSourceAdapter, UnifiedIssueItem } from "@/types/issues/unified"

import { hasOpenIssueInView } from "./matching-issues"

const issue = (patch: Partial<UnifiedIssueItem>): UnifiedIssueItem =>
  ({
    unifiedId: "local:1",
    kind: "local",
    sourceId: "1",
    identifier: "APP-1",
    title: "Crash on start",
    status: "todo",
    statusCategory: "unstarted",
    priority: "high",
    labelIds: ["bug"],
    ...patch,
  }) as UnifiedIssueItem

function source(kind: IssueSourceAdapter["kind"], rows: UnifiedIssueItem[] | Error) {
  return {
    kind,
    list: jest.fn(async () => {
      if (rows instanceof Error) throw rows
      return rows
    }),
  } as unknown as IssueSourceAdapter & { list: jest.Mock }
}

const viewer = async () => ({
  selfKey: "human:self",
  collabUserId: "usr_1",
  githubLogins: ["ada"],
  agentKeys: ["agent:builder"],
})
const ask = (
  condition: Parameters<typeof hasOpenIssueInView>[1],
  ...sources: IssueSourceAdapter[]
) => hasOpenIssueInView("ws", condition, { sources, viewer })

describe("hasOpenIssueInView", () => {
  it("counts open issues only: a finished one stays in its view for good", async () => {
    const done = issue({ status: "done", statusCategory: "completed" })
    const dropped = issue({ status: "canceled", statusCategory: "canceled" })
    await expect(ask({ viewId: "all" }, source("local", [done, dropped]))).resolves.toBe(false)
    const local = source("local", [done, issue({})])
    await expect(ask({ viewId: "all" }, local)).resolves.toBe(true)
    expect(local.list).toHaveBeenCalledWith({ projectId: "ws" })
  })

  it("asks who is looking the way the board does, in every source", async () => {
    const mine = { kind: "human", id: "github:Ada" } as const
    const github = source("github", [issue({ kind: "github", assignee: mine })])
    await expect(ask({ viewId: "assigned" }, github)).resolves.toBe(true)
    await expect(ask({ viewId: "created" }, github)).resolves.toBe(false)
    await expect(
      ask(
        { viewId: "my-agents" },
        source("local", [issue({ assignee: { kind: "agent", id: "builder" } })])
      )
    ).resolves.toBe(true)
  })

  it("applies the filter the view had", async () => {
    const local = source("local", [issue({})])
    await expect(ask({ viewId: "all", filter: { priorities: ["low"] } }, local)).resolves.toBe(
      false
    )
    await expect(
      ask({ viewId: "all", filter: { priorities: ["high"], labelIds: ["bug"] } }, local)
    ).resolves.toBe(true)
  })

  it("reads only the sources the filter names", async () => {
    const local = source("local", [issue({})])
    const github = source("github", [])
    await expect(
      ask({ viewId: "all", filter: { sources: ["github"] } }, local, github)
    ).resolves.toBe(false)
    expect(local.list).not.toHaveBeenCalled()
    // A source this version does not have matches nothing, not everything.
    await expect(ask({ viewId: "all", filter: { sources: ["jira"] } }, local)).resolves.toBe(false)
  })

  it("answers from the sources it can read, and only then admits one failed", async () => {
    const broken = source("collab", new Error("mirror closed"))
    await expect(ask({ viewId: "all" }, broken, source("local", [issue({})]))).resolves.toBe(true)
    await expect(ask({ viewId: "all" }, broken, source("local", []))).rejects.toThrow(
      "mirror closed"
    )
  })

  it("does not guess at a view it does not know", async () => {
    await expect(ask({ viewId: "someday" }, source("local", [issue({})]))).rejects.toThrow(
      "someday"
    )
  })
})
