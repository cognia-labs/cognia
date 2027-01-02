import { act, renderHook } from "@testing-library/react"

import { useRunControlActions } from "./use-agent-run-actions"
import { LOCAL_CONSOLE_ACTOR_ID } from "@/lib/execution/local-operator"
import type { UnifiedExecutionRow } from "@/lib/execution/monitor-model"
import type { ExecutionRun, RunControlAction } from "@cognia/plugin-contract/types/execution/run"
import { HostConsentRequiredError, issueHostAdminLease } from "@/lib/tauri/admin-lease"

jest.mock("@/lib/tauri/admin-lease", () => ({
  ...jest.requireActual("@/lib/tauri/admin-lease"),
  issueHostAdminLease: jest.fn(),
}))

const getExecutionRun = jest.fn()
jest.mock("@/lib/db/execution-runs", () => ({
  getExecutionRun: (...args: unknown[]) => getExecutionRun(...args),
}))

const executeRunControlCommand = jest.fn()
jest.mock("@/lib/execution/run-control", () => ({
  ...jest.requireActual("@/lib/execution/run-control"),
  executeRunControlCommand: (...args: unknown[]) => executeRunControlCommand(...args),
}))

let hostProfile = "desktop"
jest.mock("@/hooks/use-host-profile", () => ({
  useHostProfile: () => hostProfile,
}))
let remoteHostActive = false
const remoteTransportStub = { call: (...args: unknown[]) => transportCall(...args) }
jest.mock("@/lib/tauri/transport-routing", () => ({
  ...jest.requireActual("@/lib/tauri/transport-routing"),
  isRemoteHostActive: () => remoteHostActive,
  getActiveRemoteTransport: () => (remoteHostActive ? remoteTransportStub : null),
}))
const transportCall = jest.fn()
jest.mock("@/lib/tauri/transport-instance", () => ({
  transport: { call: (...args: unknown[]) => transportCall(...args) },
}))

function row(over: Partial<UnifiedExecutionRow> = {}): UnifiedExecutionRow {
  return {
    rowId: "journal:run-1",
    source: "journal",
    nativeId: "run-1",
    kind: "agent-turn",
    label: "Chat run",
    status: "running",
    startedAt: 1,
    runId: "run-1",
    cancellable: false,
    allowedActions: ["stop", "steer", "open_details"],
    ...over,
  }
}

function storedRun(
  over: Partial<ExecutionRun> = {},
  allowedActions: RunControlAction[] = ["stop", "steer", "open_details"]
): ExecutionRun {
  return {
    id: "run-1",
    kind: "agent-turn",
    sourceId: "turn-1",
    title: "Chat run",
    status: "running",
    currentRevision: 7,
    startedAt: 1,
    updatedAt: 2,
    latestSnapshot: {
      runId: "run-1",
      kind: "agent-turn",
      title: "Chat run",
      status: "running",
      revision: 7,
      startedAt: 1,
      updatedAt: 2,
      progress: { completed: 0, total: 0, trustworthy: false },
      activeSteps: [],
      recentSteps: [],
      pendingSteps: [],
      pendingStepCount: 0,
      elapsedMs: 1,
      artifacts: [],
      allowedActions,
    },
    ...over,
  }
}

describe("reviewed approval identity", () => {
  it("sends the remote revision and approval that was actually inspected", async () => {
    hostProfile = "mobile-companion"
    getExecutionRun.mockResolvedValue(storedRun())
    transportCall.mockResolvedValue({ accepted: true, currentRevision: 44 })
    const reviewed = storedRun({ currentRevision: 43 }, ["approve", "deny"])
    reviewed.latestSnapshot!.pendingInterrupt = { id: "reviewed-approval", title: "Exact patch" }
    const { result } = renderHook(() => useRunControlActions())
    await act(async () => {
      await result.current.dispatch(row(), "approve", { reviewedRun: reviewed })
    })
    expect(transportCall).toHaveBeenLastCalledWith(
      "execution_run_control",
      expect.objectContaining({ expectedRevision: 43, interruptId: "reviewed-approval" })
    )
    hostProfile = "desktop"
  })

  it("forwards an explicit raw interruptId instead of the hashed snapshot pendingInterrupt id", async () => {
    getExecutionRun.mockResolvedValue(storedRun({}, ["approve", "deny"]))
    executeRunControlCommand.mockResolvedValue({ accepted: true, currentRevision: 8 })
    const reviewed = storedRun({ currentRevision: 7 }, ["approve", "deny"])
    reviewed.latestSnapshot!.pendingInterrupt = {
      id: "opaque-deadbeef",
      title: "Approval required",
    }
    const { result } = renderHook(() => useRunControlActions())
    await act(async () => {
      await result.current.dispatch(row(), "approve", {
        reviewedRun: reviewed,
        interruptId: "tool-interrupt:execution:tool:full-raw-id:req-1",
      })
    })
    expect(executeRunControlCommand).toHaveBeenLastCalledWith(
      expect.objectContaining({
        runId: "run-1",
        action: "approve",
        interruptId: "tool-interrupt:execution:tool:full-raw-id:req-1",
      }),
      expect.any(Object)
    )
  })

  it("rejects another run's review snapshot", async () => {
    const { result } = renderHook(() => useRunControlActions())
    let outcome
    await act(async () => {
      outcome = await result.current.dispatch(row(), "approve", {
        reviewedRun: storedRun({ id: "other" }),
      })
    })
    expect(outcome).toMatchObject({ accepted: false, reason: "invalid_command" })
  })
})

beforeEach(() => {
  jest
    .mocked(issueHostAdminLease)
    .mockReset()
    .mockResolvedValue({
      token: "one-operation-lease",
      operations: ["execution_run_control"],
      expiresAt: 123,
    })
  getExecutionRun.mockReset()
  executeRunControlCommand.mockReset()
  executeRunControlCommand.mockResolvedValue({ accepted: true, currentRevision: 8 })
})

describe("useRunControlActions on a desktop driving a remote host", () => {
  beforeEach(() => {
    hostProfile = "desktop"
    remoteHostActive = true
    getExecutionRun.mockReset()
    executeRunControlCommand.mockReset()
    transportCall.mockReset()
  })
  afterEach(() => {
    remoteHostActive = false
  })

  it("sends the control to the host that is running the turn instead of the local journal", async () => {
    getExecutionRun.mockResolvedValue(storedRun({}, ["pause", "stop", "open_details"]))
    transportCall.mockResolvedValue({ accepted: true, currentRevision: 8 })
    const { result } = renderHook(() => useRunControlActions())
    let outcome: unknown
    await act(async () => {
      outcome = await result.current.dispatch(
        row({ allowedActions: ["pause", "stop", "open_details"] }),
        "pause"
      )
    })
    expect(outcome).toEqual({ accepted: true })
    expect(executeRunControlCommand).not.toHaveBeenCalled()
    expect(transportCall).toHaveBeenCalledWith(
      "execution_run_control",
      expect.objectContaining({ runId: "run-1", action: "pause" })
    )
  })
})

describe("useRunControlActions on a companion", () => {
  beforeEach(() => {
    hostProfile = "mobile-companion"
    getExecutionRun.mockReset()
    executeRunControlCommand.mockReset()
    transportCall.mockReset()
  })
  afterEach(() => {
    hostProfile = "desktop"
  })

  it("submits the same revision-checked command to the desktop host instead of acting locally", async () => {
    getExecutionRun.mockResolvedValue(storedRun({}, ["pause", "stop", "open_details"]))
    transportCall.mockResolvedValue({ accepted: true, currentRevision: 8 })
    const { result } = renderHook(() => useRunControlActions())
    let outcome: unknown
    await act(async () => {
      outcome = await result.current.dispatch(
        row({ allowedActions: ["pause", "stop", "open_details"] }),
        "pause"
      )
    })
    expect(outcome).toEqual({ accepted: true })
    expect(executeRunControlCommand).not.toHaveBeenCalled()
    expect(transportCall).toHaveBeenCalledWith(
      "execution_run_control",
      expect.objectContaining({
        runId: "run-1",
        action: "pause",
        expectedRevision: 7,
        idempotencyKey: "cockpit:run-1:pause:7",
      })
    )
    const payload = transportCall.mock.calls[0]?.[1] as Record<string, unknown>
    expect(payload.actor).toBeUndefined()
    expect(payload.adminLease).toBe("one-operation-lease")
    expect(issueHostAdminLease).toHaveBeenCalledWith(
      ["execution_run_control"],
      120,
      expect.objectContaining({ call: expect.any(Function) })
    )
  })

  it.each(["ABC123", null])(
    "surfaces host consent with code %s without sending the control",
    async (consentCode) => {
      getExecutionRun.mockResolvedValue(storedRun())
      jest
        .mocked(issueHostAdminLease)
        .mockRejectedValue(new HostConsentRequiredError("REMOTE_CONSENT_REQUIRED", consentCode))
      const { result } = renderHook(() => useRunControlActions())
      let outcome
      await act(async () => {
        outcome = await result.current.dispatch(row(), "stop")
      })
      expect(outcome).toEqual({
        accepted: false,
        reason: "host_consent_required",
        ...(consentCode ? { consentCode } : {}),
      })
      expect(transportCall).not.toHaveBeenCalled()
      expect(executeRunControlCommand).not.toHaveBeenCalled()
      expect(result.current.pendingRowId).toBeNull()
    }
  )

  it("returns an actionable failure and clears busy state on a transport rejection", async () => {
    getExecutionRun.mockResolvedValue(storedRun())
    transportCall.mockRejectedValue(
      new Error("HTTP 428: a current device-bound approval lease is required")
    )
    const { result } = renderHook(() => useRunControlActions())
    let outcome
    await act(async () => {
      outcome = await result.current.dispatch(row(), "stop")
    })
    expect(outcome).toEqual({ accepted: false, reason: "control_failed" })
    expect(result.current.pendingRowId).toBeNull()
  })

  it("mints no lease until a valid user action is dispatched", async () => {
    getExecutionRun.mockResolvedValue(storedRun({}, ["open_details"]))
    const { result } = renderHook(() => useRunControlActions())
    expect(issueHostAdminLease).not.toHaveBeenCalled()
    await act(async () => {
      await result.current.dispatch(row(), "stop")
    })
    expect(issueHostAdminLease).not.toHaveBeenCalled()
    expect(transportCall).not.toHaveBeenCalled()
  })

  it("reads a host refusal as the gate's own refusal", async () => {
    getExecutionRun.mockResolvedValue(storedRun({}, ["stop", "open_details"]))
    transportCall.mockResolvedValue({
      accepted: false,
      reason: "revision_conflict",
      currentRevision: 9,
    })
    const { result } = renderHook(() => useRunControlActions())
    let outcome: unknown
    await act(async () => {
      outcome = await result.current.dispatch(
        row({ allowedActions: ["stop", "open_details"] }),
        "stop"
      )
    })
    expect(outcome).toEqual({ accepted: false, reason: "revision_conflict" })
  })

  it.each([null, { ok: false, reason: "invalid-payload" }])(
    "does not report malformed host response %p as accepted",
    async (response) => {
      getExecutionRun.mockResolvedValue(storedRun())
      transportCall.mockResolvedValue(response)
      const { result } = renderHook(() => useRunControlActions())
      let outcome
      await act(async () => {
        outcome = await result.current.dispatch(row(), "stop")
      })
      expect(outcome).toEqual({ accepted: false, reason: "invalid_command" })
      expect(result.current.pendingRowId).toBeNull()
    }
  )
})

describe("useRunControlActions", () => {
  it("offers exactly the verbs the projection allows", () => {
    const { result } = renderHook(() => useRunControlActions())
    const r = row()
    expect(result.current.can(r, "stop")).toBe(true)
    expect(result.current.can(r, "steer")).toBe(true)
    // Not in `allowedActions` — the reducer refuses to pause an agent turn.
    expect(result.current.can(r, "pause")).toBe(false)
  })

  it("offers nothing on a row with no journal behind it", async () => {
    const { result } = renderHook(() => useRunControlActions())
    const legacy = row({ rowId: "legacy:goal:g1", source: "legacy", allowedActions: undefined })
    expect(result.current.can(legacy, "stop")).toBe(false)

    const outcome = await act(() => result.current.dispatch(legacy, "stop"))
    expect(outcome).toEqual({ accepted: false, reason: "not_controllable" })
    expect(executeRunControlCommand).not.toHaveBeenCalled()
  })

  it("controls the run behind a live turn's row, wherever the row came from (O10)", async () => {
    getExecutionRun.mockResolvedValue(storedRun())
    const { result } = renderHook(() => useRunControlActions())
    const live = row({ rowId: "broker:leg-1", source: "broker", nativeId: "leg-1" })
    expect(result.current.can(live, "stop")).toBe(true)
    expect(result.current.can(live, "steer")).toBe(true)
    expect(result.current.can(live, "pause")).toBe(false)

    await act(() => result.current.dispatch(live, "stop"))
    expect(executeRunControlCommand).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "run-1", action: "stop" }),
      expect.anything()
    )
  })

  it("offers nothing on a live row that stands for no run (O10)", async () => {
    const { result } = renderHook(() => useRunControlActions())
    const bare = row({
      rowId: "broker:leg-1",
      source: "broker",
      runId: undefined,
      allowedActions: undefined,
    })
    expect(result.current.can(bare, "stop")).toBe(false)
    expect(result.current.can({ ...bare, allowedActions: ["stop"] }, "stop")).toBe(false)
    const outcome = await act(() => result.current.dispatch(bare, "stop"))
    expect(outcome).toEqual({ accepted: false, reason: "not_controllable" })
    expect(getExecutionRun).not.toHaveBeenCalled()
  })

  it("dispatches with the FRESH revision, not the one rendered on the row", async () => {
    getExecutionRun.mockResolvedValue(storedRun({ currentRevision: 42 }))
    const { result } = renderHook(() => useRunControlActions())

    await act(() => result.current.dispatch(row(), "stop"))
    expect(issueHostAdminLease).not.toHaveBeenCalled()

    expect(executeRunControlCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "run-1",
        action: "stop",
        expectedRevision: 42,
        idempotencyKey: "cockpit:run-1:stop:42",
        actor: { platformIdentityId: LOCAL_CONSOLE_ACTOR_ID },
      }),
      { operatorIds: [LOCAL_CONSOLE_ACTOR_ID] }
    )
  })

  it("grants the local operator id so a run with no initiator is not forbidden", async () => {
    getExecutionRun.mockResolvedValue(storedRun())
    const { result } = renderHook(() => useRunControlActions())

    await act(() => result.current.dispatch(row(), "stop"))

    const [, options] = executeRunControlCommand.mock.calls[0]
    expect(options.operatorIds).toContain(LOCAL_CONSOLE_ACTOR_ID)
  })

  it("refuses an action the run stopped offering between paint and click", async () => {
    // Rendered while running; by the time the click lands the run has settled.
    getExecutionRun.mockResolvedValue(storedRun({ status: "completed" }, ["open_details"]))
    const { result } = renderHook(() => useRunControlActions())

    const outcome = await act(() => result.current.dispatch(row(), "stop"))

    expect(outcome).toEqual({ accepted: false, reason: "action_unavailable" })
    expect(executeRunControlCommand).not.toHaveBeenCalled()
  })

  it("reports a vanished run rather than dispatching into nothing", async () => {
    getExecutionRun.mockResolvedValue(undefined)
    const { result } = renderHook(() => useRunControlActions())

    const outcome = await act(() => result.current.dispatch(row(), "stop"))

    expect(outcome).toEqual({ accepted: false, reason: "run_not_found" })
    expect(executeRunControlCommand).not.toHaveBeenCalled()
  })

  it("surfaces revision_conflict instead of swallowing it", async () => {
    getExecutionRun.mockResolvedValue(storedRun())
    executeRunControlCommand.mockResolvedValue({
      accepted: false,
      reason: "revision_conflict",
      currentRevision: 9,
    })
    const { result } = renderHook(() => useRunControlActions())

    const outcome = await act(() => result.current.dispatch(row(), "stop"))

    expect(outcome).toEqual({ accepted: false, reason: "revision_conflict" })
  })

  it("surfaces steer_degraded WITH its reason — the message is still the caller's", async () => {
    getExecutionRun.mockResolvedValue(storedRun())
    executeRunControlCommand.mockResolvedValue({
      accepted: false,
      reason: "steer_degraded",
      degradedReason: "no_active_run",
    })
    const { result } = renderHook(() => useRunControlActions())

    const outcome = await act(() =>
      result.current.dispatch(row(), "steer", { steerMessage: "focus on the tests" })
    )

    expect(outcome).toEqual({
      accepted: false,
      reason: "steer_degraded",
      degradedReason: "no_active_run",
    })
  })

  it("passes the steer message on the command and never in a journalled field", async () => {
    getExecutionRun.mockResolvedValue(storedRun())
    const { result } = renderHook(() => useRunControlActions())

    await act(() => result.current.dispatch(row(), "steer", { steerMessage: "use pnpm" }))

    const [command] = executeRunControlCommand.mock.calls[0]
    expect(command.steerMessage).toBe("use pnpm")
    expect(JSON.stringify({ ...command, steerMessage: undefined })).not.toContain("use pnpm")
  })

  /**
   * Two corrections in a row are two instructions. Keying a steer on the
   * revision would collapse them into one and silently drop the second.
   */
  it("gives each steer its own idempotency key", async () => {
    getExecutionRun.mockResolvedValue(storedRun())
    const { result } = renderHook(() => useRunControlActions())

    await act(() => result.current.dispatch(row(), "steer", { steerMessage: "first" }))
    await act(() => result.current.dispatch(row(), "steer", { steerMessage: "second" }))

    const keys = executeRunControlCommand.mock.calls.map(([c]) => c.idempotencyKey)
    expect(new Set(keys).size).toBe(2)
  })

  /** A double-click on Stop IS one press, and must be answered as a duplicate. */
  it("keys a repeated non-steer press identically so the gate can dedupe it", async () => {
    getExecutionRun.mockResolvedValue(storedRun())
    const { result } = renderHook(() => useRunControlActions())

    await act(() => result.current.dispatch(row(), "stop"))
    await act(() => result.current.dispatch(row(), "stop"))

    const keys = executeRunControlCommand.mock.calls.map(([c]) => c.idempotencyKey)
    expect(keys[0]).toBe(keys[1])
  })

  it("carries the pending interrupt id on approve", async () => {
    getExecutionRun.mockResolvedValue(
      storedRun(
        {
          latestSnapshot: {
            ...storedRun().latestSnapshot!,
            allowedActions: ["approve", "deny", "open_details"],
            pendingInterrupt: { id: "interrupt-3", title: "Run tests?" },
          },
        },
        ["approve", "deny", "open_details"]
      )
    )
    const { result } = renderHook(() => useRunControlActions())

    await act(() =>
      result.current.dispatch(row({ allowedActions: ["approve", "deny"] }), "approve")
    )

    expect(executeRunControlCommand).toHaveBeenCalledWith(
      expect.objectContaining({ action: "approve", interruptId: "interrupt-3" }),
      expect.anything()
    )
  })

  it("returns the replacement run a retry minted", async () => {
    getExecutionRun.mockResolvedValue(storedRun({ status: "failed" }, ["retry", "open_details"]))
    executeRunControlCommand.mockResolvedValue({
      accepted: true,
      currentRevision: 7,
      retryRunId: "run-2",
    })
    const { result } = renderHook(() => useRunControlActions())

    const outcome = await act(() =>
      result.current.dispatch(row({ allowedActions: ["retry"] }), "retry")
    )

    expect(outcome).toEqual({ accepted: true, retryRunId: "run-2" })
  })

  it("clears the pending row once the command settles", async () => {
    getExecutionRun.mockResolvedValue(storedRun())
    const { result } = renderHook(() => useRunControlActions())

    expect(result.current.pendingRowId).toBeNull()
    await act(() => result.current.dispatch(row(), "stop"))
    expect(result.current.pendingRowId).toBeNull()
  })

  it("gives a second message its own command after the panel was closed and opened again (O09)", async () => {
    getExecutionRun.mockResolvedValue(storedRun())
    const first = renderHook(() => useRunControlActions())
    await act(() => first.result.current.dispatch(row(), "steer", { steerMessage: "use pnpm" }))
    first.unmount()

    const second = renderHook(() => useRunControlActions())
    await act(() => second.result.current.dispatch(row(), "steer", { steerMessage: "use pnpm" }))
    await act(() => second.result.current.dispatch(row(), "steer", { steerMessage: "skip lint" }))

    const keys = executeRunControlCommand.mock.calls.map(([command]) => command.idempotencyKey)
    expect(keys).toHaveLength(3)
    expect(new Set(keys).size).toBe(3)
  })

  it("resends a message that may have arrived as the same command, from a reopened panel too (O09)", async () => {
    hostProfile = "mobile-companion"
    getExecutionRun.mockResolvedValue(storedRun())
    transportCall.mockReset()
    transportCall
      .mockRejectedValueOnce(new Error("socket dropped"))
      .mockResolvedValue({ accepted: true, currentRevision: 8 })
    const first = renderHook(() => useRunControlActions())
    await act(() => first.result.current.dispatch(row(), "steer", { steerMessage: "add a test" }))
    first.unmount()

    const second = renderHook(() => useRunControlActions())
    // Another message in between does not cost the first one its identity.
    await act(() => second.result.current.dispatch(row(), "steer", { steerMessage: "use pnpm" }))
    await act(() => second.result.current.dispatch(row(), "steer", { steerMessage: "add a test" }))
    await act(() => second.result.current.dispatch(row(), "steer", { steerMessage: "add a test" }))

    const [lost, other, resent, repeated] = transportCall.mock.calls.map(
      ([, payload]) => (payload as { idempotencyKey: string }).idempotencyKey
    )
    expect(resent).toBe(lost)
    expect(other).not.toBe(lost)
    expect(repeated).not.toBe(lost)
    hostProfile = "desktop"
  })

  it("keeps the command of a steer that failed in transit and gives the next steer a new one (F06, T05)", async () => {
    hostProfile = "mobile-companion"
    getExecutionRun.mockResolvedValue(storedRun())
    transportCall
      .mockRejectedValueOnce(new Error("socket dropped"))
      .mockResolvedValueOnce({
        accepted: true,
        duplicate: true,
        steerReceiptIds: ["r-1"],
        steerDelivery: { status: "queued", deliveredCount: 0, queuedCount: 1, totalTargets: 1 },
      })
      .mockResolvedValueOnce({
        accepted: true,
        steerReceiptIds: ["r-2"],
        steerDelivery: { status: "delivered", deliveredCount: 1, queuedCount: 0, totalTargets: 1 },
      })
    const { result } = renderHook(() => useRunControlActions())

    const first = await act(() =>
      result.current.dispatch(row(), "steer", { steerMessage: "focus on tests" })
    )
    expect(first).toEqual({ accepted: false, reason: "control_failed" })

    const retry = await act(() =>
      result.current.dispatch(row(), "steer", { steerMessage: "focus on tests" })
    )
    expect(retry).toMatchObject({
      accepted: true,
      steerDelivery: { status: "queued", deliveredCount: 0, queuedCount: 1, totalTargets: 1 },
    })

    await act(() => result.current.dispatch(row(), "steer", { steerMessage: "focus on tests" }))

    const keys = transportCall.mock.calls.map(
      ([, payload]) => (payload as { idempotencyKey?: string }).idempotencyKey
    )
    expect(keys[1]).toBe(keys[0])
    expect(keys[2]).not.toBe(keys[0])
    hostProfile = "desktop"
  })
})
