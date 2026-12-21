jest.mock("@/lib/execution/personal-visibility", () => ({
  preparePersonalDerivedHistory: jest.fn(async (_sessionId: unknown, messages: unknown[]) => ({
    messages,
    visibilityDigest: "test-visibility",
    withheldMessageIds: [],
    readers: [],
  })),
}))
import { preparePersonalDerivedHistory } from "@/lib/execution/personal-visibility"

import {
  registerTeamRunContext,
  getTeamRunContext,
  unregisterTeamRunContext,
  __resetTeamRunContextForTesting,
  visibleTeamDerivedText,
  getTeamRunContextForTeam,
  type TeamRunContext,
} from "./team-run-context"
import type { AgentTeam } from "@cognia/plugin-contract/types/agent/agent-team"

const fakeCtx = (runId: string): TeamRunContext =>
  ({
    runId,
    teamId: "team-1",
    team: { id: "team-1" } as unknown as AgentTeam,
    pool: {} as TeamRunContext["pool"],
    budget: {} as TeamRunContext["budget"],
    notifier: {} as TeamRunContext["notifier"],
    concurrency: {} as TeamRunContext["concurrency"],
    modelPref: {} as TeamRunContext["modelPref"],
    storeWriter: {} as TeamRunContext["storeWriter"],
    resolvedCapabilities: new Map(),
    externalAgentInstances: new Map(),
  }) satisfies TeamRunContext

describe("TeamRunContext registry", () => {
  beforeEach(() => {
    __resetTeamRunContextForTesting()
  })

  it("register then get returns the same context", () => {
    const ctx = fakeCtx("run-1")
    registerTeamRunContext(ctx)
    expect(getTeamRunContext("run-1")).toBe(ctx)
  })

  it("retains the workflow knowledge ceiling and frozen revisions on the run context", () => {
    const knowledgeAccess = {
      entrypoint: "http" as const,
      allowedKnowledgeBaseIds: ["kb"],
      revisionBindings: { kb: ["gen"] },
    }
    registerTeamRunContext({ ...fakeCtx("knowledge-run"), knowledgeAccess })
    expect(getTeamRunContext("knowledge-run")?.knowledgeAccess).toEqual(knowledgeAccess)
  })

  it("get returns undefined for unknown runId", () => {
    expect(getTeamRunContext("missing")).toBeUndefined()
  })

  it("refuses to guess a run when concurrent Host contexts share a team", () => {
    const first = fakeCtx("one")
    registerTeamRunContext(first)
    expect(getTeamRunContextForTeam("team-1")).toBe(first)
    const second = fakeCtx("two")
    const releaseReservation = jest.fn()
    second.storeWriter.claimTaskForDispatch = () => ({ ok: true, releaseReservation })
    registerTeamRunContext(second)
    expect(getTeamRunContextForTeam("team-1")).toBeUndefined()
    unregisterTeamRunContext("one")
    const current = getTeamRunContextForTeam("team-1")
    const claim = current?.storeWriter.claimTaskForDispatch?.("team-1", "t")
    expect(claim?.releaseReservation).toBe(releaseReservation)
  })

  it("uses the Host plan root for adapted team prompts and the real source root for summaries", async () => {
    const ctx = { ...fakeCtx("plan-workflow"), personalExecutionRunId: "execution:plan:p" }
    await visibleTeamDerivedText(ctx, "artifact", "summary", ["source-root"])
    expect(preparePersonalDerivedHistory).toHaveBeenLastCalledWith(
      undefined,
      [{ id: "summary", content: "artifact" }],
      { executionRunId: "execution:plan:p", runIds: ["source-root"] }
    )
  })

  it("unregister drops the context", () => {
    registerTeamRunContext(fakeCtx("run-2"))
    unregisterTeamRunContext("run-2")
    expect(getTeamRunContext("run-2")).toBeUndefined()
  })

  it("re-registering same runId replaces previous entry", () => {
    const a = fakeCtx("run-3")
    const b = fakeCtx("run-3")
    registerTeamRunContext(a)
    registerTeamRunContext(b)
    expect(getTeamRunContext("run-3")).toBe(b)
  })

  it("multiple runs coexist independently", () => {
    const a = fakeCtx("run-A")
    const b = fakeCtx("run-B")
    registerTeamRunContext(a)
    registerTeamRunContext(b)
    expect(getTeamRunContext("run-A")).toBe(a)
    expect(getTeamRunContext("run-B")).toBe(b)
  })

  it("keeps the run-scoped Registry workspace controller as the writable authority", () => {
    const workspaceController = { openDispatch: jest.fn() }
    const ctx = {
      ...fakeCtx("run-registry"),
      workspaceController,
    } as unknown as TeamRunContext

    registerTeamRunContext(ctx)

    expect(getTeamRunContext("run-registry")?.workspaceController).toBe(workspaceController)
  })

  describe("leak guards", () => {
    let warn: jest.SpyInstance

    beforeEach(() => {
      warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    })
    afterEach(() => {
      warn.mockRestore()
    })

    it("warns when re-registering a still-live runId (un-unregistered)", () => {
      registerTeamRunContext(fakeCtx("dup"))
      registerTeamRunContext(fakeCtx("dup"))
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/already registered/i))
    })

    it("does not warn on a normal register → unregister → register cycle", () => {
      registerTeamRunContext(fakeCtx("cycle"))
      unregisterTeamRunContext("cycle")
      registerTeamRunContext(fakeCtx("cycle"))
      expect(warn).not.toHaveBeenCalled()
    })

    it("warns once the registry grows past the soft limit (leak signal)", () => {
      for (let i = 0; i < 70; i++) registerTeamRunContext(fakeCtx(`run-${i}`))
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/registry size|leak/i))
    })
  })
})
