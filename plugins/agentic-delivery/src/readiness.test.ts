import { createFakeHost, issueFixture } from "./delivery.test-helpers"
import { engineFor, evaluateReadiness, gatherReadiness, type ReadinessFacts } from "./readiness"

function facts(over: Partial<ReadinessFacts> = {}): ReadinessFacts {
  return { issue: issueFixture(), project: null, hasRepository: true, clarified: false, ...over }
}

it("picks the engine from the assignee", () => {
  expect(engineFor({ kind: "agent", id: "a" })).toBe("agent-task")
  expect(engineFor({ kind: "team", id: "t" })).toBe("agent-team")
  expect(engineFor({ kind: "human", id: "p" })).toBeUndefined()
  expect(engineFor({ kind: "agent" })).toBeUndefined()
  expect(engineFor(undefined)).toBeUndefined()
})

it("is ready for a described, assigned, accepted issue with a folder", () => {
  expect(evaluateReadiness(facts())).toEqual({
    ready: true,
    engine: "agent-task",
    clarify: [],
    wait: [],
    fatal: [],
  })
})

it("ends for a missing or finished issue", () => {
  expect(evaluateReadiness(facts({ issue: null })).fatal).toEqual(["issue-missing"])
  expect(
    evaluateReadiness(
      facts({ issue: issueFixture({ status: "done", statusCategory: "completed" }) })
    ).fatal
  ).toEqual(["issue-finished"])
})

it("asks a person about everything they can fix, at once", () => {
  const report = evaluateReadiness(
    facts({
      issue: issueFixture({ triage: "pending", description: " ", assignee: undefined }),
      hasRepository: false,
      project: { status: "completed" } as never,
    })
  )
  expect(report).toMatchObject({
    ready: false,
    clarify: [
      "issue-in-triage",
      "issue-undescribed",
      "no-engine",
      "no-repository",
      "project-closed",
    ],
  })
})

it("takes a person's clarification in place of a description", () => {
  expect(
    evaluateReadiness(facts({ issue: issueFixture({ description: "" }), clarified: true })).ready
  ).toBe(true)
})

it("waits out a paused project", () => {
  const report = evaluateReadiness(facts({ project: { status: "paused" } as never }))
  expect(report).toMatchObject({ ready: false, wait: ["project-paused"], clarify: [] })
})

it("reads the issue, its project and its Workspace from the host", async () => {
  const host = createFakeHost()
  expect(await gatherReadiness(host.context, "MERC-12", true)).toMatchObject({
    issue: { id: "issue-1" },
    project: { id: "ip-1" },
    hasRepository: true,
    clarified: true,
  })
  host.workspaces.set("ws-1", { id: "ws-1", roots: [] })
  expect((await gatherReadiness(host.context, "issue-1", false)).hasRepository).toBe(false)
  expect(await gatherReadiness(host.context, "gone", false)).toMatchObject({ issue: null })
})
