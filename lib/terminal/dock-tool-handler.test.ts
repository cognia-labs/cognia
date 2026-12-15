/**
 * Tests for the renderer-side terminal-dock-tool dispatcher.
 *
 * The handler stitches together five collaborators — settings store,
 * terminal store, session registry, agent-trust gate, and the
 * runInDockTab helper. We mock all of them so each test asserts the
 * wiring without standing up the real PTY pipeline.
 */

jest.mock("@/stores/settings", () => ({
  useSettingsStore: { getState: jest.fn() },
}))

jest.mock("@/stores/terminal/terminal-store", () => ({
  useTerminalStore: { getState: jest.fn() },
}))

jest.mock("./agent-trust", () => ({ requestAgentTrust: jest.fn() }))
jest.mock("./run-in-dock", () => ({ runInDockTab: jest.fn() }))
jest.mock("./spawn-orchestrator", () => ({ spawnFromDock: jest.fn() }))
jest.mock("./session-registry", () => ({ getLiveSession: jest.fn() }))

import { useSettingsStore } from "@/stores/settings"
import { useTerminalStore } from "@/stores/terminal/terminal-store"

import { requestAgentTrust } from "./agent-trust"
import { runTerminalDockAction } from "./dock-tool-handler"
import { runInDockTab } from "./run-in-dock"
import { getLiveSession } from "./session-registry"
import { spawnFromDock } from "./spawn-orchestrator"

const mockedSettings = useSettingsStore as jest.Mocked<typeof useSettingsStore>
const mockedTerminalStore = useTerminalStore as jest.Mocked<typeof useTerminalStore>
const mockedTrust = requestAgentTrust as jest.MockedFunction<typeof requestAgentTrust>
const mockedRunInDock = runInDockTab as jest.MockedFunction<typeof runInDockTab>
const mockedSpawn = spawnFromDock as jest.MockedFunction<typeof spawnFromDock>
const mockedGetLive = getLiveSession as jest.MockedFunction<typeof getLiveSession>

function withGate(value: boolean): void {
  mockedSettings.getState.mockReturnValue({
    settings: { terminal: { exposeDockToAgents: value, runInDockTimeoutSec: 60 } },
  } as never)
}

function withSession(
  tabId: string,
  lastCommands: Array<{ cmd: string; exitCode: number | null; endedAt: number }> = [],
  /** Chat session that spawned the tab. `null` = user-owned. */
  agentSpawner: string | null = "c"
) {
  const row = {
    id: tabId,
    title: "tab title",
    customTitle: null,
    agentSpawner,
    lastCommands,
  }
  mockedTerminalStore.getState.mockReturnValue({
    sessions: { [tabId]: row },
    // `read_recent` scopes by spawner so an agent cannot read the user's tabs
    // (or another chat's) — it has no consent prompt of its own.
    sessionsForAgent: (agentId: string) => (row.agentSpawner === agentId ? [row] : []),
  } as never)
}

beforeEach(() => {
  jest.clearAllMocks()
})

describe("runTerminalDockAction — gate", () => {
  it("denies every action when exposeDockToAgents is off", async () => {
    withGate(false)
    const result = await runTerminalDockAction({ action: "spawn", args: {}, chatSessionId: "c1" })
    expect(result).toEqual({ ok: false, reason: "agent terminal access is disabled" })
    expect(mockedRunInDock).not.toHaveBeenCalled()
    expect(mockedSpawn).not.toHaveBeenCalled()
  })

  it("fails closed when the settings store throws", async () => {
    mockedSettings.getState.mockImplementation(() => {
      throw new Error("not initialised")
    })
    const result = await runTerminalDockAction({
      action: "write",
      args: { tabId: "t", command: "ls" },
      chatSessionId: "c1",
    })
    expect(result.ok).toBe(false)
  })
})

describe("runTerminalDockAction — spawn", () => {
  it("reports a sent command with unobservable completion as a failure", async () => {
    withGate(true)
    mockedRunInDock.mockResolvedValueOnce({
      kind: "sent",
      sessionId: "tab-new",
      reason: "shell_integration_ready_timeout",
    })
    await expect(
      runTerminalDockAction({
        action: "spawn",
        args: { command: "deploy" },
        chatSessionId: "c",
      })
    ).resolves.toEqual({
      ok: false,
      code: "command_sent_unobserved",
      reason:
        "Command was sent to session tab-new and may still be running. Completion, exit code, and output cannot be observed by this tool (shell_integration_ready_timeout). Do not send it again.",
      sessionId: "tab-new",
    })
    expect(mockedRunInDock).toHaveBeenCalledTimes(1)
  })

  it("uses runInDockTab when a command is provided (spawn + run + wait)", async () => {
    withGate(true)
    mockedRunInDock.mockResolvedValue({
      kind: "ok",
      sessionId: "sess-1",
      exitCode: 0,
      output: "Tests: 3 passed",
      outputTruncated: false,
    })

    const { signal } = new AbortController()
    const result = await runTerminalDockAction({
      action: "spawn",
      signal,
      args: { command: "pnpm test", cwd: "/repo", shell: "/bin/bash", timeoutSec: 120 },
      chatSessionId: "chat-99",
    })

    expect(mockedRunInDock).toHaveBeenCalledTimes(1)
    const call = mockedRunInDock.mock.calls[0][0]
    expect(call.chatSessionId).toBe("chat-99")
    expect(call.command).toBe("pnpm test")
    expect(call.signal).toBe(signal)
    expect(call.timeoutMs).toBe(120_000)
    expect(call.newTab?.req.shell).toBe("/bin/bash")
    expect(result).toEqual({
      ok: true,
      sessionId: "sess-1",
      exitCode: 0,
      output: "Tests: 3 passed",
      outputTruncated: false,
    })
  })

  it("uses spawnFromDock directly when no command is given (idle shell)", async () => {
    withGate(true)
    mockedTerminalStore.getState.mockReturnValue({} as never)
    mockedSpawn.mockResolvedValue({ kind: "spawned", sessionId: "sess-idle", shell: "/bin/bash" })

    const result = await runTerminalDockAction({
      action: "spawn",
      args: { projectId: "proj-A" },
      chatSessionId: "chat-1",
    })

    expect(mockedRunInDock).not.toHaveBeenCalled()
    expect(mockedSpawn).toHaveBeenCalledTimes(1)
    const arg = mockedSpawn.mock.calls[0][0]
    expect(arg.agentSpawner).toBe("chat-1")
    expect(arg.req.projectId).toBe("proj-A")
    expect(arg.req.enableShellIntegration).toBe(true)
    expect(result).toEqual({ ok: true, sessionId: "sess-idle" })
  })

  it("surfaces spawnFromDock 'denied' as a reason", async () => {
    withGate(true)
    mockedTerminalStore.getState.mockReturnValue({} as never)
    mockedSpawn.mockResolvedValue({ kind: "denied" })
    const result = await runTerminalDockAction({
      action: "spawn",
      args: {},
      chatSessionId: "c",
    })
    expect(result).toEqual({ ok: false, reason: "plugin policy denied terminal spawn" })
  })

  it("uses the user's runInDockTimeoutSec when no per-call timeout is given", async () => {
    mockedSettings.getState.mockReturnValue({
      settings: { terminal: { exposeDockToAgents: true, runInDockTimeoutSec: 30 } },
    } as never)
    mockedRunInDock.mockResolvedValue({
      kind: "ok",
      sessionId: "s",
      exitCode: 0,
      output: "",
      outputTruncated: false,
    })
    await runTerminalDockAction({
      action: "spawn",
      args: { command: "true" },
      chatSessionId: "c",
    })
    expect(mockedRunInDock.mock.calls[0][0].timeoutMs).toBe(30_000)
  })
})

describe("runTerminalDockAction — write", () => {
  it.each([null, "shell_integration_ready_timeout"])(
    "fails with a do-not-retry reason when a command was sent but completion is unobservable (%s)",
    async (reason) => {
      withGate(true)
      mockedRunInDock.mockResolvedValueOnce({ kind: "sent", sessionId: "tab", reason })
      await expect(
        runTerminalDockAction({
          action: "write",
          args: { tabId: "tab", command: "dir", requireCommandEnd: false },
          chatSessionId: "c",
        })
      ).resolves.toEqual({
        ok: false,
        code: "command_sent_unobserved",
        reason: `Command was sent to session tab and may still be running. Completion, exit code, and output cannot be observed by this tool (${reason ?? "shell_integration_disabled"}). Do not send it again.`,
        sessionId: "tab",
      })
      expect(mockedRunInDock).toHaveBeenCalledTimes(1)
      expect(mockedRunInDock.mock.calls[0][0].requireCommandEnd).toBeUndefined()
    }
  )

  it("preserves the typed unsupported outcome from runInDockTab", async () => {
    withGate(true)
    mockedRunInDock.mockResolvedValueOnce({
      kind: "unsupported",
      sessionId: "tab",
      reason: "shell_integration_unsupported:cmd",
    })
    await expect(
      runTerminalDockAction({
        action: "write",
        args: { tabId: "tab", command: "dir" },
        chatSessionId: "c",
      })
    ).resolves.toEqual({
      ok: false,
      code: "shell_integration_unsupported",
      reason: "command status unavailable (session tab): shell_integration_unsupported:cmd",
    })
  })

  it("requires tabId and command", async () => {
    withGate(true)
    expect(
      await runTerminalDockAction({ action: "write", args: { command: "ls" }, chatSessionId: "c" })
    ).toEqual({ ok: false, reason: "missing tabId" })
    expect(
      await runTerminalDockAction({ action: "write", args: { tabId: "t1" }, chatSessionId: "c" })
    ).toEqual({ ok: false, reason: "missing command" })
  })

  it("delegates to runInDockTab and maps the ok outcome", async () => {
    withGate(true)
    mockedRunInDock.mockResolvedValue({
      kind: "ok",
      sessionId: "t1",
      exitCode: 2,
      output: "x",
      outputTruncated: true,
    })
    const result = await runTerminalDockAction({
      action: "write",
      args: { tabId: "t1", command: "false" },
      chatSessionId: "c",
    })
    expect(result).toEqual({
      ok: true,
      sessionId: "t1",
      exitCode: 2,
      output: "x",
      outputTruncated: true,
    })
  })

  it("maps 'denied' / 'timeout' / 'error' outcomes to the discriminated reasons", async () => {
    withGate(true)
    mockedRunInDock.mockResolvedValueOnce({ kind: "denied" })
    const r1 = await runTerminalDockAction({
      action: "write",
      args: { tabId: "t1", command: "ls" },
      chatSessionId: "c",
    })
    expect(r1).toEqual({ ok: false, reason: "user denied terminal access" })

    mockedRunInDock.mockResolvedValueOnce({ kind: "timeout", sessionId: "t1" })
    const r2 = await runTerminalDockAction({
      action: "write",
      args: { tabId: "t1", command: "sleep 999" },
      chatSessionId: "c",
    })
    expect(r2).toEqual({ ok: false, reason: "timeout (session t1)", sessionId: "t1" })

    mockedRunInDock.mockResolvedValueOnce({ kind: "error", message: "broke" })
    const r3 = await runTerminalDockAction({
      action: "write",
      args: { tabId: "t1", command: "ls" },
      chatSessionId: "c",
    })
    expect(r3).toEqual({ ok: false, reason: "broke" })
  })
})

describe("runTerminalDockAction — read_recent", () => {
  it("returns the last N records from the store", async () => {
    withGate(true)
    withSession("tab-A", [
      { cmd: "ls", exitCode: 0, endedAt: 1 },
      { cmd: "echo hi", exitCode: 0, endedAt: 2 },
      { cmd: "false", exitCode: 1, endedAt: 3 },
    ])
    const result = await runTerminalDockAction({
      action: "read_recent",
      args: { tabId: "tab-A", lineLimit: 2 },
      chatSessionId: "c",
    })
    expect(result).toEqual({
      ok: true,
      records: [
        { cmd: "echo hi", exitCode: 0, endedAt: 2 },
        { cmd: "false", exitCode: 1, endedAt: 3 },
      ],
    })
  })

  it("requires a tabId and reports unknown sessions", async () => {
    withGate(true)
    withSession("known")
    const noTab = await runTerminalDockAction({
      action: "read_recent",
      args: {},
      chatSessionId: "c",
    })
    expect(noTab).toEqual({ ok: false, reason: "missing tabId" })
    const unknown = await runTerminalDockAction({
      action: "read_recent",
      args: { tabId: "missing" },
      chatSessionId: "c",
    })
    expect(unknown).toEqual({ ok: false, reason: "unknown session: missing" })
  })

  it("refuses to read a tab this chat session did not spawn", async () => {
    // Regression: this path used to look the row up by raw id, so an agent
    // could read the command ring of a user-owned tab, or of another chat's.
    withGate(true)
    withSession("tab-A", [{ cmd: "ls", exitCode: 0, endedAt: 1 }], null)
    const result = await runTerminalDockAction({
      action: "read_recent",
      args: { tabId: "tab-A" },
      chatSessionId: "c",
    })
    expect(result).toEqual({ ok: false, reason: "unknown session: tab-A" })

    withSession("tab-A", [{ cmd: "ls", exitCode: 0, endedAt: 1 }], "other-chat")
    const foreign = await runTerminalDockAction({
      action: "read_recent",
      args: { tabId: "tab-A" },
      chatSessionId: "c",
    })
    expect(foreign).toEqual({ ok: false, reason: "unknown session: tab-A" })
  })

  it("clamps lineLimit to the 1..50 range with default 10", async () => {
    withGate(true)
    const lots = Array.from({ length: 30 }, (_, i) => ({
      cmd: `c${i}`,
      exitCode: 0,
      endedAt: i,
    }))
    withSession("tab-A", lots)
    const result = await runTerminalDockAction({
      action: "read_recent",
      args: { tabId: "tab-A" },
      chatSessionId: "c",
    })
    if (!("records" in result)) throw new Error("expected records branch")
    expect(result.records).toHaveLength(10)
  })
})

describe("runTerminalDockAction — wait_for_exit", () => {
  it("keeps an already-running command wait unsupported when no command was sent by this call", async () => {
    withGate(true)
    withSession("tab")
    mockedTrust.mockResolvedValue(true)
    let onInfo: ((info: import("./types").SessionInfo) => void) | undefined
    mockedGetLive.mockReturnValue({
      info: {
        integrationCapabilities: {
          osc633: true,
          commandStatus: true,
          cwdTracking: true,
          degradedReason: null,
        },
      },
      tapData: () => () => undefined,
      onIntegration: () => () => undefined,
      onExit: () => () => undefined,
      onInfo: (listener: typeof onInfo) => {
        onInfo = listener
        return () => undefined
      },
    } as never)
    const pending = runTerminalDockAction({
      action: "wait_for_exit",
      args: { tabId: "tab" },
      chatSessionId: "c",
    })
    await Promise.resolve()
    expect(onInfo).toBeDefined()
    onInfo?.({
      integrationCapabilities: {
        osc633: false,
        commandStatus: false,
        cwdTracking: false,
        degradedReason: "shell_integration_ready_timeout",
      },
    } as import("./types").SessionInfo)
    await expect(pending).resolves.toEqual({
      ok: false,
      code: "shell_integration_unsupported",
      reason: "command status unavailable (session tab): shell_integration_ready_timeout",
    })
  })

  it.each([null, "shell_integration_ready_timeout"])(
    "reports unavailable command status immediately (%s)",
    async (reason) => {
      withGate(true)
      withSession("tab")
      mockedTrust.mockResolvedValue(true)
      const onIntegration = jest.fn(() => () => undefined)
      mockedGetLive.mockReturnValue({
        info: {
          integrationCapabilities: {
            osc633: false,
            commandStatus: reason !== null,
            cwdTracking: false,
            degradedReason: reason,
          },
        },
        onIntegration,
        tapData: () => () => undefined,
        onExit: () => () => undefined,
        onInfo: () => () => undefined,
      } as never)
      jest.useFakeTimers()
      try {
        const pending = runTerminalDockAction({
          action: "wait_for_exit",
          args: { tabId: "tab" },
          chatSessionId: "c",
        })
        await Promise.resolve()
        jest.runAllTimers()
        await expect(pending).resolves.toEqual({
          ok: false,
          code: "shell_integration_unsupported",
          reason: `command status unavailable (session tab): ${reason ?? "shell_integration_disabled"}`,
        })
        expect(onIntegration).not.toHaveBeenCalled()
      } finally {
        jest.useRealTimers()
      }
    }
  )

  it("requires a tabId", async () => {
    withGate(true)
    const noTab = await runTerminalDockAction({
      action: "wait_for_exit",
      args: {},
      chatSessionId: "c",
    })
    expect(noTab).toEqual({ ok: false, reason: "missing tabId" })
  })

  it("fails when the live session is missing", async () => {
    withGate(true)
    withSession("tab")
    mockedGetLive.mockReturnValue(undefined)
    const result = await runTerminalDockAction({
      action: "wait_for_exit",
      args: { tabId: "tab" },
      chatSessionId: "c",
    })
    expect(result).toEqual({ ok: false, reason: "session tab is not live" })
  })

  it("denies when the user refuses consent", async () => {
    withGate(true)
    withSession("tab")
    mockedGetLive.mockReturnValue({ info: {}, onIntegration: jest.fn() } as never)
    mockedTrust.mockResolvedValue(false)
    const result = await runTerminalDockAction({
      action: "wait_for_exit",
      args: { tabId: "tab" },
      chatSessionId: "c",
    })
    expect(result).toEqual({ ok: false, reason: "user denied terminal access" })
  })

  it("resolves on command_end with the printed output, not the command line", async () => {
    withGate(true)
    withSession("tab", [{ cmd: "ls", exitCode: 0, endedAt: 7 }])
    mockedTrust.mockResolvedValue(true)
    let listener: ((ev: { kind: string; exit_code?: number | null }) => void) | null = null
    let tap: ((bytes: Uint8Array) => void) | null = null
    const off = jest.fn()
    const offTap = jest.fn()
    mockedGetLive.mockReturnValue({
      info: {},
      onInfo: () => () => undefined,
      onIntegration: (l: (ev: { kind: string; exit_code?: number | null }) => void) => {
        listener = l
        return off
      },
      tapData: (l: (bytes: Uint8Array) => void) => {
        tap = l
        return offTap
      },
      onExit: () => () => undefined,
    } as never)

    const promise = runTerminalDockAction({
      action: "wait_for_exit",
      args: { tabId: "tab", timeoutSec: 5 },
      chatSessionId: "c",
    })
    // The handler awaits requestAgentTrust before attaching its
    // integration listener — yield enough microtasks for that to settle.
    for (let i = 0; i < 4; i++) await Promise.resolve()
    if (!listener || !tap) throw new Error("listeners not attached")
    const emit = (text: string) =>
      (tap as (bytes: Uint8Array) => void)(new TextEncoder().encode(text))
    emit("\u001b]633;C;n\u0007a.txt\r\nb.txt\r\n")
    // The PTY reader reports a chunk's integration events before the chunk.
    ;(listener as (ev: { kind: string; exit_code?: number | null }) => void)({
      kind: "command_end",
      exit_code: 0,
    })
    emit("\u001b]633;D;n;0\u0007$ ")

    const result = await promise
    expect(result).toEqual({
      ok: true,
      sessionId: "tab",
      exitCode: 0,
      output: "a.txt\nb.txt",
      outputTruncated: false,
      command: "ls",
    })
    expect(off).toHaveBeenCalled()
    expect(offTap).toHaveBeenCalled()
  })

  it("times out when no command_end arrives in window", async () => {
    jest.useFakeTimers()
    try {
      withGate(true)
      withSession("tab")
      mockedTrust.mockResolvedValue(true)
      const off = jest.fn()
      mockedGetLive.mockReturnValue({
        info: {},
        onInfo: () => () => undefined,
        onIntegration: () => off,
        tapData: () => () => undefined,
        onExit: () => () => undefined,
      } as never)

      const promise = runTerminalDockAction({
        action: "wait_for_exit",
        args: { tabId: "tab", timeoutSec: 5 },
        chatSessionId: "c",
      })
      await Promise.resolve()
      jest.advanceTimersByTime(5_000)
      const result = await promise
      expect(result).toEqual({ ok: false, reason: "timeout", sessionId: "tab" })
      expect(off).toHaveBeenCalled()
    } finally {
      jest.useRealTimers()
    }
  })
})

describe("runTerminalDockAction — unknown action", () => {
  it("returns a structured reason", async () => {
    withGate(true)
    const result = await runTerminalDockAction({
      action: "nope" as never,
      args: {},
      chatSessionId: "c",
    })
    expect(result).toEqual({ ok: false, reason: "unknown action: nope" })
  })
})

describe("C02 / C13 regressions", () => {
  it("C13 + C02: bare spawn resolves default shell (never empty string) and forwards global sandboxed", async () => {
    mockedSettings.getState.mockReturnValue({
      settings: {
        terminal: {
          exposeDockToAgents: true,
          runInDockTimeoutSec: 60,
          defaultShell: "/bin/zsh",
          sandboxed: true,
        },
      },
    } as never)
    mockedSpawn.mockResolvedValueOnce({ kind: "spawned", sessionId: "s-c13", shell: "/bin/zsh" })
    const res = await runTerminalDockAction({
      chatSessionId: "chat-c13",
      action: "spawn",
      args: {},
    })
    expect(res).toEqual({ ok: true, sessionId: "s-c13" })
    expect(mockedSpawn).toHaveBeenCalledWith(
      expect.objectContaining({
        req: expect.objectContaining({
          shell: "/bin/zsh",
          sandboxed: true,
        }),
      })
    )
  })
})
