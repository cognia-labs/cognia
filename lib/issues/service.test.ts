const mockGetIssue = jest.fn(async (_id: string): Promise<unknown> => undefined)
const mockGetByIdentifier = jest.fn(async (_id: string): Promise<unknown> => undefined)
const mockCreateIssue = jest.fn(async (input: unknown) => ({
  id: "new",
  identifier: "MERC-9",
  ...(input as object),
}))
const mockListIssues = jest.fn(async (_q: unknown): Promise<unknown[]> => [])
const mockHold = jest.fn(
  async (_id: string, _input: unknown): Promise<"issue-not-found" | "hold-exists" | null> => null
)
const mockRelease = jest.fn(async (_id: string, _root: string) => true)
const mockAcceptHold = jest.fn(
  async (_id: string, _input: unknown): Promise<{ at: number } | "no-hold"> => ({ at: 7 })
)
const mockResetHoldAcceptance = jest.fn(async (_id: string, _root: string) => true)
jest.mock("@/lib/db/issues", () => ({
  acceptIssueCompletionHold: (id: string, input: unknown) => mockAcceptHold(id, input),
  holdIssueCompletion: (id: string, input: unknown) => mockHold(id, input),
  releaseIssueCompletionHold: (id: string, root: string) => mockRelease(id, root),
  resetIssueCompletionHoldAcceptance: (id: string, root: string) =>
    mockResetHoldAcceptance(id, root),
  getIssue: (id: string) => mockGetIssue(id),
  getIssueByIdentifier: (id: string) => mockGetByIdentifier(id),
  createIssue: (input: unknown) => mockCreateIssue(input),
  listIssues: (q: unknown) => mockListIssues(q),
}))
const mockByKey = jest.fn(async (_k: string): Promise<unknown> => undefined)
const mockGetProject = jest.fn(async (_id: string): Promise<unknown> => undefined)
const mockListProjects = jest.fn(async (_q: unknown): Promise<unknown[]> => [])
jest.mock("@/lib/db/issue-projects", () => ({
  getIssueProjectByKey: (k: string) => mockByKey(k),
  getIssueProject: (id: string) => mockGetProject(id),
  listIssueProjects: (q: unknown) => mockListProjects(q),
}))
const mockRunning = jest.fn(async (_p: string) => new Set<string>())
const mockGetIssueRun = jest.fn(async (_id: string): Promise<unknown> => undefined)
jest.mock("@/lib/db/issue-runs", () => ({
  listActiveIssueRunIssueIds: (p: string) => mockRunning(p),
  getIssueRun: (id: string) => mockGetIssueRun(id),
}))
const mockGetExecutionRun = jest.fn(async (_id: string): Promise<unknown> => ({
  id: "root-1",
  status: "running",
}))
jest.mock("@/lib/db/execution-runs", () => ({
  getExecutionRun: (id: string) => mockGetExecutionRun(id),
}))
const mockListDeliveryDecisions = jest.fn(async (_runId: string): Promise<unknown[]> => [])
jest.mock("@/lib/execution/delivery-decision", () => ({
  listDeliveryDecisions: (runId: string) => mockListDeliveryDecisions(runId),
}))
const mockMatchesRevision = jest.fn(async () => true)
jest.mock("@/lib/modules/ports", () => ({
  loadPort: async (id: string) =>
    id === "changeset-acceptance" ? { matchesRevision: mockMatchesRevision } : null,
}))
const mockEnsureLabels = jest.fn(async (names: readonly string[]) =>
  names.map((name) => ({ id: `l:${name}`, name }))
)
jest.mock("./sync/apply", () => ({
  ensureIssueLabels: (n: readonly string[]) => mockEnsureLabels(n),
}))
const mockApplyBulk = jest.fn(async (..._a: unknown[]) => ({ applied: 1, skipped: 0, failed: 0 }))
jest.mock("./bulk-actions", () => ({
  applyIssueBulkAction: (...a: unknown[]) => mockApplyBulk(...a),
}))
jest.mock("./sources/local-source", () => ({
  toUnifiedIssue: (issue: { id: string }) => ({
    unifiedId: `local:${issue.id}`,
    kind: "local",
    sourceId: issue.id,
  }),
}))
jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: { getState: () => ({ activeProjectId: "w1" }) },
}))

import type { Issue } from "@cognia/plugin-contract/types/issues/index"
import {
  acceptIssueCompletionFromDecisionRecord,
  applyIssueAction,
  createIssueRecord,
  holdIssueCompletionRecord,
  isIssuePriority,
  isIssueStatus,
  queryIssues,
  releaseIssueCompletionHoldRecord,
  resolveIssue,
  resolveIssueProject,
  toIssueWire,
} from "./service"

const by = { kind: "human" as const }
function issue(over: Partial<Issue> = {}): Issue {
  return {
    id: "i1",
    identifier: "MERC-1",
    number: 1,
    projectId: "w1",
    issueProjectId: "p1",
    title: "One",
    status: "todo",
    statusCategory: "unstarted",
    priority: "none",
    createdBy: by,
    labelIds: [],
    externalRefs: [],
    externalKeys: [],
    order: 0,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  } as Issue
}

beforeEach(() => {
  jest.clearAllMocks()
  mockGetIssue.mockResolvedValue(undefined)
  mockGetByIdentifier.mockResolvedValue(undefined)
  mockByKey.mockResolvedValue(undefined)
  mockGetProject.mockResolvedValue(undefined)
  mockListProjects.mockResolvedValue([])
  mockListIssues.mockResolvedValue([])
})

describe("resolveIssue", () => {
  it("tries the id first, then the identifier in upper case", async () => {
    mockGetByIdentifier.mockResolvedValueOnce(issue())
    expect(await resolveIssue(" merc-1 ")).toMatchObject({ id: "i1" })
    expect(mockGetIssue).toHaveBeenCalledWith("merc-1")
    expect(mockGetByIdentifier).toHaveBeenCalledWith("MERC-1")
    expect(await resolveIssue("   ")).toBeUndefined()
  })
})

describe("resolveIssueProject", () => {
  it("tries the id first, then the key in upper case", async () => {
    mockByKey.mockResolvedValueOnce({ id: "p1", key: "MERC" })
    expect(await resolveIssueProject(" merc ")).toMatchObject({ id: "p1" })
    expect(mockGetProject).toHaveBeenCalledWith("merc")
    expect(mockByKey).toHaveBeenCalledWith("MERC")
    mockGetProject.mockResolvedValueOnce({ id: "p2", key: "VENU" })
    expect(await resolveIssueProject("p2")).toMatchObject({ key: "VENU" })
    expect(await resolveIssueProject("  ")).toBeUndefined()
  })
})

describe("createIssueRecord", () => {
  it("defaults to the active workspace's first container and stamps the actor", async () => {
    mockListProjects.mockResolvedValueOnce([{ id: "p1" }, { id: "p2" }])
    await createIssueRecord({ title: " Fix ", by, labels: ["bug"] })
    expect(mockCreateIssue).toHaveBeenCalledWith({
      projectId: "w1",
      issueProjectId: "p1",
      title: "Fix",
      createdBy: by,
      labelIds: ["l:bug"],
    })
  })

  it("resolves a container by key inside the workspace only", async () => {
    mockByKey.mockResolvedValueOnce({ id: "p9", projectId: "other" })
    await expect(createIssueRecord({ title: "x", by, projectKey: "merc" })).rejects.toThrow(/MERC/)
    mockByKey.mockResolvedValueOnce({ id: "p9", projectId: "w1" })
    await createIssueRecord({ title: "x", by, projectKey: "merc", status: "todo", estimate: 0 })
    expect(mockCreateIssue).toHaveBeenLastCalledWith(
      expect.objectContaining({ issueProjectId: "p9", status: "todo", estimate: 0 })
    )
  })

  it("takes the workspace from a named container, so no active workspace is needed", async () => {
    mockGetProject.mockResolvedValueOnce({ id: "p7", projectId: "w9" })
    await createIssueRecord({ title: "x", by, issueProjectId: "p7" })
    expect(mockCreateIssue).toHaveBeenLastCalledWith(
      expect.objectContaining({ projectId: "w9", issueProjectId: "p7" })
    )
    await expect(createIssueRecord({ title: "x", by, issueProjectId: "nope" })).rejects.toThrow(
      /No project with id/
    )
  })

  it("refuses a blank title and a workspace with no container", async () => {
    await expect(createIssueRecord({ title: " ", by })).rejects.toThrow(/title/)
    await expect(createIssueRecord({ title: "x", by })).rejects.toThrow(/project first/)
  })

  it("passes a stage and triage through, refusing an unknown triage state before writing", async () => {
    mockListProjects.mockResolvedValueOnce([{ id: "p1" }])
    await createIssueRecord({ title: "x", by, parentId: "i1", stage: 2, triage: "pending" })
    expect(mockCreateIssue).toHaveBeenLastCalledWith(
      expect.objectContaining({ parentId: "i1", stage: 2, triage: "pending" })
    )
    mockCreateIssue.mockClear()
    await expect(
      createIssueRecord({ title: "x", by, triage: "later" as unknown as "pending" })
    ).rejects.toThrow(/triage/)
    expect(mockCreateIssue).not.toHaveBeenCalled()
  })
})

describe("applyIssueAction", () => {
  it("runs the board's gate with the workspace's running set", async () => {
    mockRunning.mockResolvedValueOnce(new Set(["i1"]))
    const out = await applyIssueAction(issue(), { kind: "status", to: "done" }, by)
    expect(out).toEqual({ applied: 1, skipped: 0, failed: 0 })
    expect(mockApplyBulk).toHaveBeenCalledWith(
      [expect.objectContaining({ unifiedId: "local:i1" })],
      { kind: "status", to: "done" },
      by,
      new Set(["local:i1"])
    )
  })
})

describe("queryIssues", () => {
  it("scopes to the active workspace, resolves a key, filters text and caps", async () => {
    mockByKey.mockResolvedValueOnce({ id: "p1", projectId: "w1" })
    mockListIssues.mockResolvedValueOnce([
      issue({ id: "a", title: "Login broken" }),
      issue({ id: "b", title: "Docs", description: "login page" }),
      issue({ id: "c", title: "Other" }),
    ])
    const rows = await queryIssues({ projectKey: "merc", text: "LOGIN", limit: 1 })
    expect(mockListIssues).toHaveBeenCalledWith({ projectId: "w1", issueProjectId: "p1" })
    expect(rows.map((r) => r.id)).toEqual(["a"])
  })

  it("returns nothing for an unknown key instead of the whole workspace", async () => {
    await expect(queryIssues({ projectKey: "NOPE" })).resolves.toEqual([])
    expect(mockListIssues).not.toHaveBeenCalled()
  })
})

describe("completion holds (ADR-0264 §2)", () => {
  it("places a hold for a root, and says when another root holds the issue", async () => {
    expect(await holdIssueCompletionRecord("i1", { rootRunId: " r1 ", profile: " merged " })).toBe(
      "held"
    )
    expect(mockHold).toHaveBeenCalledWith("i1", { rootRunId: "r1", profile: "merged" })
    mockHold.mockResolvedValueOnce("hold-exists")
    expect(await holdIssueCompletionRecord("i1", { rootRunId: "r2", profile: "merged" })).toBe(
      "hold-exists"
    )
    mockHold.mockResolvedValueOnce("issue-not-found")
    await expect(
      holdIssueCompletionRecord("gone", { rootRunId: "r1", profile: "merged" })
    ).rejects.toThrow("Issue not found")
  })

  it("refuses a hold without a root or a profile before writing", async () => {
    await expect(
      holdIssueCompletionRecord("i1", { rootRunId: " ", profile: "merged" })
    ).rejects.toThrow("execution root")
    await expect(holdIssueCompletionRecord("i1", { rootRunId: "r1", profile: "" })).rejects.toThrow(
      "profile"
    )
    expect(mockHold).not.toHaveBeenCalled()
  })

  it("releases only the named root's hold", async () => {
    expect(await releaseIssueCompletionHoldRecord("i1", " r1 ")).toBe(true)
    expect(mockRelease).toHaveBeenCalledWith("i1", "r1")
    await expect(releaseIssueCompletionHoldRecord("i1", "")).rejects.toThrow("execution root")
  })

  it("records a decision as the hold's receipt, trimmed, with the person who decided", async () => {
    const person = { kind: "human" as const, id: "p-1" }
    expect(
      await acceptIssueCompletionFromDecisionRecord("i1", {
        rootRunId: " r1 ",
        decisionId: " dd-1 ",
        digest: " abc ",
        label: "  ",
        by: person,
      })
    ).toEqual({ at: 7 })
    expect(mockAcceptHold).toHaveBeenCalledWith("i1", {
      rootRunId: "r1",
      decisionId: "dd-1",
      digest: "abc",
      label: "dd-1",
      by: person,
    })
    mockAcceptHold.mockResolvedValueOnce("no-hold")
    expect(
      await acceptIssueCompletionFromDecisionRecord("i1", {
        rootRunId: "r1",
        decisionId: "dd-1",
        digest: "abc",
        label: "Accept",
        by: person,
      })
    ).toBe("no-hold")
    await expect(
      acceptIssueCompletionFromDecisionRecord("i1", {
        rootRunId: "r1",
        decisionId: "",
        digest: "abc",
        label: "Accept",
        by: person,
      })
    ).rejects.toThrow("decision")
    await expect(
      acceptIssueCompletionFromDecisionRecord("i1", {
        rootRunId: "r1",
        decisionId: "dd-1",
        digest: "abc",
        label: "Accept",
        by: { kind: "robot" } as never,
      })
    ).rejects.toThrow("actor")
  })
})

describe("guards and wire shape", () => {
  it("recognises statuses and priorities", () => {
    expect(isIssueStatus("done")).toBe(true)
    expect(isIssueStatus("closed")).toBe(false)
    expect(isIssuePriority("urgent")).toBe(true)
    expect(isIssuePriority(3)).toBe(false)
  })

  it("strips the indexed mirror from the wire row", () => {
    const wire = toIssueWire(issue({ externalKeys: ["github:o/r#1"] }))
    expect("externalKeys" in wire).toBe(false)
    expect(wire.identifier).toBe("MERC-1")
  })
})

describe("applyIssueAction accepted completion-hold verification (P1-01, R2-H1/H2/H4)", () => {
  const heldIssue = (deliveryId = "dd-1", runId = "root-1"): Issue =>
    issue({
      status: "in_review",
      completionHold: {
        rootRunId: "root-1",
        profile: "pr-reviewed",
        since: 1,
        accepted: {
          at: 10,
          by: { kind: "human" },
          runId,
          deliveryId,
          digest: "head-1",
        },
      },
    })

  beforeEach(() => {
    mockApplyBulk.mockClear()
    mockResetHoldAcceptance.mockClear()
    mockGetIssue.mockReset()
    mockGetExecutionRun.mockReset().mockResolvedValue({ id: "root-1", status: "running" })
    mockListDeliveryDecisions.mockReset()
    mockMatchesRevision.mockReset().mockResolvedValue(true)
    mockGetIssueRun.mockReset()
  })

  it("refuses automation moving to done and resets hold when changeset head drifted (R2-H4)", async () => {
    const row = heldIssue("dd-1", "root-1")
    mockGetIssue.mockResolvedValueOnce(row)
    mockListDeliveryDecisions.mockResolvedValueOnce([
      {
        id: "dd-1",
        status: "approved",
        deliveryDecision: {
          kind: "acceptance",
          subject: { kind: "changeset", id: "cs-1" },
          subjectRevision: "head-1",
          outcome: { outcome: "approve", at: 10 },
        },
      },
    ])
    mockMatchesRevision.mockResolvedValueOnce(false)

    const out = await applyIssueAction(
      row,
      { kind: "status", to: "done" },
      { kind: "agent", id: "wf" }
    )
    expect(out).toEqual({ applied: 0, skipped: 1, failed: 0, reason: "acceptance-required" })
    expect(mockResetHoldAcceptance).toHaveBeenCalledWith("i1", "root-1")
    expect(mockApplyBulk).not.toHaveBeenCalled()
  })

  it("fails closed when the holding root is missing, terminal, or closed regardless of caller (R2-H2)", async () => {
    const row = heldIssue("dd-1", "root-1")
    mockGetIssue.mockResolvedValueOnce(row)
    mockGetExecutionRun.mockResolvedValueOnce(undefined)
    expect(
      await applyIssueAction(
        row,
        { kind: "status", to: "done" },
        { kind: "agent", id: "other-plugin" }
      )
    ).toEqual({ applied: 0, skipped: 1, failed: 0, reason: "acceptance-required" })

    mockGetIssue.mockResolvedValueOnce(row)
    mockGetExecutionRun.mockResolvedValueOnce({ id: "root-1", status: "cancelled" })
    expect(
      await applyIssueAction(
        row,
        { kind: "status", to: "done" },
        { kind: "agent", id: "other-plugin" }
      )
    ).toEqual({ applied: 0, skipped: 1, failed: 0, reason: "acceptance-required" })
    expect(mockApplyBulk).not.toHaveBeenCalled()
  })

  it("preserves direct human artifact deliverable acceptances (`delivery:<digest>`) instead of wiping them (R2-H1)", async () => {
    const row = heldIssue("delivery:head-1", "irun-1")
    mockGetIssue.mockResolvedValueOnce(row)
    mockGetIssueRun.mockResolvedValueOnce({
      id: "irun-1",
      issueId: "i1",
      artifacts: [
        {
          label: "Report",
          href: "artifact:a1",
          delivery: { id: "delivery:head-1", digest: "head-1", acceptedAt: 10 },
        },
      ],
    })

    const out = await applyIssueAction(
      row,
      { kind: "status", to: "done" },
      { kind: "agent", id: "plugin:p" }
    )
    expect(out).toEqual({ applied: 1, skipped: 0, failed: 0 })
    expect(mockResetHoldAcceptance).not.toHaveBeenCalled()
    expect(mockListDeliveryDecisions).not.toHaveBeenCalled()
    expect(mockApplyBulk).toHaveBeenCalledTimes(1)
  })
})
