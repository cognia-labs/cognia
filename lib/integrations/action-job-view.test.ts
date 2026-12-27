import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import {
  actionJobFields,
  actionJobOrigin,
  actionJobOriginName,
  actionJobTargets,
} from "./action-job-view"

const repositoryAction = (id: string) => ({
  id,
  label: id,
  operationId: `github.${id}`,
  handler: id,
  risk: "write" as const,
  idempotency: "required" as const,
  inputSchema: {},
  scopeSelectors: [{ kind: "repository", jsonPointer: "/repoFullName" }],
})
const github = {
  id: "github",
  actions: [repositoryAction("commentIssue"), repositoryAction("updateComment")],
}

describe("actionJobTargets", () => {
  it("names the server, the repository and the thread", () => {
    const job = {
      actionId: "commentIssue",
      input: { repoFullName: "acme/app", issueNumber: 12, body: "hi" },
    }
    expect(actionJobTargets(github, job)).toEqual(["github.com/acme/app#12"])
    expect(actionJobTargets(github, job, "ghe.acme.io")).toEqual(["ghe.acme.io/acme/app#12"])
  })

  it("names the comment of a write that has no thread", () => {
    expect(
      actionJobTargets(github, {
        actionId: "updateComment",
        input: { repoFullName: "acme/app", commentId: 77 },
      })
    ).toEqual(["github.com/acme/app (77)"])
  })

  it("names nothing it cannot read, and reads other services' own selectors", () => {
    expect(actionJobTargets(github, { actionId: "commentIssue", input: {} })).toEqual([])
    expect(actionJobTargets(undefined, { actionId: "x", input: {} })).toEqual([])
    const calendar = {
      id: "calendar",
      actions: [
        {
          ...repositoryAction("create"),
          operationId: undefined,
          scopeSelectors: [{ kind: "calendar", jsonPointer: "/calendarId" }],
        },
      ],
    }
    expect(
      actionJobTargets(calendar, { actionId: "create", input: { calendarId: "team" } })
    ).toEqual(["team"])
  })
})

describe("actionJobFields", () => {
  it("shows what the write says, without the target and the machine's own fields", () => {
    expect(
      actionJobFields(github.actions[0], {
        input: {
          repoFullName: "acme/app",
          issueNumber: 12,
          labels: ["bug", "p1"],
          marker: "<!-- x -->",
          body: "First\n\nSecond\nThird\nFourth",
          title: "Crash",
        },
      })
    ).toEqual([
      { key: "title", text: "Crash" },
      { key: "body", text: "First\nSecond\nThird…" },
      { key: "labels", text: "bug, p1" },
    ])
  })

  it("cuts a long line, shows cleared values and quotes review comments", () => {
    const [comments, title, milestone, draft] = actionJobFields(undefined, {
      input: {
        comments: [{ path: "a.ts", line: 3, body: "Rename this" }],
        name: "x".repeat(400),
        milestone: null,
        draft: false,
      },
    })
    expect(comments.text).toBe("a.ts:3 Rename this")
    expect(title.text).toHaveLength(281)
    expect(milestone.text).toBe("null")
    expect(draft.text).toBe("false")
  })
})

describe("where a job came from", () => {
  const fixture = createDbTestFixture()
  beforeAll(fixture.initialize)
  afterAll(fixture.dispose)

  it("reads who asked from the policy's owner, then the Bot binding, then the source", () => {
    const source = "manual" as const
    expect(actionJobOrigin({ source, outbound: { ownerRef: "tool-call:s:1" } })).toEqual({
      kind: "chat",
      id: "s:1",
    })
    expect(actionJobOrigin({ source, outbound: { ownerRef: "agent-team:t1" } })).toEqual({
      kind: "team",
      id: "t1",
    })
    expect(
      actionJobOrigin({ source, botBinding: { pluginId: "p", runId: "r", slotId: "github" } })
    ).toEqual({ kind: "bot" })
    expect(actionJobOrigin({ source: "inbox" })).toEqual({ kind: "inbox" })
  })

  it("names the workflow that asked, and nothing for one that is gone", async () => {
    await getDb().workflows.put({ id: "wf-1", name: "Nightly triage" } as never)
    expect(await actionJobOriginName({ kind: "workflow", id: "wf-1" })).toBe("Nightly triage")
    expect(await actionJobOriginName({ kind: "workflow", id: "wf-2" })).toBeUndefined()
    expect(await actionJobOriginName({ kind: "plugin", id: "my-plugin" })).toBe("my-plugin")
    expect(await actionJobOriginName({ kind: "chat" })).toBeUndefined()
  })
})
