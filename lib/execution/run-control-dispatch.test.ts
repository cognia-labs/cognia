/** @jest-environment jsdom */

import {
  dispatchInterruptApproval,
  dispatchRunControl,
  dispatchTaskHandover,
  type RunControlDispatch,
} from "./run-control-dispatch"
import { LOCAL_CONSOLE_ACTOR_ID } from "@/lib/execution/local-operator"
import {
  __resetExecutionControlPlaneForTesting,
  isExecutionControlPlaneInstalled,
} from "./install-execution-control"
import { HostConsentRequiredError, issueHostAdminLease } from "@/lib/tauri/admin-lease"
import type { ExecutionRun, RunControlAction } from "@cognia/plugin-contract/types/execution/run"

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
  executeRunControlCommand: (...args: unknown[]) => executeRunControlCommand(...args),
}))
const disposeHandlers = jest.fn()
const installHandlers = jest.fn(() => ({ dispose: disposeHandlers }))
jest.mock("./control-handlers", () => ({
  installExecutionRunControlHandlers: () => installHandlers(),
}))
const giveTeamTask = jest.fn()
jest.mock("@/lib/companion/agent-team-write-handlers", () => ({
  giveTeamTask: (...args: unknown[]) => giveTeamTask(...args),
}))
import {
  RoutingTransport,
  setActiveRemoteTransport,
  __resetRoutingForTests,
} from "@/lib/tauri/transport-routing"
import type { Transport } from "@/lib/tauri/transport-types"
jest.mock("@/lib/perf/operation-performance", () => ({
  measureOperation: (_name: string, callback: () => Promise<unknown>) => callback(),
}))
let configGeneration = 0
jest.mock("@/lib/tauri/transport-companion", () => ({
  getCompanionConfigGeneration: () => configGeneration,
}))
const localCall = jest.fn()
const remoteTransport = {
  call: (...args: unknown[]) => transportCall(...args),
  subscribe: () => () => {},
} as Transport
let routedTransport: RoutingTransport
const transportCall = jest.fn()
jest.mock("@/lib/tauri/transport-instance", () => ({
  transport: { call: (...args: Parameters<Transport["call"]>) => routedTransport.call(...args) },
}))

function storedRun(allowedActions: RunControlAction[], pendingInterruptId?: string): ExecutionRun {
  return {
    id: "run-1",
    kind: "delegation",
    sourceId: "d-1",
    title: "Delegation",
    status: "waiting",
    currentRevision: 4,
    startedAt: 1,
    updatedAt: 2,
    latestSnapshot: {
      runId: "run-1",
      kind: "delegation",
      title: "Delegation",
      status: "waiting",
      revision: 4,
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
      ...(pendingInterruptId ? { pendingInterrupt: { id: pendingInterruptId } as never } : {}),
    },
  } as ExecutionRun
}

const press = (over: Partial<RunControlDispatch> = {}): RunControlDispatch => ({
  runId: "run-1",
  action: "approve",
  surface: "island",
  hostProfile: "desktop",
  ...over,
})

beforeEach(() => {
  __resetRoutingForTests()
  __resetExecutionControlPlaneForTesting()
  installHandlers.mockClear()
  disposeHandlers.mockClear()
  configGeneration = 0
  localCall.mockReset()
  routedTransport = new RoutingTransport({ call: localCall, subscribe: () => () => {} })
  jest.mocked(issueHostAdminLease).mockReset()
  getExecutionRun.mockReset()
  executeRunControlCommand.mockReset().mockResolvedValue({ accepted: true })
  transportCall.mockReset()
})

afterEach(() => __resetRoutingForTests())

describe("dispatchRunControl", () => {
  it("holds local controls for a cold deep link until the command settles", async () => {
    getExecutionRun.mockResolvedValue(storedRun(["stop"]))
    executeRunControlCommand.mockImplementationOnce(async () => {
      await Promise.resolve()
      return { accepted: isExecutionControlPlaneInstalled() }
    })
    await expect(dispatchRunControl(press({ action: "stop" }))).resolves.toMatchObject({
      accepted: true,
    })
    expect(disposeHandlers).toHaveBeenCalledTimes(1)
    expect(isExecutionControlPlaneInstalled()).toBe(false)
  })

  it("releases the local control reference on failure and on a Host change during startup", async () => {
    getExecutionRun.mockResolvedValue(storedRun(["stop"]))
    executeRunControlCommand.mockRejectedValueOnce(new Error("local runtime unavailable"))
    const stop = () => dispatchRunControl(press({ action: "stop" }))
    await expect(stop()).resolves.toEqual({ accepted: false, reason: "control_failed" })
    expect(disposeHandlers).toHaveBeenCalledTimes(1)
    installHandlers.mockImplementationOnce(() => {
      setActiveRemoteTransport(remoteTransport)
      return { dispose: disposeHandlers }
    })
    await expect(stop()).resolves.toEqual({ accepted: false, reason: "control_failed" })
    expect(disposeHandlers).toHaveBeenCalledTimes(2)
    expect(executeRunControlCommand).toHaveBeenCalledTimes(1)
    expect(transportCall).not.toHaveBeenCalled()
  })

  it("decides the approval the surface named, keyed by surface and fresh revision", async () => {
    getExecutionRun.mockResolvedValue(storedRun(["approve", "deny", "stop"], "opaque-1a2b"))
    await expect(
      dispatchRunControl(press({ interruptId: "action-review:long-id" }))
    ).resolves.toEqual({ accepted: true })
    expect(executeRunControlCommand).toHaveBeenCalledWith(
      {
        runId: "run-1",
        action: "approve",
        idempotencyKey: "island:run-1:approve:4",
        expectedRevision: 4,
        actor: { platformIdentityId: LOCAL_CONSOLE_ACTOR_ID },
        // The real row id, not the hashed display id in the snapshot.
        interruptId: "action-review:long-id",
      },
      { operatorIds: [LOCAL_CONSOLE_ACTOR_ID] }
    )
  })

  it("falls back to the snapshot's pending approval when the surface has no id", async () => {
    getExecutionRun.mockResolvedValue(storedRun(["approve", "deny"], "i-1"))
    await dispatchRunControl(press({ action: "deny" }))
    expect(executeRunControlCommand.mock.calls[0][0]).toMatchObject({ interruptId: "i-1" })
  })

  it("never attaches an approval to a non-review action", async () => {
    getExecutionRun.mockResolvedValue(storedRun(["stop"], "i-1"))
    await dispatchRunControl(press({ action: "stop", interruptId: "i-1" }))
    expect(executeRunControlCommand.mock.calls[0][0]).not.toHaveProperty("interruptId")
  })

  it("refuses what the run no longer offers, and a run that is gone", async () => {
    getExecutionRun.mockResolvedValue(storedRun(["stop"]))
    await expect(dispatchRunControl(press())).resolves.toEqual({
      accepted: false,
      reason: "action_unavailable",
    })
    getExecutionRun.mockResolvedValue(undefined)
    await expect(dispatchRunControl(press())).resolves.toEqual({
      accepted: false,
      reason: "run_not_found",
    })
    expect(executeRunControlCommand).not.toHaveBeenCalled()
  })

  it("refuses a reviewed run that is not the one being decided", async () => {
    await expect(
      dispatchRunControl(press({ reviewedRun: { ...storedRun(["approve"]), id: "other" } }))
    ).resolves.toEqual({ accepted: false, reason: "invalid_command" })
  })

  describe("steer identity (O09)", () => {
    const steer = (steerMessage: string, over: Partial<RunControlDispatch> = {}) =>
      dispatchRunControl(press({ action: "steer", steerMessage, ...over }))
    const sentKeys = () =>
      executeRunControlCommand.mock.calls.map(
        ([command]) => (command as { idempotencyKey: string }).idempotencyKey
      )
    beforeEach(() => getExecutionRun.mockResolvedValue(storedRun(["steer"])))

    it("gives every message that was answered a command of its own, same words included", async () => {
      await steer("go")
      await steer("go")
      executeRunControlCommand.mockResolvedValueOnce({
        accepted: false,
        reason: "revision_conflict",
        currentRevision: 5,
      })
      await steer("stop at the tests")
      await steer("stop at the tests")
      const keys = sentKeys()
      expect(new Set(keys).size).toBe(4)
      for (const key of keys) expect(key).toMatch(/^island:run-1:steer:.+/)
      expect(executeRunControlCommand.mock.calls[0][0]).toMatchObject({ steerMessage: "go" })
    })

    it("sends a message again under its first command while nobody knows whether it arrived", async () => {
      executeRunControlCommand.mockRejectedValueOnce(new Error("connection lost"))
      await expect(steer("focus on tests")).resolves.toEqual({
        accepted: false,
        reason: "control_failed",
      })
      // Neither another message nor another surface shares or ends that identity.
      await steer("use pnpm")
      await steer("focus on tests", { surface: "cockpit" })
      await steer("focus on tests")
      await steer("focus on tests")
      const [lost, other, elsewhere, resent, next] = sentKeys()
      expect(resent).toBe(lost)
      expect(new Set([lost, other, elsewhere, next]).size).toBe(4)
    })

    it("treats a second press while the first is on its way as the same message", async () => {
      await Promise.all([steer("go"), steer("go")])
      const [first, second] = sentKeys()
      expect(second).toBe(first)
    })
  })

  it("sends the command to an active remote host with a fresh lease", async () => {
    setActiveRemoteTransport(remoteTransport)
    getExecutionRun.mockResolvedValue(storedRun(["stop"]))
    jest
      .mocked(issueHostAdminLease)
      .mockImplementation(jest.requireActual("@/lib/tauri/admin-lease").issueHostAdminLease)
    transportCall.mockImplementation(async (command) =>
      command === "host_admin_lease_issue"
        ? { token: "lease" }
        : { accepted: false, reason: "revision_conflict" }
    )
    await expect(dispatchRunControl(press({ action: "stop" }))).resolves.toEqual({
      accepted: false,
      reason: "revision_conflict",
    })
    expect(transportCall).toHaveBeenCalledWith("host_admin_lease_issue", {
      operations: ["execution_run_control"],
      ttlSeconds: 120,
    })
    expect(localCall).not.toHaveBeenCalled()
    expect(transportCall).toHaveBeenCalledWith(
      "execution_run_control",
      expect.objectContaining({ adminLease: "lease", action: "stop" })
    )
    expect(installHandlers).not.toHaveBeenCalled()
    expect(executeRunControlCommand).not.toHaveBeenCalled()
  })

  it("reports consent and transport failures as their own reasons", async () => {
    setActiveRemoteTransport(remoteTransport)
    getExecutionRun.mockResolvedValue(storedRun(["stop"]))
    ;(issueHostAdminLease as jest.Mock).mockRejectedValue(
      new HostConsentRequiredError("consent", "ABC")
    )
    await expect(dispatchRunControl(press({ action: "stop" }))).resolves.toEqual({
      accepted: false,
      reason: "host_consent_required",
      consentCode: "ABC",
    })
    setActiveRemoteTransport(null)
    getExecutionRun.mockRejectedValue(new Error("db closed"))
    await expect(dispatchRunControl(press())).resolves.toEqual({
      accepted: false,
      reason: "control_failed",
    })
  })
})

it.each(["selection", "pairing"])(
  "refuses a host %s change while awaiting consent",
  async (change) => {
    setActiveRemoteTransport(remoteTransport)
    getExecutionRun.mockResolvedValue(storedRun(["stop"]))
    jest.mocked(issueHostAdminLease).mockImplementation(async () => {
      if (change === "selection") setActiveRemoteTransport(null)
      else configGeneration += 1
      return { token: "stale", operations: ["execution_run_control"], expiresAt: 1 }
    })
    await expect(dispatchRunControl(press({ action: "stop" }))).resolves.toEqual({
      accepted: false,
      reason: "control_failed",
    })
    expect(transportCall).not.toHaveBeenCalled()
    expect(localCall).not.toHaveBeenCalled()
    expect(executeRunControlCommand).not.toHaveBeenCalled()
  }
)

describe("dispatchInterruptApproval", () => {
  it("routes local desktop child approvals directly to interrupt.runId through executeRunControlCommand", async () => {
    setActiveRemoteTransport(null)
    getExecutionRun.mockResolvedValue({
      ...storedRun(["approve", "deny"]),
      id: "execution:tool:child-1",
    })
    executeRunControlCommand.mockResolvedValue({ accepted: true, currentRevision: 2 })
    const outcome = await dispatchInterruptApproval({
      runId: "execution:tool:child-1",
      interruptId: "tool-interrupt:execution:tool:child-1:req-1",
      action: "approve",
      surface: "cockpit",
      hostProfile: "desktop",
    })
    expect(outcome).toEqual({ accepted: true })
    expect(executeRunControlCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "execution:tool:child-1",
        interruptId: "tool-interrupt:execution:tool:child-1:req-1",
        idempotencyKey:
          "cockpit:execution:tool:child-1:tool-interrupt:execution:tool:child-1:req-1:approve:4",
        action: "approve",
      }),
      expect.any(Object)
    )
    expect(issueHostAdminLease).not.toHaveBeenCalled()
  })

  it("routes remote/companion child approvals via execution_run_approval_respond without admin lease", async () => {
    setActiveRemoteTransport(remoteTransport)
    transportCall.mockResolvedValueOnce({ ok: true, status: "approved" })
    const outcome = await dispatchInterruptApproval({
      runId: "execution:tool:child-1",
      interruptId: "tool-interrupt:execution:tool:child-1:req-1",
      action: "approve",
      surface: "cockpit",
      hostProfile: "mobile-companion",
    })
    expect(outcome).toEqual({ accepted: true })
    expect(transportCall).toHaveBeenCalledWith("execution_run_approval_respond", {
      interruptId: "tool-interrupt:execution:tool:child-1:req-1",
      decision: "approve",
    })
    expect(issueHostAdminLease).not.toHaveBeenCalled()
    transportCall.mockResolvedValueOnce({ ok: false, reason: "unknown_remote_code" })
    await expect(
      dispatchInterruptApproval({
        runId: "execution:tool:child-1",
        interruptId: "tool-interrupt:execution:tool:child-1:req-1",
        action: "approve",
        surface: "cockpit",
        hostProfile: "mobile-companion",
      })
    ).resolves.toEqual({ accepted: false, reason: "source_rejected" })
    setActiveRemoteTransport(null)
  })
})

describe("dispatchTaskHandover", () => {
  const move = { teamId: "team", taskId: "t1", teammateId: "mate" }
  const give = (hostProfile: "desktop" | "mobile-companion" = "desktop") =>
    dispatchTaskHandover({ ...move, hostProfile })

  it("writes this Host's own board, without a lease", async () => {
    giveTeamTask.mockReturnValueOnce({ ok: true })
    await expect(give()).resolves.toEqual({ ok: true })
    expect(giveTeamTask).toHaveBeenCalledWith(move)
    expect(issueHostAdminLease).not.toHaveBeenCalled()
  })

  it("asks the Host that runs the Squad, under a lease for this one command", async () => {
    setActiveRemoteTransport(remoteTransport)
    jest.mocked(issueHostAdminLease).mockResolvedValue({ token: "lease" } as never)
    transportCall.mockResolvedValueOnce({ ok: true })
    await expect(give("mobile-companion")).resolves.toEqual({ ok: true })
    expect(issueHostAdminLease).toHaveBeenCalledWith(["team_task_move"], 120, remoteTransport)
    expect(transportCall).toHaveBeenCalledWith("team_task_move", {
      teamId: "team",
      taskId: "t1",
      assignedTo: "mate",
      adminLease: "lease",
    })
    expect(giveTeamTask).not.toHaveBeenCalled()
  })

  it("says why it did not happen", async () => {
    giveTeamTask.mockReturnValueOnce({ ok: false, reason: "already-started" })
    await expect(give()).resolves.toEqual({ ok: false, reason: "started" })
    giveTeamTask.mockReturnValueOnce({ ok: false, reason: "task-not-found" })
    await expect(give()).resolves.toEqual({ ok: false, reason: "failed" })

    setActiveRemoteTransport(remoteTransport)
    jest
      .mocked(issueHostAdminLease)
      .mockRejectedValueOnce(new HostConsentRequiredError("consent", "ABC"))
    await expect(give("mobile-companion")).resolves.toEqual({
      ok: false,
      reason: "consent",
      consentCode: "ABC",
    })
    jest.mocked(issueHostAdminLease).mockResolvedValue({ token: "lease" } as never)
    transportCall.mockRejectedValueOnce(new Error("offline"))
    await expect(give("mobile-companion")).resolves.toEqual({ ok: false, reason: "failed" })
  })
})
