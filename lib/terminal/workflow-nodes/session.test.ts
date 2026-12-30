/**
 * Tests for the `action.terminal.session.{open,run,close}` executors.
 *
 * The dock path, the headless policy layer, and the run-session registry
 * have their own suites — these tests verify the wiring: mode selection,
 * registry bookkeeping, decision routing, error surfaces.
 */

const mockDock = jest.fn()
jest.mock("@/lib/terminal/dock-tool-handler", () => ({
  runTerminalDockAction: (...args: unknown[]) => mockDock(...args),
}))

const mockHeadless = jest.fn()
jest.mock("@/lib/terminal/headless-exec", () => ({
  runHeadlessExec: (...args: unknown[]) => mockHeadless(...args),
}))

const mockInvoke = jest.fn()
jest.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) =>
    (args[1] as { observeOnly?: boolean } | undefined)?.observeOnly
      ? Promise.resolve({ status: "unknown" })
      : mockInvoke(...args),
}))

jest.mock("@/lib/tauri", () => ({ isTauri: jest.fn(() => true) }))

jest.mock("@/stores/settings", () => {
  const state = { allowUnattendedExecution: true }
  return {
    __mockUnattended: state,
    useSettingsStore: {
      getState: () => ({
        settings: { terminal: { allowUnattendedExecution: state.allowUnattendedExecution } },
      }),
    },
  }
})

const mockKillFromDock = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/terminal/spawn-orchestrator", () => ({
  killFromDock: (...args: unknown[]) => mockKillFromDock(...args),
}))
jest.mock("@/stores/terminal/terminal-store", () => ({
  useTerminalStore: { getState: () => ({}) },
}))

// Force the executors to register on import.
import "./session"

import { getExecutor } from "@/lib/workflow/nodes/registry"
import {
  __clearRunSessionsForTesting,
  closeRunSessions,
  listRunSessions,
  registerRunSession,
} from "@/lib/terminal/headless-session-registry"
import type { StepExecutionContext } from "@cognia/plugin-contract/types/workflow/visual"

const { __mockUnattended } = jest.requireMock("@/stores/settings") as {
  __mockUnattended: { allowUnattendedExecution: boolean }
}

function makeCtx(
  params: Record<string, unknown>,
  runId = "run-1",
  signal: AbortSignal = new AbortController().signal
): StepExecutionContext {
  return {
    runId,
    stepId: "step-1",
    workflowId: "wf-1",
    upstream: {},
    trigger: { workflowId: "wf-1", kind: "trigger.manual" as const, payload: null, originAt: 0 },
    params,
    signal,
    log: jest.fn(),
    resolveSecret: jest.fn(async () => ""),
  } as unknown as StepExecutionContext
}

beforeEach(() => {
  __clearRunSessionsForTesting()
  __mockUnattended.allowUnattendedExecution = true
  mockDock.mockReset()
  mockHeadless.mockReset()
  mockInvoke.mockReset()
  mockKillFromDock.mockReset().mockResolvedValue(undefined)
})

describe("action.terminal.session.open", () => {
  it("is registered", () => {
    expect(getExecutor("action.terminal.session.open", 1)).toBeDefined()
  })

  /**
   * Cancel while the native spawn is pending: the run's cleanup finishes
   * first, then the spawn succeeds. The late PTY used to be registered into a
   * run that had already released everything, and outlived it.
   */
  it("closes a headless session whose spawn returned after the run was cancelled", async () => {
    let resolveSpawn: (value: unknown) => void = () => undefined
    mockInvoke.mockImplementation((command: string) =>
      command === "terminal_headless_spawn"
        ? new Promise((resolve) => {
            resolveSpawn = resolve
          })
        : Promise.resolve({ status: "exited" })
    )
    const controller = new AbortController()
    const reg = getExecutor("action.terminal.session.open", 1)!
    const pending = reg.execute(makeCtx({ unattended: true }, "run-c", controller.signal))
    await new Promise((r) => setTimeout(r, 0))
    controller.abort()
    await closeRunSessions("run-c")
    resolveSpawn({ sessionId: "late-headless", shell: "bash" })
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    expect(mockInvoke).toHaveBeenCalledWith("terminal_headless_kill", {
      sessionId: "late-headless",
    })
    expect(listRunSessions("run-c")).toEqual([])
  })

  it("closes a late dock tab when the run released its resources mid-spawn", async () => {
    let resolveSpawn: (value: unknown) => void = () => undefined
    mockDock.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSpawn = resolve
        })
    )
    const reg = getExecutor("action.terminal.session.open", 1)!
    // Not aborted: a run that ended some other way still released first.
    const pending = reg.execute(makeCtx({}, "run-d"))
    await new Promise((r) => setTimeout(r, 0))
    await closeRunSessions("run-d")
    const { registerLiveSession, unregisterLiveSession } =
      await import("@/lib/terminal/session-registry")
    registerLiveSession({
      id: "late-tab",
      processExitConfirmed: true,
      info: { id: "late-tab", alive: false },
      onExit: () => () => undefined,
    } as unknown as import("@/lib/terminal/base-session").BaseTerminalSession)
    resolveSpawn({ ok: true, sessionId: "late-tab" })
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    expect(mockKillFromDock).toHaveBeenCalledWith("late-tab", {})
    expect(listRunSessions("run-d")).toEqual([])
    unregisterLiveSession("late-tab")
  })

  it("does not spawn at all for a run that is already cancelled", async () => {
    const controller = new AbortController()
    controller.abort()
    const reg = getExecutor("action.terminal.session.open", 1)!
    await expect(
      reg.execute(makeCtx({ unattended: true }, "run-e", controller.signal))
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(mockInvoke).not.toHaveBeenCalled()
  })

  it("dock mode spawns via the dock handler and registers the session", async () => {
    mockDock.mockResolvedValue({ ok: true, sessionId: "tab-1" })
    const reg = getExecutor("action.terminal.session.open", 1)!
    const ctx = makeCtx({ cwd: "/repo" })
    const result = await reg.execute(ctx)
    expect(mockDock.mock.calls[0][0].signal).toBe(ctx.signal)
    expect(mockDock).toHaveBeenCalledWith(
      expect.objectContaining({
        chatSessionId: "run-1",
        credentialContext: { executionRunId: `execution:workflow:${"run-1"}` },
        action: "spawn",
      })
    )
    expect(result.output).toMatchObject({ sessionId: "tab-1", mode: "dock" })
    expect(listRunSessions("run-1")).toEqual([{ sessionId: "tab-1", mode: "dock" }])
  })

  it("skips session spawn when cancelled during backend selection", async () => {
    const { isTauri } = await import("@/lib/tauri")
    const controller = new AbortController()
    mockInvoke.mockResolvedValueOnce({ sessionId: "unwanted", shell: "bash" })
    jest.mocked(isTauri).mockImplementationOnce(() => {
      controller.abort()
      return true
    })
    const reg = getExecutor("action.terminal.session.open", 1)!
    await expect(
      reg.execute(makeCtx({ unattended: true }, "run-select", controller.signal))
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(mockInvoke).not.toHaveBeenCalled()
    expect(listRunSessions("run-select")).toEqual([])
  })

  it("unattended mode spawns the headless backend and registers it", async () => {
    mockInvoke.mockResolvedValue({ sessionId: "hl-1", shell: "pwsh.exe" })
    const reg = getExecutor("action.terminal.session.open", 1)!
    const result = await reg.execute(makeCtx({ unattended: true, cwd: "/repo" }))
    expect(mockInvoke).toHaveBeenCalledWith(
      "terminal_headless_spawn",
      expect.objectContaining({ cwd: "/repo" })
    )
    expect(result.output).toMatchObject({ sessionId: "hl-1", mode: "headless" })
    expect(listRunSessions("run-1")).toEqual([{ sessionId: "hl-1", mode: "headless" }])
  })

  it("unattended mode fails closed when the master switch is off", async () => {
    __mockUnattended.allowUnattendedExecution = false
    const reg = getExecutor("action.terminal.session.open", 1)!
    await expect(reg.execute(makeCtx({ unattended: true }))).rejects.toThrow(/disabled/)
    expect(mockInvoke).not.toHaveBeenCalled()
  })

  it("surfaces dock failures", async () => {
    mockDock.mockResolvedValue({ ok: false, reason: "agent terminal access is disabled" })
    const reg = getExecutor("action.terminal.session.open", 1)!
    await expect(reg.execute(makeCtx({}))).rejects.toThrow(/disabled/)
  })
})

describe("action.terminal.session.run", () => {
  it("requires sessionId and command", async () => {
    const reg = getExecutor("action.terminal.session.run", 1)!
    await expect(reg.execute(makeCtx({ command: "ls" }))).rejects.toThrow(/sessionId/)
    await expect(reg.execute(makeCtx({ sessionId: "s" }))).rejects.toThrow(/command/)
  })

  it("rejects sessions not opened by this run", async () => {
    registerRunSession("other-run", "s-1", "headless")
    const reg = getExecutor("action.terminal.session.run", 1)!
    await expect(reg.execute(makeCtx({ sessionId: "s-1", command: "ls" }))).rejects.toThrow(
      /not opened by this run/
    )
  })

  it("headless sessions route through the policy layer with run context", async () => {
    registerRunSession("run-1", "hl-1", "headless")
    mockHeadless.mockResolvedValue({
      ok: true,
      exitCode: 0,
      output: "done",
      durationMs: 40,
      timedOut: false,
      verdict: "allow",
    })
    const reg = getExecutor("action.terminal.session.run", 1)!
    const ctx = makeCtx({ sessionId: "hl-1", command: "git", args: ["status"], timeoutSec: 30 })
    const result = await reg.execute(ctx)
    expect(mockHeadless.mock.calls[0][0].signal).toBe(ctx.signal)
    expect(mockHeadless).toHaveBeenCalledWith(
      expect.objectContaining({
        command: "git status",
        sessionId: "hl-1",
        timeoutMs: 30_000,
        runId: "run-1",
        source: "workflow",
      })
    )
    expect(result.decision).toBe("success")
    expect(result.output).toMatchObject({ exitCode: 0, output: "done" })
  })

  it("dock sessions route through the dock write action", async () => {
    registerRunSession("run-1", "tab-1", "dock")
    mockDock.mockResolvedValue({
      ok: true,
      sessionId: "tab-1",
      exitCode: 0,
      output: "ok",
      outputTruncated: true,
    })
    const reg = getExecutor("action.terminal.session.run", 1)!
    const ctx = makeCtx({ sessionId: "tab-1", command: "ls" })
    const result = await reg.execute(ctx)
    expect(mockDock.mock.calls[0][0].signal).toBe(ctx.signal)
    expect(mockDock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "write",
        args: expect.objectContaining({ tabId: "tab-1", command: "ls" }),
      })
    )
    expect(result.output).toMatchObject({ outputTruncated: true })
    expect(result.decision).toBe("success")
  })

  it("throws a non-retryable error for unobservable completion even with onFailure=branch", async () => {
    registerRunSession("run-1", "tab-1", "dock")
    const reason =
      "Command was sent and may still be running. Completion cannot be observed. Do not send it again."
    mockDock.mockResolvedValue({ ok: false, code: "command_sent_unobserved", reason })
    const reg = getExecutor("action.terminal.session.run", 1)!
    await expect(
      reg.execute(makeCtx({ sessionId: "tab-1", command: "deploy", onFailure: "branch" }))
    ).rejects.toMatchObject({ message: `action.terminal.session.run: ${reason}`, retryable: false })
    expect(mockDock).toHaveBeenCalledTimes(1)
    expect(mockHeadless).not.toHaveBeenCalled()
    expect(mockKillFromDock).not.toHaveBeenCalled()
  })

  it("throws on non-zero exit by default, branches with onFailure=branch", async () => {
    registerRunSession("run-1", "hl-1", "headless")
    mockHeadless.mockResolvedValue({
      ok: true,
      exitCode: 2,
      output: "",
      durationMs: 5,
      timedOut: false,
      verdict: "allow",
    })
    const reg = getExecutor("action.terminal.session.run", 1)!
    await expect(reg.execute(makeCtx({ sessionId: "hl-1", command: "false" }))).rejects.toThrow(
      /exited with code 2/
    )
    const result = await reg.execute(
      makeCtx({ sessionId: "hl-1", command: "false", onFailure: "branch" })
    )
    expect(result.decision).toBe("failure")
  })

  it("treats a timeout as failure", async () => {
    registerRunSession("run-1", "hl-1", "headless")
    mockHeadless.mockResolvedValue({
      ok: true,
      exitCode: null,
      output: "partial",
      durationMs: 1000,
      timedOut: true,
      verdict: "allow",
    })
    const reg = getExecutor("action.terminal.session.run", 1)!
    await expect(reg.execute(makeCtx({ sessionId: "hl-1", command: "sleep 99" }))).rejects.toThrow(
      /timed out/
    )
  })

  it("surfaces policy blocks as workflow failures", async () => {
    registerRunSession("run-1", "hl-1", "headless")
    mockHeadless.mockResolvedValue({ ok: false, reason: "blocked by the classifier" })
    const reg = getExecutor("action.terminal.session.run", 1)!
    await expect(reg.execute(makeCtx({ sessionId: "hl-1", command: "rm -rf /" }))).rejects.toThrow(
      /blocked by the classifier/
    )
  })
})

describe("action.terminal.session.close", () => {
  it("closes a headless session and deregisters it", async () => {
    registerRunSession("run-1", "hl-1", "headless")
    mockInvoke.mockResolvedValue({ status: "exited" })
    const reg = getExecutor("action.terminal.session.close", 1)!
    const result = await reg.execute(makeCtx({ sessionId: "hl-1" }))
    expect(mockInvoke).toHaveBeenCalledWith("terminal_headless_kill", { sessionId: "hl-1" })
    expect(result.output).toMatchObject({ closed: true })
    expect(listRunSessions("run-1")).toEqual([])
  })

  it("closes a dock session via killFromDock", async () => {
    registerRunSession("run-1", "tab-1", "dock")
    const reg = getExecutor("action.terminal.session.close", 1)!
    await reg.execute(makeCtx({ sessionId: "tab-1" }))
    expect(mockKillFromDock).toHaveBeenCalledWith("tab-1", expect.anything())
    expect(listRunSessions("run-1")).toEqual([])
  })

  it("treats an unknown session as a no-op", async () => {
    const reg = getExecutor("action.terminal.session.close", 1)!
    const result = await reg.execute(makeCtx({ sessionId: "ghost" }))
    expect(result.output).toMatchObject({ closed: false })
    expect(mockInvoke).not.toHaveBeenCalled()
  })

  it("requires sessionId", async () => {
    const reg = getExecutor("action.terminal.session.close", 1)!
    await expect(reg.execute(makeCtx({}))).rejects.toThrow(/sessionId/)
  })
})

it("F7 cancelled late spawn and explicit close retain the lease until child-wait proof", async () => {
  const fixture = (await import("@/lib/db/test-fixture")).createDbTestFixture()
  await fixture.initialize()
  const { startToolExecutionRun, LOCAL_PERSON_RUN } =
    await import("@/lib/execution/acting-authority")
  const { addPersonalMarksToRun } = await import("@/lib/execution/personal-marks")
  const { closeRunSession } = await import("@/lib/terminal/headless-session-registry")
  const owner = await startToolExecutionRun("f7-workflow", {
    runId: "execution:workflow:f7-workflow",
    localAuthorization:
      LOCAL_PERSON_RUN as import("@/lib/execution/acting-authority").LocalPersonRun,
  })
  const sibling = await startToolExecutionRun("f7-workflow-sibling", { parentRunId: owner.id })
  const mark = { person: { kind: "local-person" as const }, source: "F7", markedAt: 1 }
  let resolveSpawn!: (value: unknown) => void
  mockInvoke.mockImplementation((command: string) =>
    command === "terminal_headless_spawn"
      ? new Promise((resolve) => {
          resolveSpawn = resolve
        })
      : Promise.resolve({ status: "unknown" })
  )
  const controller = new AbortController()
  try {
    const pending = getExecutor("action.terminal.session.open", 1)!.execute(
      makeCtx({ unattended: true }, "f7-workflow", controller.signal)
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    controller.abort()
    await closeRunSessions("f7-workflow")
    resolveSpawn({ sessionId: "f7-late-pty", shell: "bash" })
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    await expect(
      addPersonalMarksToRun({ executionRunId: sibling.id }, [mark])
    ).rejects.toMatchObject({ code: "personal-egress-denied" })
    registerRunSession("f7-workflow", "f7-late-pty", "headless")
    await expect(
      getExecutor("action.terminal.session.close", 1)!.execute(
        makeCtx({ sessionId: "f7-late-pty" }, "f7-workflow")
      )
    ).resolves.toMatchObject({ decision: "success" })
    expect(listRunSessions("f7-workflow")).toEqual([])
    mockInvoke.mockResolvedValue({ status: "exited" })
    await getExecutor("action.terminal.session.close", 1)!.execute(
      makeCtx({ sessionId: "f7-late-pty" }, "f7-workflow")
    )
    expect(listRunSessions("f7-workflow")).toEqual([])
    await expect(
      addPersonalMarksToRun({ executionRunId: sibling.id }, [mark])
    ).resolves.toBeUndefined()
  } finally {
    mockInvoke.mockResolvedValue({ status: "exited" })
    await closeRunSession("f7-late-pty", "headless")
    await fixture.dispose()
  }
})

it("R11 clean workflow close succeeds on StillRunning while its lease stays held", async () => {
  const fixture = (await import("@/lib/db/test-fixture")).createDbTestFixture()
  await fixture.initialize()
  const { startToolExecutionRun } = await import("@/lib/execution/acting-authority")
  const { retainHeadlessPersonalEgress } = await import("@/lib/terminal/personal-egress")
  const { addPersonalMarksToRun } = await import("@/lib/execution/personal-marks")
  const { closeRunSession } = await import("@/lib/terminal/headless-session-registry")
  const owner = await startToolExecutionRun("r11-close", { runId: "execution:workflow:r11-close" })
  const sibling = await startToolExecutionRun("r11-close-child", { parentRunId: owner.id })
  const mark = { person: { kind: "local-person" as const }, source: "R11", markedAt: 1 }
  mockInvoke.mockResolvedValue({ status: "stillRunning" })
  retainHeadlessPersonalEgress({ executionRunId: owner.id }, "r11-live")
  registerRunSession("r11-close", "r11-live", "headless")
  try {
    await expect(
      getExecutor("action.terminal.session.close", 1)!.execute(
        makeCtx({ sessionId: "r11-live" }, "r11-close")
      )
    ).resolves.toMatchObject({ decision: "success" })
    expect(listRunSessions("r11-close")).toEqual([])
    await expect(
      addPersonalMarksToRun({ executionRunId: sibling.id }, [mark])
    ).rejects.toMatchObject({ code: "personal-egress-denied" })
    mockInvoke.mockResolvedValue({ status: "exited" })
    await closeRunSession("r11-live", "headless")
    await expect(
      addPersonalMarksToRun({ executionRunId: sibling.id }, [mark])
    ).resolves.toBeUndefined()
  } finally {
    mockInvoke.mockResolvedValue({ status: "exited" })
    await closeRunSession("r11-live", "headless")
    await fixture.dispose()
  }
})
