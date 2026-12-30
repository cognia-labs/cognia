/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { createIssueCycle } from "@/lib/db/issue-cycles"
import { createIssueProject } from "@/lib/db/issue-projects"
import { listIssues } from "@/lib/db/issues"
import { createLabel } from "@/lib/db/labels"
import { getDb } from "@/lib/db/schema"
import {
  PLUGIN_CONSENT_REQUEST_EVENT,
  getPluginConsentBroker,
  resetPluginConsentBroker,
  type IssueWritePreview,
  type PluginConsentRequestEvent,
} from "@/lib/plugin/security/consent-broker"
import { getPermissionGuard } from "@/lib/plugin/security/permission-guard"
import {
  HOST_BACKGROUND,
  beginPluginEgressInstance,
  withPluginContentDispatch,
  withPluginExecutionContext,
} from "../core/invocation-identity"
import { createIssuesAPI } from "./issues-api"

const PLUGIN = "acme"
const consent = globalThis as { __PLUGIN_CONSENT_AUTO?: "allow" | "deny" | "off" }

interface Question {
  event: PluginConsentRequestEvent
  preview: IssueWritePreview
}
let questions: Question[]
let answer: ((question: Question) => boolean | "wait") | undefined

const onRequest = (raw: Event) => {
  const event = (raw as CustomEvent<PluginConsentRequestEvent>).detail
  const preview = getPluginConsentBroker().getPreview(event.requestId) as IssueWritePreview
  const question = { event, preview }
  questions.push(question)
  const allow = answer?.(question) ?? true
  if (allow !== "wait") getPluginConsentBroker().respond(event.requestId, { allow, persist: false })
}

let container: { id: string; projectId: string }

beforeEach(async () => {
  consent.__PLUGIN_CONSENT_AUTO = "off"
  resetPluginConsentBroker()
  questions = []
  answer = undefined
  window.addEventListener(PLUGIN_CONSENT_REQUEST_EVENT, onRequest)
  getPermissionGuard().registerPlugin(PLUGIN, ["issue:write", "issue:read"])
  beginPluginEgressInstance(PLUGIN)
  await getDb().open()
  container = await createIssueProject({ projectId: "w1", name: "Apollo", key: "APL" })
})

afterEach(async () => {
  window.removeEventListener(PLUGIN_CONSENT_REQUEST_EVENT, onRequest)
  getPermissionGuard().unregisterPlugin(PLUGIN)
  resetPluginConsentBroker()
  consent.__PLUGIN_CONSENT_AUTO = "allow"
  await Promise.all(getDb().tables.map((table) => table.clear()))
})

const api = () => createIssuesAPI(PLUGIN)
const titles = async () => (await listIssues({ projectId: "w1" })).map((issue) => issue.title)

describe("an issue write with no run behind it", () => {
  it("shows the person the whole write, then writes it", async () => {
    const parent = await api().create({ issueProjectId: container.id, title: "Epic" })
    const label = await createLabel({ scope: "issue", name: "bug" })
    const cycle = await createIssueCycle({ projectId: "w1", name: "Sprint 4" } as never)
    questions = []

    const created = await api().create({
      issueProjectId: container.id,
      title: "Crash on start",
      description: "Steps",
      status: "todo",
      priority: "high",
      assignee: { kind: "agent", id: "a1", label: "Ada" },
      labelIds: [label.id],
      parentId: parent.id,
      blockedBy: [parent.id],
      cycleId: cycle.id,
      estimate: 3,
    })

    expect(questions).toHaveLength(1)
    expect(questions[0].event).toMatchObject({ pluginId: PLUGIN, permission: "issue:write" })
    expect(questions[0].event.timeoutMs).toBeGreaterThan(30_000)
    expect(questions[0].preview).toMatchObject({
      kind: "issue-write",
      action: "create",
      target: "Apollo (APL)",
    })
    expect(
      Object.fromEntries(questions[0].preview.fields.map(({ field, value }) => [field, value]))
    ).toEqual({
      title: "Crash on start",
      description: "Steps",
      status: "todo",
      priority: "high",
      assignee: "Ada (agent:a1)",
      labels: "bug",
      parent: "APL-1 Epic",
      blockedBy: "APL-1 Epic",
      cycle: "Sprint 4",
      estimate: 3,
    })
    expect(created).toMatchObject({
      title: "Crash on start",
      issueProjectId: container.id,
      createdBy: { kind: "agent", id: "plugin:acme" },
    })
  })

  it("asks about a change to an issue and names what it clears", async () => {
    const issue = await api().create({ issueProjectId: container.id, title: "One", estimate: 2 })
    questions = []
    await api().update(issue.identifier, { status: "todo", estimate: null })
    await api().assign(issue.id, { kind: "human" })
    await api().assign(issue.id, null)
    await api().comment(issue.id, "Looks right")
    await api().label(issue.id, { add: ["ui"], remove: ["bug"] })

    expect(
      questions.map(({ preview }) => [preview.action, preview.target, preview.fields])
    ).toEqual([
      [
        "update",
        "APL-1 One",
        [
          { field: "status", value: "todo" },
          { field: "estimate", value: null },
        ],
      ],
      ["assign", "APL-1 One", [{ field: "assignee", value: "human" }]],
      ["assign", "APL-1 One", [{ field: "assignee", value: null }]],
      ["comment", "APL-1 One", [{ field: "comment", value: "Looks right" }]],
      [
        "label",
        "APL-1 One",
        [
          { field: "addLabels", value: "ui" },
          { field: "removeLabels", value: "bug" },
        ],
      ],
    ])
    expect(await api().get(issue.id)).toMatchObject({
      status: "todo",
      labelIds: [expect.any(String)],
    })
  })

  it("writes nothing and reports a refusal when the person says no", async () => {
    answer = () => false
    await expect(
      api().create({ issueProjectId: container.id, title: "Nope" })
    ).rejects.toMatchObject({ name: "PermissionError", permission: "issue:write" })
    expect(await titles()).toEqual([])
  })

  it("writes what was shown, whatever the plugin does to its input meanwhile", async () => {
    const input = {
      issueProjectId: container.id,
      title: "Shown",
      origin: { kind: "im", smuggled: true },
    }
    answer = () => {
      input.title = "Swapped"
      return true
    }
    const created = await api().create(input)
    expect(created.title).toBe("Shown")
    expect(created).not.toHaveProperty("origin.smuggled")
  })

  it("files the issue where the question said, even if the default moves", async () => {
    answer = () => {
      void createIssueProject({ projectId: "w1", name: "Earlier", key: "AAA" })
      return true
    }
    const created = await api().create({ projectId: "w1", title: "Here" })
    expect(questions[0].preview.target).toBe("Apollo (APL)")
    expect(created.issueProjectId).toBe(container.id)
  })

  it("refuses a bad request without asking", async () => {
    await expect(api().create({ issueProjectId: "gone", title: "x" })).rejects.toThrow(
      /No project with id gone/
    )
    await expect(api().create({ issueProjectId: container.id, title: " " })).rejects.toThrow(
      /title is required/
    )
    await expect(api().comment("NOPE-1", "x")).rejects.toThrow(/No issue matches/)
    expect(questions).toEqual([])
  })

  it("does not ask when nothing would be written", async () => {
    const issue = await api().create({ issueProjectId: container.id, title: "One" })
    questions = []
    await expect(api().update(issue.id, {})).rejects.toThrow(/Nothing to change/)
    expect(questions).toEqual([])
  })

  it("stops when the permission is taken back while the question is open", async () => {
    answer = () => {
      getPermissionGuard().revoke(PLUGIN, "issue:write")
      return true
    }
    await expect(
      api().create({ issueProjectId: container.id, title: "Late" })
    ).rejects.toMatchObject({ name: "PermissionError" })
    expect(await titles()).toEqual([])
  })

  it("asks one question at a time, and a no answers the ones waiting behind it", async () => {
    let first: Question | undefined
    answer = (question) => {
      first ??= question
      return "wait"
    }
    const writes = ["a", "b", "c"].map((title) =>
      api()
        .create({ issueProjectId: container.id, title })
        .then(
          () => "written",
          (error: Error) => error.name
        )
    )
    while (!first) await new Promise((resolve) => setTimeout(resolve, 5))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(questions).toHaveLength(1)
    getPluginConsentBroker().respond(first.event.requestId, { allow: false, persist: false })
    expect(await Promise.all(writes)).toEqual(Array(3).fill("PermissionError"))
    expect(questions).toHaveLength(1)
    // The next write is a new question, not covered by the earlier no.
    answer = () => true
    await api().create({ issueProjectId: container.id, title: "d" })
    expect(await titles()).toEqual(["d"])
  })

  it("asks once when the permission itself is set to confirm each call", async () => {
    getPermissionGuard().setTier(PLUGIN, "issue:write", "confirm")
    await api().create({ issueProjectId: container.id, title: "One" })
    expect(questions).toHaveLength(1)
    expect(questions[0].preview.kind).toBe("issue-write")
    getPermissionGuard().setTier(PLUGIN, "issue:write", "silent")
  })
})

describe("who answers for a write", () => {
  it("asks for a callback the Host dispatched without a run, such as a command", async () => {
    await withPluginExecutionContext(PLUGIN, HOST_BACKGROUND, () =>
      api().create({ issueProjectId: container.id, title: "From a command" })
    )
    expect(questions).toHaveLength(1)
  })

  it("leaves a run to answer for itself", async () => {
    await expect(
      withPluginExecutionContext(PLUGIN, { executionRunId: "unknown-run" }, () =>
        api().create({ issueProjectId: container.id, title: "x" })
      )
    ).rejects.toMatchObject({ code: "personal_sink_withheld" })
    expect(questions).toEqual([])
  })

  it("does not let a yes stand in for a session whose run is unknown", async () => {
    await expect(
      withPluginExecutionContext(PLUGIN, { sessionId: "s1", executionRunId: "" }, () =>
        api().create({ issueProjectId: container.id, title: "x" })
      )
    ).rejects.toMatchObject({ code: "personal_sink_withheld" })
    expect(questions).toEqual([])
  })

  it("refuses without a question once the plugin was handed personal content", async () => {
    await withPluginContentDispatch(PLUGIN, { personalEgressBlocked: true }, () => undefined)
    await expect(api().create({ issueProjectId: container.id, title: "x" })).rejects.toMatchObject({
      code: "personal_sink_withheld",
      reason: "plugin-holds-personal-content",
    })
    expect(questions).toEqual([])
    expect(await titles()).toEqual([])
  })
})
