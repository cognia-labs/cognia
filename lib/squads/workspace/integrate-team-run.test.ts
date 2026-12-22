import type {
  IntegrateChangesetsInput,
  IntegrationOutcome,
} from "@/lib/scm/integration/orchestrator"
import type { ChangesetReviewResult } from "@/lib/scm/review/review-changeset"
import type { AgentChangeset, CaptureChangeset, ChangesetReview } from "@/lib/scm/types"

import {
  DEFAULT_AGENT_TEAM_INTEGRATION,
  integrateTeamRun,
  integrationBranchName,
  orderByDependencies,
  stackLayerBranchName,
  stackLayerPosition,
  teamIntegrationGap,
  type AgentTeamIntegrationDeps,
  type TeamIntegrationCandidate,
} from "./integrate-team-run"

function candidate(taskId: string, logicalRootId = "app"): TeamIntegrationCandidate {
  return {
    key: `${logicalRootId}:${taskId}`,
    taskId,
    teammateName: `mate-${taskId}`,
    logicalRootId,
    sourceRoot: `/repo/${logicalRootId}`,
    workspaceId: `ws-${logicalRootId}-${taskId}`,
  }
}

type Verdict = "approve" | "human" | "changes" | "failingCheck"

/**
 * A run where each task's review outcome is scripted, and the queue composes
 * whatever it is given except `conflicting` changesets.
 */
function scenario(
  options: {
    verdicts?: Record<string, Verdict>
    unchanged?: string[]
    conflicting?: string[]
    currentBranch?: string | null
    /** Repositories whose checkout is on a detached HEAD. */
    detachedRoots?: string[]
    /** Tasks whose capture fails with a host error. */
    failCapture?: string[]
    existingBranch?: boolean
    /** What earlier legs of the run captured. */
    earlier?: AgentChangeset[]
  } = {}
) {
  const captured: CaptureChangeset[] = []
  const changesets = new Map<string, AgentChangeset>()
  for (const changeset of options.earlier ?? []) changesets.set(changeset.changesetId, changeset)
  const taskOf = (workspaceId: string) => workspaceId.split("-").slice(2).join("-")
  const host = {
    listChangesets: jest.fn(async (filter?: { ownerRef?: string | null }) =>
      [...changesets.values()].filter((changeset) => changeset.ownerRef === filter?.ownerRef)
    ),
    abandonChangeset: jest.fn(async (changesetId: string) => {
      const changeset = { ...changesets.get(changesetId)!, state: "abandoned" as const }
      changesets.set(changesetId, changeset)
      return changeset
    }),
    captureChangeset: jest.fn(async (input: CaptureChangeset) => {
      captured.push(input)
      const task = taskOf(input.workspaceId)
      if (options.unchanged?.includes(task))
        throw { code: "nothing_to_capture", message: "nothing" }
      if (options.failCapture?.includes(task))
        throw { code: "overlay_conflict", message: `src/${task}.ts` }
      // An unchanged tree keeps its record, as the host does.
      if (input.changesetId) return changesets.get(input.changesetId)!
      const changeset = {
        changesetId: changesets.has(`cs-${task}`) ? `cs-${task}-again` : `cs-${task}`,
        workspaceId: input.workspaceId,
        ownerRef: "run-1",
        state: "draft",
        headSha: `h-${task}`,
        targetRef: input.targetRef,
        dependsOn: input.dependsOn ?? [],
        requiredChecks: input.requiredChecks ?? [],
        checks: [],
        review: null,
      } as unknown as AgentChangeset
      changesets.set(changeset.changesetId, changeset)
      return changeset
    }),
  }
  const review = jest.fn(
    async (
      changesetId: string,
      reviewOptions?: { keepPersonVerdict?: boolean }
    ): Promise<ChangesetReviewResult> => {
      const changeset = changesets.get(changesetId)!
      if (reviewOptions?.keepPersonVerdict)
        return { changeset, policy: null, risk: null, agent: null, checks: [] }
      const task = changesetId.replace(/^cs-|-again$/g, "")
      const verdict = options.verdicts?.[task] ?? "approve"
      const reviewRecord: ChangesetReview = {
        headSha: changeset.headSha,
        verdict: verdict === "changes" ? "requestChanges" : "approve",
        reviewer: "agent",
        riskTier: verdict === "human" ? "high" : "low",
        reasons: [],
        findings: [],
        requiresHumanApproval: verdict === "human",
        recordedAt: 1,
      }
      const reviewed = {
        ...changeset,
        review: reviewRecord,
        requiredChecks: verdict === "failingCheck" ? ["unit"] : changeset.requiredChecks,
        checks:
          verdict === "failingCheck"
            ? [
                {
                  headSha: changeset.headSha,
                  profileId: "unit",
                  outcome: "failed" as const,
                  tier: null,
                  reportDigest: null,
                  logTail: null,
                  ranAt: 1,
                },
              ]
            : [],
      }
      return { changeset: reviewed, policy: null, risk: null, agent: null, checks: [] }
    }
  )
  const integrate = jest.fn(
    async (input: IntegrateChangesetsInput): Promise<IntegrationOutcome> => ({
      kind: "published",
      analysis: {
        order: input.changesetIds,
        predictedConflicts: [],
        overlaps: [],
        prediction: "mergeTree",
        cycles: [],
      },
      run: {
        integrationId: `int-${input.targetRef}`,
        resultSha: "result",
        items: input.changesetIds.map((changesetId) => ({
          changesetId,
          headSha: "h",
          outcome: options.conflicting?.includes(changesetId) ? "conflicted" : "merged",
          conflictFiles: [],
          commitSha: null,
        })),
      } as never,
      dropped: [],
    })
  )
  const createBranch = jest.fn(async () => undefined)
  const deps: AgentTeamIntegrationDeps = {
    host: host as never,
    review,
    integrate,
    currentBranch: jest.fn(async (sourceRoot: string) =>
      options.detachedRoots?.some((root) => sourceRoot === `/repo/${root}`)
        ? null
        : options.currentBranch === undefined
          ? "main"
          : options.currentBranch
    ),
    branchExists: jest.fn(async () => options.existingBranch ?? false),
    createBranch,
    signal: new AbortController().signal,
  }
  return { deps, captured, host, review, integrate, createBranch }
}

describe("orderByDependencies", () => {
  it("puts every task after the tasks it depends on", () => {
    const ordered = orderByDependencies([candidate("c"), candidate("a"), candidate("b")], {
      c: ["b"],
      b: ["a"],
    })
    expect(ordered.map((entry) => entry.taskId)).toEqual(["a", "b", "c"])
  })

  it("ignores dependencies on tasks that are not candidates and keeps cycles stable", () => {
    expect(
      orderByDependencies([candidate("a")], { a: ["gone"] }).map((entry) => entry.taskId)
    ).toEqual(["a"])
    const cyclic = orderByDependencies([candidate("a"), candidate("b")], { a: ["b"], b: ["a"] })
    expect(cyclic.map((entry) => entry.taskId).sort()).toEqual(["a", "b"])
  })
})

describe("integrationBranchName", () => {
  it("is one branch per run, suffixed per repository only when there are several", () => {
    expect(integrationBranchName("run 1", "app", false)).toBe("agent/run-1/integrated")
    expect(integrationBranchName("run-1", "docs", true)).toBe("agent/run-1/integrated-docs")
  })
})

describe("integrateTeamRun", () => {
  it("captures in dependency order, declares dependencies, and integrates into a run branch", async () => {
    const s = scenario()
    const result = await integrateTeamRun(
      "run-1",
      [candidate("b"), candidate("a")],
      { b: ["a"] },
      DEFAULT_AGENT_TEAM_INTEGRATION,
      s.deps
    )
    expect(s.createBranch).toHaveBeenCalledWith("/repo/app", "agent/run-1/integrated", "HEAD")
    expect(s.captured.map((input) => [input.workspaceId, input.dependsOn])).toEqual([
      ["ws-app-a", []],
      ["ws-app-b", ["cs-a"]],
    ])
    expect(s.integrate).toHaveBeenCalledWith(
      expect.objectContaining({
        changesetIds: ["cs-a", "cs-b"],
        targetRef: "refs/heads/agent/run-1/integrated",
        strategy: "merge",
        onConflict: "skip",
      })
    )
    expect(result.roots[0]).toEqual(
      expect.objectContaining({
        outcome: "published",
        createdBranch: "agent/run-1/integrated",
        merged: ["cs-a", "cs-b"],
        integrationId: "int-refs/heads/agent/run-1/integrated",
      })
    )
    expect(result.changesets).toEqual({ "app:a": "cs-a", "app:b": "cs-b" })
  })

  it("holds back what owes a human, and everything that depends on it", async () => {
    const s = scenario({ verdicts: { a: "human" } })
    const result = await integrateTeamRun(
      "run-1",
      [candidate("a"), candidate("b"), candidate("c")],
      { b: ["a"] },
      DEFAULT_AGENT_TEAM_INTEGRATION,
      s.deps
    )
    expect(s.integrate).toHaveBeenCalledWith(expect.objectContaining({ changesetIds: ["cs-c"] }))
    expect(result.roots[0].awaitingApproval.sort()).toEqual(["cs-a", "cs-b"])
    expect(result.roots[0].holds).toEqual([
      {
        key: "app:b",
        changesetId: "cs-b",
        cause: "provider_awaiting_approval",
        provider: { key: "app:a", logicalRootId: "app", taskId: "a", changesetId: "cs-a" },
      },
    ])
  })

  it("holds a dependent whose prerequisite's capture failed, in the same repository", async () => {
    const s = scenario({ failCapture: ["a"] })
    const result = await integrateTeamRun(
      "run-1",
      [candidate("a"), candidate("b"), candidate("c")],
      { b: ["a"] },
      DEFAULT_AGENT_TEAM_INTEGRATION,
      s.deps
    )
    expect(s.integrate).toHaveBeenCalledWith(expect.objectContaining({ changesetIds: ["cs-c"] }))
    expect(result.roots[0].failed).toEqual([{ key: "app:a", reason: "overlay_conflict" }])
    expect(result.roots[0].awaitingApproval).toEqual(["cs-b"])
    expect(result.roots[0].holds).toEqual([
      {
        key: "app:b",
        changesetId: "cs-b",
        cause: "provider_failed",
        provider: { key: "app:a", logicalRootId: "app", taskId: "a", changesetId: null },
      },
    ])
  })

  it("holds a dependent whose prerequisite's teammate did not succeed", async () => {
    const s = scenario()
    const result = await integrateTeamRun(
      "run-1",
      [candidate("b")],
      { b: ["a"] },
      DEFAULT_AGENT_TEAM_INTEGRATION,
      s.deps,
      { unsuccessfulTasks: ["a"] }
    )
    expect(s.integrate).not.toHaveBeenCalled()
    expect(result.roots[0].holds).toEqual([
      {
        key: "app:b",
        changesetId: "cs-b",
        cause: "provider_failed",
        provider: { key: null, logicalRootId: null, taskId: "a", changesetId: null },
      },
    ])
  })

  it("never integrates a change a reviewer asked to change, or one whose checks did not pass", async () => {
    const s = scenario({ verdicts: { a: "changes", b: "failingCheck" } })
    const result = await integrateTeamRun(
      "run-1",
      [candidate("a"), candidate("b")],
      {},
      DEFAULT_AGENT_TEAM_INTEGRATION,
      s.deps
    )
    expect(s.integrate).not.toHaveBeenCalled()
    expect(result.roots[0]).toEqual(
      expect.objectContaining({
        outcome: "nothingToIntegrate",
        changesRequested: ["cs-a"],
        awaitingApproval: ["cs-b"],
      })
    )
  })

  it("passes the union of the run's and each review's required checks to the queue", async () => {
    const s = scenario()
    s.review.mockImplementation(async (changesetId: string) => ({
      changeset: {
        changesetId,
        headSha: "h",
        dependsOn: [],
        requiredChecks: [],
        checks: [
          {
            headSha: "h",
            profileId: "lint",
            outcome: "passed",
            tier: null,
            reportDigest: null,
            logTail: null,
            ranAt: 1,
          },
        ],
        review: { headSha: "h", verdict: "approve", requiresHumanApproval: false },
      } as never,
      policy: { requiredChecks: ["lint"] } as never,
      risk: null,
      agent: null,
      checks: [],
    }))
    await integrateTeamRun(
      "run-1",
      [candidate("a")],
      {},
      { ...DEFAULT_AGENT_TEAM_INTEGRATION, requiredChecks: ["unit"] },
      s.deps
    )
    expect(s.integrate.mock.calls[0][0].requiredChecks.sort()).toEqual(["lint", "unit"])
    expect(s.captured[0].requiredChecks).toEqual(["unit"])
  })

  it("reports teammates that changed nothing and keeps the rest", async () => {
    const s = scenario({ unchanged: ["a"] })
    const result = await integrateTeamRun(
      "run-1",
      [candidate("a"), candidate("b")],
      {},
      DEFAULT_AGENT_TEAM_INTEGRATION,
      s.deps
    )
    expect(result.roots[0].unchanged).toEqual(["app:a"])
    expect(result.roots[0].merged).toEqual(["cs-b"])
  })

  it("reports a conflicting changeset from the queue without counting it merged", async () => {
    const s = scenario({ conflicting: ["cs-b"] })
    const result = await integrateTeamRun(
      "run-1",
      [candidate("a"), candidate("b")],
      {},
      DEFAULT_AGENT_TEAM_INTEGRATION,
      s.deps
    )
    expect(result.roots[0]).toEqual(
      expect.objectContaining({ merged: ["cs-a"], conflicted: ["cs-b"] })
    )
  })

  it("integrates into the base branch only when asked, and refuses a detached checkout", async () => {
    const onBase = scenario()
    await integrateTeamRun(
      "run-1",
      [candidate("a")],
      {},
      { ...DEFAULT_AGENT_TEAM_INTEGRATION, target: "base" },
      onBase.deps
    )
    expect(onBase.createBranch).not.toHaveBeenCalled()
    expect(onBase.integrate).toHaveBeenCalledWith(
      expect.objectContaining({ targetRef: "refs/heads/main" })
    )

    const detached = scenario({ currentBranch: null })
    const result = await integrateTeamRun(
      "run-1",
      [candidate("a")],
      {},
      { ...DEFAULT_AGENT_TEAM_INTEGRATION, target: "base" },
      detached.deps
    )
    expect(result.roots[0]).toEqual(
      expect.objectContaining({ outcome: "blocked", reason: "base_detached" })
    )
    expect(detached.host.captureChangeset).not.toHaveBeenCalled()
  })

  it("reuses the run branch on a rerun instead of recreating it", async () => {
    const s = scenario({ existingBranch: true })
    const result = await integrateTeamRun(
      "run-1",
      [candidate("a")],
      {},
      DEFAULT_AGENT_TEAM_INTEGRATION,
      s.deps
    )
    expect(s.createBranch).not.toHaveBeenCalled()
    expect(result.roots[0].createdBranch).toBeNull()
  })

  it("integrates each repository separately, one branch each", async () => {
    const s = scenario()
    const result = await integrateTeamRun(
      "run-1",
      [candidate("a", "app"), candidate("b", "docs")],
      {},
      DEFAULT_AGENT_TEAM_INTEGRATION,
      s.deps
    )
    expect(s.createBranch.mock.calls).toEqual([
      ["/repo/app", "agent/run-1/integrated-app", "HEAD"],
      ["/repo/docs", "agent/run-1/integrated-docs", "HEAD"],
    ])
    expect(result.roots.map((root) => [root.logicalRootId, root.merged])).toEqual([
      ["app", ["cs-a"]],
      ["docs", ["cs-b"]],
    ])
  })

  it("records a capture or review failure and goes on with the others", async () => {
    const s = scenario()
    s.host.captureChangeset.mockRejectedValueOnce({ code: "overlay_conflict", message: "src/a.ts" })
    s.review.mockRejectedValueOnce(new Error("no model"))
    const result = await integrateTeamRun(
      "run-1",
      [candidate("a"), candidate("b"), candidate("c")],
      {},
      DEFAULT_AGENT_TEAM_INTEGRATION,
      s.deps
    )
    expect(result.roots[0].failed).toEqual([
      { key: "app:a", reason: "overlay_conflict" },
      { key: "app:b", reason: "review_failed" },
    ])
    expect(result.roots[0].merged).toEqual(["cs-c"])
  })

  describe("across repositories", () => {
    // The prior audit's counterexample (docs/evidence/2026-11-08-cognia-multi-repo-development-audit.md, O5):
    // the app task depends on the SDK task, and the SDK review asks for changes.
    it("does not integrate a consumer while its provider in another repository owes changes", async () => {
      const s = scenario({ verdicts: { sdk: "changes" } })
      const result = await integrateTeamRun(
        "run-1",
        [candidate("sdk", "sdk"), candidate("app", "app")],
        { app: ["sdk"] },
        DEFAULT_AGENT_TEAM_INTEGRATION,
        s.deps
      )
      expect(s.integrate).not.toHaveBeenCalled()
      const [sdk, app] = result.roots
      expect(sdk.changesRequested).toEqual(["cs-sdk"])
      expect(app).toEqual(expect.objectContaining({ merged: [], awaitingApproval: ["cs-app"] }))
      expect(app.holds).toEqual([
        {
          key: "app:app",
          changesetId: "cs-app",
          cause: "provider_changes_requested",
          provider: { key: "sdk:sdk", logicalRootId: "sdk", taskId: "sdk", changesetId: "cs-sdk" },
        },
      ])
    })

    it("integrates the provider's repository first and never declares a foreign changeset to the host", async () => {
      const s = scenario()
      const result = await integrateTeamRun(
        "run-1",
        // Input order puts the consumer first; dependency order must not.
        [candidate("app", "app"), candidate("sdk", "sdk")],
        { app: ["sdk"] },
        DEFAULT_AGENT_TEAM_INTEGRATION,
        s.deps
      )
      expect(s.integrate.mock.calls.map(([input]) => input.changesetIds)).toEqual([["cs-sdk"]])
      // The host composes one repository; a changeset in another is not its to order.
      expect(s.captured.map((input) => [input.workspaceId, input.dependsOn])).toEqual([
        ["ws-sdk-sdk", []],
        ["ws-app-app", []],
      ])
      // Results keep the run's repository order. The SDK merged a change, and
      // nothing checks the app against it, so the app waits for a person
      // (ADR-0227, 2026-11-08 amendment, D15).
      expect(result.roots.map((root) => [root.logicalRootId, root.merged])).toEqual([
        ["app", []],
        ["sdk", ["cs-sdk"]],
      ])
      expect(result.roots[0].awaitingApproval).toEqual(["cs-app"])
      expect(result.roots[0].holds).toEqual([
        {
          key: "app:app",
          changesetId: "cs-app",
          cause: "provider_changed",
          provider: { key: "sdk:sdk", logicalRootId: "sdk", taskId: "sdk", changesetId: "cs-sdk" },
        },
      ])
    })

    it("holds a consumer whose provider changed through a repository edge too", async () => {
      const s = scenario()
      const result = await integrateTeamRun(
        "run-1",
        [candidate("sdk", "sdk"), candidate("app", "app"), candidate("docs", "docs")],
        {},
        DEFAULT_AGENT_TEAM_INTEGRATION,
        s.deps,
        { repositoryDependencies: { app: ["sdk"] } }
      )
      const byRoot = Object.fromEntries(result.roots.map((root) => [root.logicalRootId, root]))
      expect(byRoot.sdk!.merged).toEqual(["cs-sdk"])
      expect(byRoot.app!.holds).toEqual([
        expect.objectContaining({ cause: "provider_changed", changesetId: "cs-app" }),
      ])
      // A repository nothing depends on goes in as before.
      expect(byRoot.docs!.merged).toEqual(["cs-docs"])
    })

    it("holds a consumer whose declared dependency names no repository of the run, or several", async () => {
      const s = scenario()
      const dependency = {
        repository: "github.com/org/sdk",
        reason: "ambiguous" as const,
        matches: ["sdk", "mirror"],
      }
      const result = await integrateTeamRun(
        "run-1",
        [candidate("sdk", "sdk"), candidate("app", "app")],
        {},
        DEFAULT_AGENT_TEAM_INTEGRATION,
        s.deps,
        { unresolvedDependencies: { app: [dependency] } }
      )
      const app = result.roots.find((root) => root.logicalRootId === "app")!
      expect(app.merged).toEqual([])
      expect(app.awaitingApproval).toEqual(["cs-app"])
      expect(app.holds).toEqual([
        {
          key: "app:app",
          changesetId: "cs-app",
          cause: "dependency_unresolved",
          provider: null,
          dependency,
        },
      ])
      expect(result.roots.find((root) => root.logicalRootId === "sdk")!.merged).toEqual(["cs-sdk"])
    })

    it("holds a consumer whose provider's capture failed in another repository", async () => {
      const s = scenario({ failCapture: ["sdk"] })
      const result = await integrateTeamRun(
        "run-1",
        [candidate("sdk", "sdk"), candidate("app", "app")],
        { app: ["sdk"] },
        DEFAULT_AGENT_TEAM_INTEGRATION,
        s.deps
      )
      expect(s.integrate).not.toHaveBeenCalled()
      expect(result.roots[1].holds).toEqual([
        expect.objectContaining({
          key: "app:app",
          cause: "provider_failed",
          provider: { key: "sdk:sdk", logicalRootId: "sdk", taskId: "sdk", changesetId: null },
        }),
      ])
    })

    it("holds a consumer whose provider went to its queue and did not merge", async () => {
      const s = scenario({ conflicting: ["cs-sdk"] })
      const result = await integrateTeamRun(
        "run-1",
        [candidate("sdk", "sdk"), candidate("app", "app")],
        { app: ["sdk"] },
        DEFAULT_AGENT_TEAM_INTEGRATION,
        s.deps
      )
      expect(s.integrate.mock.calls.map(([input]) => input.changesetIds)).toEqual([["cs-sdk"]])
      expect(result.roots[0].conflicted).toEqual(["cs-sdk"])
      expect(result.roots[1].holds).toEqual([
        expect.objectContaining({ key: "app:app", cause: "provider_not_merged" }),
      ])
    })

    it("holds a consumer whose provider's repository was blocked", async () => {
      const s = scenario({ detachedRoots: ["sdk"] })
      const result = await integrateTeamRun(
        "run-1",
        [candidate("sdk", "sdk"), candidate("app", "app")],
        { app: ["sdk"] },
        { ...DEFAULT_AGENT_TEAM_INTEGRATION, target: "base" },
        s.deps
      )
      expect(result.roots[0]).toEqual(
        expect.objectContaining({ outcome: "blocked", reason: "base_detached" })
      )
      expect(s.integrate).not.toHaveBeenCalled()
      expect(result.roots[1].holds).toEqual([
        expect.objectContaining({ key: "app:app", cause: "provider_blocked" }),
      ])
    })

    it("follows a repository binding's dependsOn when no task edge exists", async () => {
      const s = scenario({ verdicts: { sdk: "human" } })
      const result = await integrateTeamRun(
        "run-1",
        [candidate("app", "app"), candidate("docs", "docs"), candidate("sdk", "sdk")],
        {},
        DEFAULT_AGENT_TEAM_INTEGRATION,
        s.deps,
        { repositoryDependencies: { app: ["sdk"], docs: ["sdk"] } }
      )
      expect(s.integrate).not.toHaveBeenCalled()
      for (const root of result.roots.filter((entry) => entry.logicalRootId !== "sdk")) {
        expect(root.holds).toEqual([
          expect.objectContaining({
            cause: "provider_awaiting_approval",
            provider: expect.objectContaining({ logicalRootId: "sdk", changesetId: "cs-sdk" }),
          }),
        ])
      }
    })

    it("integrates nothing in a repository dependency cycle", async () => {
      const s = scenario()
      const result = await integrateTeamRun(
        "run-1",
        [candidate("app", "app"), candidate("sdk", "sdk")],
        {},
        DEFAULT_AGENT_TEAM_INTEGRATION,
        s.deps,
        { repositoryDependencies: { app: ["sdk"], sdk: ["app"] } }
      )
      expect(s.integrate).not.toHaveBeenCalled()
      const causes = Object.fromEntries(
        result.roots.map((root) => [root.logicalRootId, root.holds.map((hold) => hold.cause)])
      )
      expect(causes).toEqual({ sdk: ["dependency_cycle"], app: ["provider_held"] })
    })

    it("lets a consumer of an unchanged provider through", async () => {
      const s = scenario({ unchanged: ["sdk"] })
      const result = await integrateTeamRun(
        "run-1",
        [candidate("sdk", "sdk"), candidate("app", "app")],
        { app: ["sdk"] },
        DEFAULT_AGENT_TEAM_INTEGRATION,
        s.deps
      )
      expect(result.roots[1]).toEqual(expect.objectContaining({ merged: ["cs-app"], holds: [] }))
    })
  })
})

/** A changeset an earlier leg of `run-1` captured for `taskId`. */
function earlier(taskId: string, over: Partial<AgentChangeset>, root = "app"): AgentChangeset {
  return {
    changesetId: `cs-${taskId}`,
    workspaceId: `ws-${root}-${taskId}`,
    ownerRef: "run-1",
    state: "approved",
    headSha: `h-${taskId}`,
    dependsOn: [],
    requiredChecks: [],
    checks: [],
    review: null,
    approval: null,
    createdAt: 1,
    ...over,
  } as AgentChangeset
}

/** A person approved this head. */
const approved = (taskId: string): Partial<AgentChangeset> => ({
  review: {
    headSha: `h-${taskId}`,
    verdict: "approve",
    reviewer: "user",
    riskTier: "high",
    reasons: [],
    findings: [],
    requiresHumanApproval: true,
    recordedAt: 2,
  },
  approval: { headSha: `h-${taskId}`, approver: "user", approvedAt: 2 },
})

describe("integrateTeamRun: a later leg of the run (D08)", () => {
  const run = (s: ReturnType<typeof scenario>, ...args: Parameters<typeof candidate>[]) =>
    integrateTeamRun(
      "run-1",
      args.map((each) => candidate(...each)),
      { b: ["a"] },
      DEFAULT_AGENT_TEAM_INTEGRATION,
      s.deps
    )

  it("integrates a change once a person approved its head, without reviewing over the approval", async () => {
    const s = scenario({ verdicts: { a: "human" }, earlier: [earlier("a", approved("a"))] })
    const result = await run(s, ["a"])
    expect(s.captured[0]).toMatchObject({ changesetId: "cs-a" })
    expect(s.review).toHaveBeenCalledWith("cs-a", { keepPersonVerdict: true })
    expect(result.roots[0].merged).toEqual(["cs-a"])
    expect(teamIntegrationGap(result)).toBeNull()
  })

  it("asks again when the approval was for another head", async () => {
    const s = scenario({
      verdicts: { a: "human" },
      earlier: [earlier("a", { ...approved("a"), headSha: "h-new" })],
    })
    const result = await run(s, ["a"])
    expect(result.roots[0].awaitingApproval).toEqual(["cs-a"])
  })

  it("keeps what already merged and lets its dependents in", async () => {
    const s = scenario({ earlier: [earlier("a", { state: "merged" })] })
    const result = await run(s, ["a"], ["b"])
    expect(s.captured.map((input) => input.workspaceId)).toEqual(["ws-app-b"])
    expect(s.captured[0].dependsOn).toEqual([])
    expect(s.integrate).toHaveBeenCalledWith(expect.objectContaining({ changesetIds: ["cs-b"] }))
    expect(result.changesets).toEqual({ "app:a": "cs-a", "app:b": "cs-b" })
    expect(teamIntegrationGap(result)).toBeNull()
  })

  it.each(["abandoned", "rolledBack"] as const)(
    "leaves out a change a person %s, and counts it settled",
    async (state) => {
      const s = scenario({ earlier: [earlier("a", { state })] })
      const result = await run(s, ["a"])
      expect(s.host.captureChangeset).not.toHaveBeenCalled()
      expect(result.roots[0].abandoned).toEqual(["cs-a"])
      expect(teamIntegrationGap(result)).toBeNull()
    }
  )

  it("tries a change the queue gave back again as a new changeset", async () => {
    const s = scenario({ earlier: [earlier("a", { state: "conflicted" })] })
    const result = await run(s, ["a"])
    expect(s.host.abandonChangeset).toHaveBeenCalledWith("cs-a")
    expect(result.roots[0].merged).toEqual(["cs-a-again"])
  })

  it("takes a person's approval as the decision a cross-repository consumer waits for", async () => {
    const s = scenario({
      earlier: [earlier("a", { state: "merged" }, "sdk"), earlier("b", approved("b"), "app")],
    })
    const result = await run(s, ["a", "sdk"], ["b", "app"])
    expect(result.roots.map((root) => [root.logicalRootId, root.merged])).toEqual([
      ["sdk", []],
      ["app", ["cs-b"]],
    ])
    expect(teamIntegrationGap(result)).toBeNull()
  })
})

describe("integrateTeamRun: one layer per task (R08)", () => {
  const stack = {
    ...DEFAULT_AGENT_TEAM_INTEGRATION,
    stack: { startPoint: jest.fn(async () => "origin/main") },
  }
  const layer = (position: number, task: string) => `agent/run-1/stack/00${position}-${task}`
  const run = (
    s: ReturnType<typeof scenario>,
    tasks: string[],
    dependencies: Record<string, string[]> = { b: ["a"] }
  ) =>
    integrateTeamRun(
      "run-1",
      tasks.map((task) => candidate(task)),
      dependencies,
      stack,
      s.deps
    )

  it("starts at the pull request's base and puts each task on the one before it", async () => {
    const s = scenario()
    const result = await run(s, ["b", "a", "c"])
    expect(s.createBranch.mock.calls).toEqual([
      ["/repo/app", layer(1, "a"), "origin/main"],
      ["/repo/app", layer(2, "b"), layer(1, "a")],
      ["/repo/app", layer(3, "c"), layer(2, "b")],
    ])
    expect(s.integrate.mock.calls.map(([input]) => [input.targetRef, input.changesetIds])).toEqual([
      [`refs/heads/${layer(1, "a")}`, ["cs-a"]],
      [`refs/heads/${layer(2, "b")}`, ["cs-b"]],
      [`refs/heads/${layer(3, "c")}`, ["cs-c"]],
    ])
    expect(result.roots[0].layers).toEqual([
      { taskId: "a", changesetId: "cs-a", branch: layer(1, "a") },
      { taskId: "b", changesetId: "cs-b", branch: layer(2, "b") },
      { taskId: "c", changesetId: "cs-c", branch: layer(3, "c") },
    ])
    expect(teamIntegrationGap(result)).toBeNull()
  })

  it("stops at a layer that waits for a person, and says what waits above it", async () => {
    const s = scenario({ verdicts: { a: "human" } })
    const result = await run(s, ["a", "b", "c"])
    expect(s.integrate).not.toHaveBeenCalled()
    expect(s.captured).toHaveLength(1)
    expect(result.roots[0]).toMatchObject({
      awaitingApproval: ["cs-a"],
      waitingForLayer: ["app:b", "app:c"],
      layers: [],
    })
    expect(teamIntegrationGap(result)).toEqual({
      reason: "integration_awaiting_approval",
      outstanding: 3,
      detail: "app: 1 awaiting approval, 2 waiting for the layer below",
    })
  })

  it("stops at a layer that conflicts", async () => {
    const s = scenario({ conflicting: ["cs-b"] })
    const result = await run(s, ["a", "b", "c"])
    expect(result.roots[0].layers!.map((each) => each.taskId)).toEqual(["a"])
    expect(result.roots[0].waitingForLayer).toEqual(["app:c"])
    expect(teamIntegrationGap(result)?.reason).toBe("integration_blocked")
  })

  it("drops the branch of a task that changed nothing and keeps its position free", async () => {
    const s = scenario({ unchanged: ["a"] })
    const deleteBranch = jest.fn(async () => undefined)
    s.deps.deleteBranch = deleteBranch
    const result = await run(s, ["a", "c"])
    expect(deleteBranch).toHaveBeenCalledWith("/repo/app", layer(1, "a"))
    expect(result.roots[0].layers!.map((each) => each.branch)).toEqual([layer(1, "c")])
  })

  it("goes on from the layers an earlier leg landed, the waiting one first", async () => {
    const s = scenario({
      earlier: [
        earlier("a", { state: "merged", targetRef: `refs/heads/${layer(1, "a")}` }),
        earlier("b", { ...approved("b"), targetRef: `refs/heads/${layer(2, "b")}` }),
      ],
    })
    ;(s.deps.branchExists as jest.Mock).mockImplementation(async (_root: string, name: string) =>
      [layer(1, "a"), layer(2, "b")].includes(name)
    )
    const result = await run(s, ["c", "a", "b"], {})
    expect(s.createBranch.mock.calls).toEqual([["/repo/app", layer(3, "c"), layer(2, "b")]])
    expect(result.roots[0].layers!.map((each) => each.branch)).toEqual([
      layer(1, "a"),
      layer(2, "b"),
      layer(3, "c"),
    ])
    expect(teamIntegrationGap(result)).toBeNull()
  })

  it("names layers per repository when there are several, and reads the position back", () => {
    expect(stackLayerBranchName("run-1", "sdk", true, 12, "t 1")).toBe(
      "agent/run-1/stack/sdk/012-t-1"
    )
    expect(stackLayerPosition("agent/run-1/stack/sdk/012-t-1")).toBe(12)
    expect(stackLayerPosition(layer(1, "a"))).toBe(1)
    expect(stackLayerPosition("agent/run-1/integrated")).toBeNull()
  })
})

describe("integrateTeamRun: into a named branch (R08)", () => {
  const config = { ...DEFAULT_AGENT_TEAM_INTEGRATION, branch: "agent/run-0/stack/001-a" }

  it("lands on that branch, and refuses when it is gone", async () => {
    const s = scenario({ existingBranch: true })
    const result = await integrateTeamRun("run-1", [candidate("a")], {}, config, s.deps)
    expect(s.createBranch).not.toHaveBeenCalled()
    expect(result.roots[0]).toMatchObject({
      targetRef: "refs/heads/agent/run-0/stack/001-a",
      merged: ["cs-a"],
    })
    const gone = await integrateTeamRun("run-1", [candidate("a")], {}, config, scenario().deps)
    expect(gone.roots[0]).toMatchObject({ outcome: "blocked", reason: "branch_missing" })
  })
})

describe("teamIntegrationGap (D08)", () => {
  const integrated = (options: Parameters<typeof scenario>[0], ...tasks: string[]) =>
    integrateTeamRun(
      "run-1",
      tasks.map((taskId) => candidate(taskId)),
      { b: ["a"] },
      {
        ...DEFAULT_AGENT_TEAM_INTEGRATION,
        target: options?.currentBranch === null ? "base" : "branch",
      },
      scenario(options).deps
    )

  it("finds none when everything landed or changed nothing", async () => {
    expect(teamIntegrationGap(await integrated({ unchanged: ["a"] }, "a", "b"))).toBeNull()
  })

  it("waits for approval when that is all that is missing, dependents included", async () => {
    expect(
      teamIntegrationGap(await integrated({ verdicts: { a: "human" } }, "a", "b", "c"))
    ).toEqual({
      reason: "integration_awaiting_approval",
      outstanding: 2,
      detail: "app: 2 awaiting approval",
    })
  })

  it.each([
    ["a change was sent back", { verdicts: { a: "changes" as const } }],
    ["a capture failed", { failCapture: ["a"] }],
    ["a change conflicted", { conflicting: ["cs-a"] }],
    ["the target was refused", { currentBranch: null }],
  ])("is blocked when %s", async (_name, options) => {
    expect(teamIntegrationGap(await integrated(options, "a"))).toMatchObject({
      reason: "integration_blocked",
      outstanding: 1,
    })
  })
})
