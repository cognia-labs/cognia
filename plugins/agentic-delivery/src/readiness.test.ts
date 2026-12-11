import { createFakeHost, issueFixture } from "./delivery.test-helpers"
import {
  engineFor,
  evaluateReadiness,
  gatherReadiness,
  resolveDeliveryTargetRoot,
  type ReadinessFacts,
} from "./readiness"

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

it("resolves Project-bound workspace root B over primary root A, and flags missing or ambiguous roots (P1-08)", () => {
  const workspace = {
    roots: [
      { id: "rA", path: "/repos/a", isPrimary: true },
      { id: "rB", path: "/repos/b", isPrimary: false },
    ],
  }
  const boundB = {
    resources: [{ kind: "workspace-root", rootId: "rB", addedAt: 1 }],
  } as never
  expect(resolveDeliveryTargetRoot(boundB, workspace)).toEqual({
    status: "resolved",
    root: { rootId: "rB", path: "/repos/b", explicit: true },
  })

  const missing = {
    resources: [{ kind: "workspace-root", rootId: "rGone", addedAt: 1 }],
  } as never
  expect(resolveDeliveryTargetRoot(missing, workspace)).toEqual({
    status: "missing",
    reason: "target-root-missing",
  })
  expect(
    evaluateReadiness(facts({ targetRoot: { status: "missing", reason: "target-root-missing" } }))
      .clarify
  ).toContain("target-root-missing")

  const ambiguous = {
    resources: [
      { kind: "workspace-root", rootId: "rA", addedAt: 1 },
      { kind: "workspace-root", rootId: "rB", addedAt: 2 },
    ],
  } as never
  expect(resolveDeliveryTargetRoot(ambiguous, workspace)).toEqual({
    status: "ambiguous",
    rootIds: ["rA", "rB"],
  })
  expect(
    evaluateReadiness(facts({ targetRoot: { status: "ambiguous", rootIds: ["rA", "rB"] } })).clarify
  ).toContain("ambiguous-repository")

  // R3-C1: github-repo binding without workspace-root defers selection to Host instead of guessing primary root A.
  const ghOnly = {
    resources: [{ kind: "github-repo", repoFullName: "acme/repo-b", addedAt: 1 }],
  } as never
  expect(resolveDeliveryTargetRoot(ghOnly, workspace)).toEqual({
    status: "deferred-to-host",
    repos: ["acme/repo-b"],
  })
  expect(
    evaluateReadiness(facts({ targetRoot: { status: "deferred-to-host", repos: ["acme/repo-b"] } }))
      .ready
  ).toBe(true)

  // Partial missing workspace-root binding flags target-root-missing rather than silently picking surviving root.
  const partialMissing = {
    resources: [
      { kind: "workspace-root", rootId: "rA", addedAt: 1 },
      { kind: "workspace-root", rootId: "rGone", addedAt: 2 },
    ],
  } as never
  expect(resolveDeliveryTargetRoot(partialMissing, workspace)).toEqual({
    status: "missing",
    reason: "target-root-missing",
  })
})
