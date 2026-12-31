/**
 * @jest-environment jsdom
 */
import "fake-indexeddb/auto"

import type {
  AgentEventEnvelope,
  AgentExecutionSendSpec,
} from "@cognia/agent-config-types/agent-execution"
import type { ExecutionRun } from "@cognia/plugin-contract/types/execution/run"

const claimLease = jest.fn()
const releaseLease = jest.fn()
jest.mock("@/lib/workflow/runtime/run-lease", () => ({
  claimRunLease: (...a: unknown[]) => claimLease(...a),
  releaseRunLease: (...a: unknown[]) => releaseLease(...a),
}))
const appendJournal = jest.fn()
const replayJournal = jest.fn()
jest.mock("@/lib/db/execution-runs", () => ({
  runEventJournal: {
    append: (...a: unknown[]) => appendJournal(...a),
    replay: (...a: unknown[]) => replayJournal(...a),
  },
  semanticRunEvent: (type: string, payload: unknown, opts: { ts?: number }) => ({
    type,
    payload,
    ts: opts.ts,
  }),
}))

const mockLoadPort = jest.fn()
jest.mock("@/lib/modules/ports", () => ({
  loadPort: (...a: unknown[]) => mockLoadPort(...a),
}))

import {
  buildAgentRunRecoveryAnchor,
  hasAgentRunRecoveryAnchor,
  parseAgentRunRecoveryAnchor,
  reconcileCrashedAgentRuns,
  resumeCrashedAgentRun,
  validateRecoveryContinuation,
  type AgentRunRecoveryAnchorV1,
} from "./reconcile-crashed-runs"
import { appendCanonicalEnvelopes, __resetCanonicalLogForTesting } from "./canonical-log"
import { getDb, __resetDbForTesting } from "@/lib/db/schema"

function run(
  id: string,
  status: ExecutionRun["status"],
  kind: ExecutionRun["kind"] = "agent-turn"
) {
  return {
    id,
    kind,
    sourceId: "chat",
    title: id,
    status,
    currentRevision: 0,
    startedAt: 1,
    updatedAt: 1,
  } as ExecutionRun
}

function envelope(
  runId: string,
  sequence: number,
  event: Record<string, unknown>,
  turnId = "t1"
): AgentEventEnvelope {
  return {
    schemaVersion: 1,
    eventId: `${runId}:a1:${sequence}`,
    sequence,
    sessionId: "s1",
    runId,
    turnId,
    attemptId: "a1",
    hostRef: "desktop-sidecar",
    runtime: "claude-agent-sdk",
    timestamp: "2026-07-24T00:00:00.000Z",
    event: event as AgentEventEnvelope["event"],
  }
}

beforeEach(async () => {
  jest.clearAllMocks()
  await __resetDbForTesting()
  __resetCanonicalLogForTesting()
  claimLease.mockResolvedValue("claimed")
  releaseLease.mockResolvedValue(undefined)
  appendJournal.mockResolvedValue({})
  replayJournal.mockResolvedValue([{ type: "run.started", payload: { recoveryAnchor: anchor } }])
})

const anchor: AgentRunRecoveryAnchorV1 = {
  version: 1,
  inboundJobId: "job-1",
  sessionId: "s1",
  sdkSessionId: "sdk-1",
  attemptId: "attempt-1",
  executionFingerprint: "fp-1",
  routeKind: "direct",
  runtimeAdapter: "claude-agent-sdk",
  candidateDeploymentIds: ["deployment-1"],
  modelBindings: { primary: "claude-sonnet-5" },
}

describe("explicit crashed-run resume", () => {
  beforeEach(() => mockLoadPort.mockReset())

  it("finds and continues the job through the inbound-jobs port by default", async () => {
    replayJournal.mockResolvedValueOnce([
      { type: "run.started", payload: { recoveryAnchor: anchor } },
    ])
    await appendCanonicalEnvelopes("run-port", [
      envelope("run-port", 0, { kind: "text-delta", delta: "partial" }),
    ])
    const port = {
      findJobForRun: jest.fn(async () => ({ id: "job-1", status: "recovery_required" })),
      continueJob: jest.fn(async () => true),
      seedRunningJob: jest.fn(),
    }
    mockLoadPort.mockResolvedValue(port)

    await expect(
      resumeCrashedAgentRun("run-port", { readSdkSessionId: async () => "sdk-1" })
    ).resolves.toEqual({ resumed: true, inboundJobId: "job-1" })
    expect(mockLoadPort).toHaveBeenCalledWith("inbound-jobs")
    expect(port.findJobForRun).toHaveBeenCalledWith("run-port")
    expect(port.continueJob).toHaveBeenCalledWith("job-1", {
      recoveryAnchor: expect.objectContaining({ partialOutput: "partial" }),
    })
  })

  it("refuses when no module provides inbound jobs, and releases the lease", async () => {
    replayJournal.mockResolvedValueOnce([
      { type: "run.started", payload: { recoveryAnchor: anchor } },
    ])
    await appendCanonicalEnvelopes("run-no-port", [
      envelope("run-no-port", 0, { kind: "text-delta", delta: "partial" }),
    ])
    mockLoadPort.mockResolvedValue(null)
    releaseLease.mockClear()

    await expect(resumeCrashedAgentRun("run-no-port")).resolves.toEqual({
      resumed: false,
      reason: "inbound-jobs-unavailable",
    })
    expect(releaseLease).toHaveBeenCalledWith("run-no-port")
  })

  it("continues a text-interrupted run through the durable inbound job", async () => {
    replayJournal.mockResolvedValueOnce([
      { type: "run.started", payload: { recoveryAnchor: anchor } },
    ])
    await appendCanonicalEnvelopes("run-resume", [
      envelope("run-resume", 0, { kind: "text-delta", delta: "partial answer" }),
      envelope("run-resume", 1, {
        kind: "permission-request",
        requestId: "permission-1",
        toolName: "Bash",
      }),
      envelope("run-resume", 2, {
        kind: "permission-resolved",
        requestId: "permission-1",
        behavior: "allow",
      }),
    ])
    const continueInboundJob = jest.fn(async () => true)

    await expect(
      resumeCrashedAgentRun("run-resume", {
        findInboundJob: async () => ({ id: "job-1", status: "recovery_required" }) as never,
        readSdkSessionId: async () => "sdk-1",
        continueInboundJob,
      })
    ).resolves.toEqual({ resumed: true, inboundJobId: "job-1" })
    expect(continueInboundJob).toHaveBeenCalledWith("job-1", {
      recoveryAnchor: expect.objectContaining({ version: 1, sdkSessionId: "sdk-1" }),
    })
    expect(continueInboundJob).toHaveBeenCalledWith("job-1", {
      recoveryAnchor: expect.objectContaining({
        partialOutput: "partial answer",
        restoredPermissions: [
          expect.objectContaining({
            requestId: "permission-1",
            state: "pending",
            downgradedFromAllow: true,
          }),
        ],
      }),
    })
  })

  it("continues a room member's step on its own native session, not the conversation's", async () => {
    const memberAnchor = { ...anchor, sdkSessionId: "sdk-member", memberSessionId: "room::char::a" }
    replayJournal.mockResolvedValueOnce([
      { type: "run.started", payload: { recoveryAnchor: memberAnchor } },
    ])
    await appendCanonicalEnvelopes("run-member", [
      envelope("run-member", 0, { kind: "text-delta", delta: "member partial" }),
    ])
    const continueInboundJob = jest.fn(async () => true)
    // The conversation's own native session is another one entirely.
    const readSdkSessionId = jest.fn(async () => "sdk-conversation")

    await expect(
      resumeCrashedAgentRun("run-member", {
        findInboundJob: async () => ({ id: "job-1", status: "recovery_required" }) as never,
        readSdkSessionId,
        continueInboundJob,
      })
    ).resolves.toEqual({ resumed: true, inboundJobId: "job-1" })
    expect(readSdkSessionId).not.toHaveBeenCalled()
    expect(continueInboundJob).toHaveBeenCalledWith("job-1", {
      recoveryAnchor: expect.objectContaining({
        sdkSessionId: "sdk-member",
        memberSessionId: "room::char::a",
      }),
    })
  })

  it("keeps an earlier crash's partial reply and decisions when the continuation crashes too", async () => {
    const continued = {
      ...anchor,
      partialOutput: "first part, ",
      restoredPermissions: [
        { requestId: "permission-old", toolName: "Bash", state: "denied" as const },
      ],
    }
    replayJournal.mockResolvedValueOnce([
      { type: "run.started", payload: { recoveryAnchor: continued } },
    ])
    await appendCanonicalEnvelopes("run-second-crash", [
      envelope("run-second-crash", 0, { kind: "text-delta", delta: "second part" }),
      envelope("run-second-crash", 1, {
        kind: "permission-request",
        requestId: "permission-new",
        toolName: "Write",
      }),
    ])
    const continueInboundJob = jest.fn(async () => true)

    await expect(
      resumeCrashedAgentRun("run-second-crash", {
        findInboundJob: async () => ({ id: "job-1", status: "recovery_required" }) as never,
        readSdkSessionId: async () => "sdk-1",
        continueInboundJob,
      })
    ).resolves.toEqual({ resumed: true, inboundJobId: "job-1" })
    expect(continueInboundJob).toHaveBeenCalledWith("job-1", {
      recoveryAnchor: expect.objectContaining({
        partialOutput: "first part, second part",
        restoredPermissions: [
          expect.objectContaining({ requestId: "permission-old", state: "denied" }),
          expect.objectContaining({ requestId: "permission-new", state: "pending" }),
        ],
      }),
    })
  })

  it("uses the latest persisted SDK-session recovery checkpoint", async () => {
    replayJournal.mockResolvedValueOnce([
      {
        type: "run.started",
        payload: { recoveryAnchor: { ...anchor, sdkSessionId: undefined } },
      },
      {
        type: "resource.changed",
        payload: { recoveryAnchor: { ...anchor, sdkSessionId: "sdk-issued" } },
      },
    ])
    await appendCanonicalEnvelopes("run-sdk-checkpoint", [
      envelope("run-sdk-checkpoint", 0, { kind: "text-delta", delta: "partial" }),
    ])
    const continueInboundJob = jest.fn(async () => true)

    await expect(
      resumeCrashedAgentRun("run-sdk-checkpoint", {
        findInboundJob: async () => ({ id: "job-1", status: "recovery_required" }) as never,
        readSdkSessionId: async () => "sdk-issued",
        continueInboundJob,
      })
    ).resolves.toEqual({ resumed: true, inboundJobId: "job-1" })
    expect(continueInboundJob).toHaveBeenCalledWith("job-1", {
      recoveryAnchor: expect.objectContaining({ sdkSessionId: "sdk-issued" }),
    })
  })

  it("blocks unresolved tools and legacy runs without an anchor", async () => {
    replayJournal.mockResolvedValueOnce([
      { type: "run.started", payload: { recoveryAnchor: anchor } },
    ])
    await appendCanonicalEnvelopes("run-tool", [
      envelope("run-tool", 0, { kind: "tool-call", toolName: "Bash", toolCallId: "c1" }),
    ])
    await expect(
      resumeCrashedAgentRun("run-tool", {
        findInboundJob: async () => ({ id: "job-1", status: "recovery_required" }) as never,
        readSdkSessionId: async () => "sdk-1",
        continueInboundJob: jest.fn(),
      })
    ).resolves.toMatchObject({ resumed: false, reason: "ambiguous-side-effects" })

    replayJournal.mockResolvedValueOnce([])
    await expect(resumeCrashedAgentRun("run-legacy")).resolves.toEqual({
      resumed: false,
      reason: "missing-recovery-anchor",
    })

    const { routeKind: _routeKind, ...anchorWithoutRoute } = anchor
    replayJournal.mockResolvedValueOnce([
      { type: "run.started", payload: { recoveryAnchor: anchorWithoutRoute } },
    ])
    await expect(resumeCrashedAgentRun("run-anchor-without-route")).resolves.toEqual({
      resumed: false,
      reason: "missing-recovery-anchor",
    })
  })

  it("never resumes a run whose canonical persistence was marked corrupt", async () => {
    replayJournal.mockResolvedValueOnce([
      { type: "run.started", payload: { recoveryAnchor: anchor } },
      {
        type: "run.recovery_required",
        payload: { reason: "canonical-log-write-failed" },
      },
    ])
    await appendCanonicalEnvelopes("run-corrupt-marker", [
      envelope("run-corrupt-marker", 1, {
        kind: "tool-result",
        toolName: "Write",
        toolCallId: "call-1",
        result: "ok",
      }),
    ])

    await expect(resumeCrashedAgentRun("run-corrupt-marker")).resolves.toEqual({
      resumed: false,
      reason: "canonical-log-corrupt",
    })
  })

  it("blocks fingerprint, route, model, and SDK-session drift", () => {
    expect(
      validateRecoveryContinuation(anchor, {
        sdkSessionId: "sdk-other",
        executionFingerprint: "fp-other",
        candidateDeploymentIds: ["deployment-2"],
        modelBindings: { primary: "claude-opus-4-8" },
      })
    ).toEqual({
      action: "pause",
      mismatches: expect.arrayContaining([
        "sdkSessionId",
        "executionFingerprint",
        "candidateDeploymentIds",
        "modelBindings.primary",
      ]),
    })
  })

  it("rejects malformed optional model bindings in a recovery anchor", () => {
    expect(
      parseAgentRunRecoveryAnchor({
        ...anchor,
        modelBindings: { ...anchor.modelBindings, fast: 42 },
      })
    ).toBeUndefined()
  })

  it("builds and validates the execution journal run id", () => {
    const execution: AgentExecutionSendSpec = {
      specVersion: 1,
      executionFingerprint: "fp-1",
      runtimeAdapter: "claude-agent-sdk",
      executionKind: "agent",
      route: { kind: "direct" },
      modelBindings: { primary: "claude-sonnet-5" },
      capabilities: { effective: ["streaming"], disabledOptional: [] },
      identity: { runId: "identity-run-1", attemptId: "attempt-1" },
      hostRef: "desktop-sidecar",
    }

    expect(
      buildAgentRunRecoveryAnchor({
        inboundJobId: "job-1",
        sessionId: "session-1",
        execution,
        journalRunId: "journal-run-1",
        candidateDeploymentIds: ["deployment-1"],
      })
    ).toMatchObject({
      executionIdentityRunId: "identity-run-1",
      executionJournalRunId: "journal-run-1",
    })
    expect(parseAgentRunRecoveryAnchor({ ...anchor, executionJournalRunId: 42 })).toBeUndefined()
  })

  it("releases the recovery lease when durable continuation throws", async () => {
    await appendCanonicalEnvelopes("run-error", [
      envelope("run-error", 0, { kind: "text-delta", delta: "partial answer" }),
    ])

    await expect(
      resumeCrashedAgentRun("run-error", {
        findInboundJob: async () => ({ id: "job-1", status: "recovery_required" }) as never,
        readSdkSessionId: async () => "sdk-1",
        continueInboundJob: async () => {
          throw new Error("durable queue unavailable")
        },
      })
    ).rejects.toThrow("durable queue unavailable")
    expect(releaseLease).toHaveBeenCalledWith("run-error")
  })

  it("D12-05: supersedes a delegation-owned crashed child instead of flipping it back to running", async () => {
    const delegationId = "execution:delegation:d1205"
    await getDb().executionRuns.put({
      ...run(delegationId, "running"),
      kind: "delegation",
    })
    await getDb().executionRuns.put({
      ...run("run-delegated-child", "recovery_required"),
      parentRunId: delegationId,
    })
    await appendCanonicalEnvelopes("run-delegated-child", [
      envelope("run-delegated-child", 0, { kind: "text-delta", delta: "partial" }),
    ])

    const outcome = await resumeCrashedAgentRun("run-delegated-child", {
      findInboundJob: async () => ({ id: "job-1", status: "recovery_required" }) as never,
      readSdkSessionId: async () => "sdk-1",
      continueInboundJob: async () => true,
    })
    expect(outcome).toEqual({ resumed: true, inboundJobId: "job-1" })
    expect(appendJournal).toHaveBeenCalledWith(
      "run-delegated-child",
      expect.objectContaining({
        type: "run.cancelled",
        payload: expect.objectContaining({ reason: "superseded_by_recovery_attempt" }),
      })
    )
  })
})

describe("hasAgentRunRecoveryAnchor", () => {
  it("says whether an owner can resume the run through a recorded anchor", async () => {
    replayJournal.mockResolvedValueOnce([
      { payload: {} },
      { payload: { recoveryAnchor: anchor } },
      { payload: { reason: "renderer-restarted" } },
    ])
    await expect(hasAgentRunRecoveryAnchor("run-anchored")).resolves.toBe(true)

    // A direct chat run never records one; a malformed anchor is no anchor.
    replayJournal.mockResolvedValueOnce([
      { payload: { reason: "renderer-restarted" } },
      { payload: { recoveryAnchor: { ...anchor, version: 2 } } },
    ])
    await expect(hasAgentRunRecoveryAnchor("run-direct")).resolves.toBe(false)
    expect(replayJournal).toHaveBeenLastCalledWith("run-direct")
  })
})

describe("reconcileCrashedAgentRuns", () => {
  it("leaves a turn the child-run launcher drives to that launcher's reconciliation", async () => {
    await getDb().executionRuns.put(run("run-launched", "running"))
    await getDb().executionRunEvents.put({
      id: "execution-event:run-launched:tool-entry:run-launched",
      runId: "run-launched",
      revision: 1,
      ts: 1,
      type: "run.started",
      visibility: "summary",
      payload: { launchedBy: "child-run" },
    } as never)
    const outcomes = await reconcileCrashedAgentRuns(1_000)
    expect(outcomes.some((row) => row.runId === "run-launched")).toBe(false)
    expect((await getDb().executionRuns.get("run-launched"))?.status).toBe("running")
    await getDb().executionRuns.delete("run-launched")
  })

  it("parks a cleanly-recoverable crashed run as paused with the candidate recorded — no replay", async () => {
    await getDb().executionRuns.put(run("run-clean", "running"))
    await appendCanonicalEnvelopes("run-clean", [
      envelope("run-clean", 0, { kind: "text-delta", delta: "hello " }),
      envelope("run-clean", 1, { kind: "text-delta", delta: "world" }),
      envelope("run-clean", 2, { kind: "tool-call", toolName: "Read", toolCallId: "c1" }),
      envelope("run-clean", 3, {
        kind: "tool-result",
        toolName: "Read",
        toolCallId: "c1",
        result: "ok",
      }),
    ])

    const outcomes = await reconcileCrashedAgentRuns(1_000)
    expect(outcomes).toEqual([
      {
        runId: "run-clean",
        outcome: { status: "recovered", candidateId: "canonical-log:run-clean" },
      },
    ])
    expect(appendJournal).toHaveBeenCalledWith(
      "run-clean",
      expect.objectContaining({
        type: "run.paused",
        payload: { reason: "crash-reconciled", candidateId: "canonical-log:run-clean" },
      })
    )
    expect(releaseLease).toHaveBeenCalledWith("run-clean")
  })

  it("an unresolved tool call makes the run recovery_required (side-effect ambiguity)", async () => {
    await getDb().executionRuns.put(run("run-ambig", "running"))
    await appendCanonicalEnvelopes("run-ambig", [
      envelope("run-ambig", 0, { kind: "tool-call", toolName: "Bash", toolCallId: "c1" }),
    ])

    const outcomes = await reconcileCrashedAgentRuns(1_000)
    expect(outcomes[0].outcome).toMatchObject({
      status: "recovery_required",
      reason: "ambiguous-side-effects",
    })
    expect(appendJournal).toHaveBeenCalledWith(
      "run-ambig",
      expect.objectContaining({ type: "run.recovery_required" })
    )
    // Nothing was parked and no replay happened.
    expect(appendJournal).not.toHaveBeenCalledWith(
      "run-ambig",
      expect.objectContaining({ type: "run.paused" })
    )
  })

  it("a crashed run with NO canonical log pauses as recovery_required (no candidates)", async () => {
    await getDb().executionRuns.put(run("run-empty", "running"))
    const outcomes = await reconcileCrashedAgentRuns()
    // fake-indexeddb persists across tests in this file — assert on THIS run.
    expect(outcomes.find((o) => o.runId === "run-empty")?.outcome).toMatchObject({
      status: "recovery_required",
      reason: "no-candidates",
    })
  })

  it("marks legacy runs without a recovery anchor as recovery_required", async () => {
    replayJournal.mockImplementation(async (runId: string) =>
      runId === "run-legacy" ? [] : [{ type: "run.started", payload: { recoveryAnchor: anchor } }]
    )
    await getDb().executionRuns.put(run("run-legacy", "running"))

    const outcomes = await reconcileCrashedAgentRuns()
    expect(outcomes.find((item) => item.runId === "run-legacy")?.outcome).toMatchObject({
      status: "recovery_required",
      reason: "missing-recovery-anchor",
    })
  })

  it("reads the projected snapshot status when present, and one failing run never blocks the rest", async () => {
    await getDb().executionRuns.put({
      ...run("run-snap", "queued"),
      latestSnapshot: { status: "running" } as never,
    })
    await getDb().executionRuns.put(run("run-fail", "running"))
    // Deterministic per-run failure (table iteration order and leftover runs
    // from earlier tests in this shared fake-indexeddb must not matter).
    claimLease.mockImplementation(async (id: unknown) => {
      if (id === "run-fail") throw new Error("lease store down")
      return "claimed"
    })
    const outcomes = await reconcileCrashedAgentRuns()
    const ids = outcomes.map((o) => o.runId)
    // The snapshot-projected run WAS reconciled (latestSnapshot.status branch)…
    expect(ids).toContain("run-snap")
    // …while the lease-failing run was skipped best-effort, blocking nothing.
    expect(ids).not.toContain("run-fail")
  })

  it("ignores non-agent runs and runs that are not stale-running", async () => {
    await getDb().executionRuns.put(run("run-done", "completed"))
    await getDb().executionRuns.put(run("run-wf", "running", "workflow"))
    const outcomes = await reconcileCrashedAgentRuns()
    expect(outcomes.map((o) => o.runId)).not.toEqual(expect.arrayContaining(["run-done", "run-wf"]))
    expect(appendJournal).not.toHaveBeenCalledWith("run-done", expect.anything())
    expect(appendJournal).not.toHaveBeenCalledWith("run-wf", expect.anything())
  })
})
