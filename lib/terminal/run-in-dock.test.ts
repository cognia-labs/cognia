/**
 * @jest-environment jsdom
 */

// jest.mock factories are hoisted, so the broker singleton must be
// instantiated lazily inside the factory rather than captured from the
// outer scope (which would still be `undefined` at hoist time).
jest.mock("@/lib/plugin/security/consent-broker", () => {
  const actual = jest.requireActual("@/lib/plugin/security/consent-broker")
  let cached: import("@/lib/plugin/security/consent-broker").PluginConsentBroker | null = null
  return {
    ...actual,
    getPluginConsentBroker: () => {
      if (!cached) cached = new actual.PluginConsentBroker()
      return cached
    },
    __getTestBroker: () => cached,
    __setTestBroker: (b: unknown) => {
      cached = b as never
    },
  }
})

// Mock spawn-orchestrator so we can test newTab path without invoking
// Tauri spawn.
jest.mock("./spawn-orchestrator", () => ({
  spawnFromDock: jest.fn(async () => ({
    kind: "spawned" as const,
    sessionId: "spawned-1",
    shell: "/bin/bash",
  })),
}))

// What the Host reported about itself; `null` on the desktop's own PTY.
const mockEnsureHostCapabilities = jest.fn(async (): Promise<unknown> => null)
jest.mock("./host-capabilities", () => ({
  ...jest.requireActual("./host-capabilities"),
  ensureHostCapabilities: () => mockEnsureHostCapabilities(),
}))

import { createDbTestFixture } from "@/lib/db/test-fixture"
import {
  getPluginConsentBroker,
  PLUGIN_CONSENT_REQUEST_EVENT,
  resetPluginConsentBroker,
  type PluginConsentRequestEvent,
} from "@/lib/plugin/security/consent-broker"
import { ExecutionRouteChangedError } from "@/lib/ai/agent/execution/execution-route"
import { runInDockTab, runInTerminalDock } from "./run-in-dock"
import { spawnFromDock } from "./spawn-orchestrator"
import { useProjectStore } from "@/stores/project/project-store"
import { useTerminalStore } from "@/stores/terminal/terminal-store"
import { __clearLiveSessionsForTesting, registerLiveSession } from "./session-registry"
import { agentTrustPluginId } from "./agent-trust"
import type { SessionInfo } from "./types"

function broker() {
  return getPluginConsentBroker()
}
/**
 * Grant trust through the broker's public flow — a request answered with
 * "allow for this session" — rather than seeding its private grant set, whose
 * key format (now scope-qualified) is the broker's business.
 */
async function grantTrust(chatId: string, tabId: string) {
  const request = broker().request({
    pluginId: agentTrustPluginId(chatId, tabId),
    permission: "terminal:write",
  })
  const pending = (broker() as unknown as { pending: Map<string, unknown> }).pending
  for (const id of [...pending.keys()]) broker().respond(id, { allow: true, persist: true })
  await expect(request).resolves.toBe(true)
}

function makeFakeSession(sid: string) {
  const integrationListeners: Array<(event: unknown) => void> = []
  const exitListeners = new Set<() => void>()
  const taps: Array<(bytes: Uint8Array) => void> = []
  const infoListeners: Array<(info: SessionInfo) => void> = []
  return {
    id: sid,
    info: {
      id: sid,
      projectId: null,
      extensionId: null,
      origin: "local" as const,
      shell: "/bin/bash",
    } as SessionInfo,
    write: jest.fn(async () => undefined),
    resize: jest.fn(async () => undefined),
    kill: jest.fn(async () => undefined),
    onData: jest.fn(() => () => undefined),
    tapData: jest.fn((cb: (bytes: Uint8Array) => void) => {
      taps.push(cb)
      return () => {
        const idx = taps.indexOf(cb)
        if (idx >= 0) taps.splice(idx, 1)
      }
    }),
    onIntegration: jest.fn((cb: (event: unknown) => void) => {
      integrationListeners.push(cb)
      return () => {
        const idx = integrationListeners.indexOf(cb)
        if (idx >= 0) integrationListeners.splice(idx, 1)
      }
    }),
    onExit: jest.fn((cb: () => void) => {
      exitListeners.add(cb)
      return () => exitListeners.delete(cb)
    }),
    _exit() {
      this.isExited = true
      for (const cb of [...exitListeners]) cb()
    },
    _observers: () => ({
      taps: taps.length,
      integrations: integrationListeners.length,
      exits: exitListeners.size,
    }),
    onInfo: jest.fn((cb: (info: SessionInfo) => void) => {
      infoListeners.push(cb)
      return () => {
        const idx = infoListeners.indexOf(cb)
        if (idx >= 0) infoListeners.splice(idx, 1)
      }
    }),
    _fireInfo: (info: SessionInfo) => {
      for (const l of infoListeners.slice()) l(info)
    },
    _fireIntegration: (event: unknown) => {
      for (const l of integrationListeners.slice()) l(event)
    },
    _emit: (text: string) => {
      const bytes = new TextEncoder().encode(text)
      for (const l of taps.slice()) l(bytes)
    },
    isExited: false,
    lastExitCode: null,
  }
}

beforeEach(() => {
  resetPluginConsentBroker()
  broker().clearAllSessionGrants()
  broker().rejectAllPending()
  __clearLiveSessionsForTesting()
  useTerminalStore.getState().reset()
})

describe("runInDockTab", () => {
  it.each([null, "shell_integration_ready_timeout"])(
    "sends without waiting when command end is optional and integration is unsupported (%s)",
    async (reason) => {
      const fake = makeFakeSession("s-1")
      fake.info.integrationCapabilities = {
        osc633: false,
        commandStatus: reason !== null,
        cwdTracking: false,
        degradedReason: reason,
      }
      registerLiveSession(fake as unknown as Parameters<typeof registerLiveSession>[0])
      useTerminalStore.getState().registerSession(fake.info)
      await grantTrust("c", "s-1")
      await expect(
        runInDockTab({
          chatSessionId: "c",
          tabId: "s-1",
          command: "ls",
          requireCommandEnd: false,
          timeoutMs: 10,
        })
      ).resolves.toEqual({ kind: "sent", sessionId: "s-1", reason })
      expect(fake.write).toHaveBeenCalledTimes(1)
      expect(fake.write).toHaveBeenCalledWith("ls\r")
      expect(fake.onIntegration).not.toHaveBeenCalled()
      expect(fake.tapData).not.toHaveBeenCalled()
    }
  )

  it.each([undefined, true, false])(
    "reports an already-sent command when integration degrades (requireCommandEnd=%s)",
    async (requireCommandEnd) => {
      const fake = makeFakeSession("s-1")
      fake.info.integrationCapabilities = {
        osc633: true,
        commandStatus: true,
        cwdTracking: true,
        degradedReason: null,
      }
      registerLiveSession(fake as unknown as Parameters<typeof registerLiveSession>[0])
      useTerminalStore.getState().registerSession(fake.info)
      await grantTrust("c", "s-1")
      const pending = runInDockTab({
        chatSessionId: "c",
        tabId: "s-1",
        command: "ls",
        requireCommandEnd,
        timeoutMs: 1000,
      })
      await new Promise((resolve) => setTimeout(resolve, 0))
      fake.info.integrationCapabilities = {
        osc633: false,
        commandStatus: false,
        cwdTracking: false,
        degradedReason: "shell_integration_ready_timeout",
      }
      fake._fireInfo(fake.info)
      await expect(pending).resolves.toEqual({
        kind: "sent",
        sessionId: "s-1",
        reason: "shell_integration_ready_timeout",
      })
      expect(fake.write).toHaveBeenCalledTimes(1)
      expect(fake.write).toHaveBeenCalledWith("ls\r")
    }
  )

  it("reports sent when a freshly spawned tab degrades after the command was written", async () => {
    const fake = makeFakeSession("spawned-1")
    fake.info.integrationCapabilities = {
      osc633: true,
      commandStatus: true,
      cwdTracking: true,
      degradedReason: null,
    }
    ;(spawnFromDock as jest.Mock).mockImplementationOnce(async () => {
      registerLiveSession(fake as unknown as Parameters<typeof registerLiveSession>[0])
      useTerminalStore.getState().registerSession(fake.info)
      return { kind: "spawned", sessionId: "spawned-1", shell: "/bin/bash" }
    })
    await grantTrust("c", "spawned-1")
    const pending = runInDockTab({
      chatSessionId: "c",
      newTab: { req: { shell: "/bin/bash", rows: 24, cols: 80 } },
      command: "echo once",
      timeoutMs: 1000,
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    fake.info.integrationCapabilities = {
      osc633: false,
      commandStatus: false,
      cwdTracking: false,
      degradedReason: "shell_integration_ready_timeout",
    }
    fake._fireInfo(fake.info)
    await expect(pending).resolves.toEqual({
      kind: "sent",
      sessionId: "spawned-1",
      reason: "shell_integration_ready_timeout",
    })
    expect(fake.write).toHaveBeenCalledTimes(1)
    expect(fake.write).toHaveBeenCalledWith("echo once\r")
  })

  it("reports a failed optional write instead of claiming the command was sent", async () => {
    const fake = makeFakeSession("s-1")
    fake.info.integrationCapabilities = {
      osc633: false,
      commandStatus: false,
      cwdTracking: false,
      degradedReason: null,
    }
    fake.write.mockRejectedValueOnce(new Error("session no longer controlled"))
    registerLiveSession(fake as unknown as Parameters<typeof registerLiveSession>[0])
    useTerminalStore.getState().registerSession(fake.info)
    await grantTrust("c", "s-1")
    await expect(
      runInDockTab({ chatSessionId: "c", tabId: "s-1", command: "ls", requireCommandEnd: false })
    ).resolves.toEqual({ kind: "error", message: "session no longer controlled" })
  })

  it.each([null, "shell_integration_setup_failed:script_missing"])(
    "refuses without writing when integration is unavailable (%s)",
    async (reason) => {
      const fake = makeFakeSession("s-1")
      fake.info.integrationCapabilities = {
        osc633: false,
        commandStatus: false,
        cwdTracking: false,
        degradedReason: reason,
      }
      registerLiveSession(fake as unknown as Parameters<typeof registerLiveSession>[0])
      useTerminalStore.getState().registerSession(fake.info)
      await grantTrust("c", "s-1")
      await expect(
        runInDockTab({ chatSessionId: "c", tabId: "s-1", command: "ls", timeoutMs: 10 })
      ).resolves.toEqual({ kind: "unsupported", sessionId: "s-1", reason })
      expect(fake.write).not.toHaveBeenCalled()
    }
  )

  it("returns denied when the user rejects consent", async () => {
    const fake = makeFakeSession("s-1")
    registerLiveSession(fake as unknown as Parameters<typeof registerLiveSession>[0])
    useTerminalStore.getState().registerSession(fake.info)
    const pending = runInDockTab({ chatSessionId: "c", tabId: "s-1", command: "ls" })
    // The broker emits a request — find the latest by counting pending.
    // Drive a reject via the broker singleton's pending map.
    // Since we don't have a handle to the requestId, we use the broker's
    // emit override pattern by listening on window. Simpler: simulate
    // the auto-reject by overriding the broker's emit + capturing the
    // requestId. Cleanest path: respond with allow=false to all pending.
    await Promise.resolve()
    const internal = broker() as unknown as {
      pending: Map<string, { resolve: (v: boolean) => void }>
    }
    for (const [id] of internal.pending) broker().respond(id, { allow: false, persist: false })
    await expect(pending).resolves.toEqual({ kind: "denied" })
  })

  it.each([undefined, true, false])(
    "returns the exit code and output with supported integration (requireCommandEnd=%s)",
    async (requireCommandEnd) => {
      const fake = makeFakeSession("s-1")
      fake.info.integrationCapabilities = {
        osc633: true,
        commandStatus: true,
        cwdTracking: true,
        degradedReason: null,
      }
      registerLiveSession(fake as unknown as Parameters<typeof registerLiveSession>[0])
      useTerminalStore.getState().registerSession(fake.info)
      // Pre-grant trust so the consent emit short-circuits.
      await grantTrust("c", "s-1")
      const pending = runInDockTab({
        chatSessionId: "c",
        tabId: "s-1",
        command: "echo hello",
        timeoutMs: 1000,
        requireCommandEnd,
      })
      // Allow microtasks to run so the session.write call is queued + listeners attach.
      await new Promise((r) => setTimeout(r, 0))
      expect(fake.write).toHaveBeenCalledWith("echo hello\r")
      // The PTY echoes the line, then the pre-exec marker, the output, and — after
      // the integration event for it — the chunk carrying the end marker.
      fake._emit("$ echo hello\r\n\u001b]633;C;nonce\u0007hello\r\n")
      fake._fireIntegration({ kind: "command_end", exit_code: 0 })
      fake._emit("\u001b]633;D;nonce;0\u0007$ ")
      const result = await pending
      // The command line is NOT the output: it used to be returned in its place.
      expect(result).toEqual({
        kind: "ok",
        sessionId: "s-1",
        exitCode: 0,
        output: "hello",
        outputTruncated: false,
      })
    }
  )

  /**
   * Regression: the store snapshot was taken before the spawn, so the freshly
   * spawned tab was never in it and every spawn-with-command returned
   * `unknown session` — after leaving the new tab open, and before consent or
   * any write.
   */
  it("runs in a freshly spawned tab", async () => {
    const fake = makeFakeSession("spawned-1")
    ;(spawnFromDock as jest.Mock).mockImplementationOnce(async () => {
      registerLiveSession(fake as unknown as Parameters<typeof registerLiveSession>[0])
      useTerminalStore.getState().registerSession(fake.info)
      return { kind: "spawned", sessionId: "spawned-1", shell: "/bin/bash" }
    })
    await grantTrust("c", "spawned-1")
    const pending = runInDockTab({
      chatSessionId: "c",
      newTab: { req: { shell: "/bin/bash", rows: 24, cols: 80 } },
      command: "pwd",
      timeoutMs: 1000,
    })
    await new Promise((r) => setTimeout(r, 0))
    expect(fake.write).toHaveBeenCalledWith("pwd\r")
    fake._emit("\u001b]633;C;n\u0007/work\r\n")
    fake._fireIntegration({ kind: "command_end", exit_code: 0 })
    fake._emit("\u001b]633;D;n;0\u0007")
    await expect(pending).resolves.toMatchObject({
      kind: "ok",
      sessionId: "spawned-1",
      exitCode: 0,
      output: "/work",
    })
    expect(useTerminalStore.getState().sessions["spawned-1"]?.agentTrusted).toBe(true)
  })

  it.each(["spawn", "write"])(
    "cancels workflow %s while terminal consent is pending and ignores a late approval",
    async (action) => {
      const { useSettingsStore } = await import("@/stores/settings")
      const { __clearTerminalPersonalEgressForTesting } = await import("./personal-egress")
      const { getExecutor } = await import("@/lib/workflow/nodes/registry")
      await import("./workflow-nodes/dock")
      const executor = getExecutor("action.system.terminal", 1)!
      const fake = makeFakeSession("workflow-tab")
      fake.write.mockRejectedValue(new Error("unexpected dispatch"))
      registerLiveSession(fake as unknown as Parameters<typeof registerLiveSession>[0])
      useTerminalStore.getState().registerSession(fake.info)
      if (action === "spawn") {
        jest.mocked(spawnFromDock).mockResolvedValueOnce({
          kind: "spawned",
          sessionId: fake.id,
          shell: fake.info.shell,
        })
      }
      const controller = new AbortController()
      let accepted: boolean | undefined
      const lateApproval = (event: Event) => {
        const { requestId } = (event as CustomEvent<PluginConsentRequestEvent>).detail
        controller.abort()
        accepted = broker().respond(requestId, { allow: true, persist: true })
      }
      const prev = useSettingsStore.getState().settings
      useSettingsStore.setState({
        settings: { ...prev, terminal: { exposeDockToAgents: true } } as typeof prev,
      })
      window.addEventListener(PLUGIN_CONSENT_REQUEST_EVENT, lateApproval, { once: true })
      try {
        const pending = executor.execute({
          runId: "workflow-run",
          workflowId: "workflow",
          stepId: "commit",
          params: { command: "echo fixture", tabId: action === "write" ? fake.id : undefined },
          trigger: { workflowId: "workflow", kind: "trigger.manual", payload: null, originAt: 0 },
          upstream: {},
          signal: controller.signal,
          log: jest.fn(),
          resolveSecret: jest.fn(),
        })
        await expect(pending).rejects.toMatchObject({ name: "AbortError" })
        expect(accepted).toBe(false)
        expect(fake.write).not.toHaveBeenCalled()
        expect(
          broker().hasSessionGrant(agentTrustPluginId("workflow-run", fake.id), "terminal:write")
        ).toBe(false)
      } finally {
        window.removeEventListener(PLUGIN_CONSENT_REQUEST_EVENT, lateApproval)
        __clearTerminalPersonalEgressForTesting()
        useSettingsStore.setState({ settings: prev })
      }
    }
  )

  it("prevents a cancelled queued write", async () => {
    const fake = makeFakeSession("s-1")
    registerLiveSession(fake as unknown as Parameters<typeof registerLiveSession>[0])
    useTerminalStore.getState().registerSession(fake.info)
    await grantTrust("c", "s-1")
    const controller = new AbortController()
    const pending = runInDockTab({
      chatSessionId: "c",
      tabId: "s-1",
      command: "test",
      timeoutMs: 10,
      signal: controller.signal,
    })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    expect(fake.write).not.toHaveBeenCalled()
  })

  it("returns timeout when command_end never fires", async () => {
    const fake = makeFakeSession("s-1")
    registerLiveSession(fake as unknown as Parameters<typeof registerLiveSession>[0])
    useTerminalStore.getState().registerSession(fake.info)
    // Pre-grant trust to skip prompt.
    await grantTrust("c", "s-1")
    const pending = runInDockTab({
      chatSessionId: "c",
      tabId: "s-1",
      command: "sleep 9999",
      timeoutMs: 25,
    })
    const result = await pending
    expect(result.kind).toBe("timeout")
    if (result.kind === "timeout") expect(result.sessionId).toBe("s-1")
  })

  it("returns error when the tab id is unknown", async () => {
    const result = await runInDockTab({ chatSessionId: "c", tabId: "ghost", command: "ls" })
    expect(result.kind).toBe("error")
  })

  it("flips agentTrusted on the store row when grant is honored", async () => {
    const fake = makeFakeSession("s-1")
    registerLiveSession(fake as unknown as Parameters<typeof registerLiveSession>[0])
    useTerminalStore.getState().registerSession(fake.info)
    await grantTrust("c", "s-1")
    const pending = runInDockTab({
      chatSessionId: "c",
      tabId: "s-1",
      command: "ls",
      timeoutMs: 100,
    })
    await new Promise((r) => setTimeout(r, 0))
    fake._fireIntegration({ kind: "command_end", exit_code: 0 })
    await pending
    expect(useTerminalStore.getState().sessions["s-1"]?.agentTrusted).toBe(true)
  })
})

describe("runInTerminalDock", () => {
  it("spawns a fresh tab, reveals + focuses the dock, and pipes the command", async () => {
    const fake = makeFakeSession("spawned-1")
    registerLiveSession(fake as unknown as Parameters<typeof registerLiveSession>[0])
    await runInTerminalDock("ssh example.com", "/work", "chat-1")
    const store = useTerminalStore.getState()
    expect(store.panelOpen).toBe(true)
    expect(store.getActiveSession(null)).toBe("spawned-1")
    // Carriage return submits the command in the shell (no command_end wait).
    expect(fake.write).toHaveBeenCalledWith("ssh example.com\r")
  })

  it("leaves the dock alone for a caller that shows the terminal itself", async () => {
    const fake = makeFakeSession("spawned-1")
    registerLiveSession(fake as unknown as Parameters<typeof registerLiveSession>[0])
    useTerminalStore.getState().setPanelOpen(false)
    useTerminalStore.getState().setActiveSession(null, "before")
    await expect(
      runInTerminalDock("brew install jq", "/work", "", { reveal: false })
    ).resolves.toBe("spawned-1")
    const store = useTerminalStore.getState()
    expect(store.panelOpen).toBe(false)
    expect(store.getActiveSession(null)).toBe("before")
    expect(fake.write).toHaveBeenCalledWith("brew install jq\r")
  })

  it("spawns the Host's default shell when nothing more specific is set", async () => {
    mockEnsureHostCapabilities.mockResolvedValueOnce({
      platform: "windows",
      defaultShell: "pwsh.exe",
      availableShells: [],
    })
    const fake = makeFakeSession("spawned-1")
    registerLiveSession(fake as unknown as Parameters<typeof registerLiveSession>[0])
    ;(spawnFromDock as jest.Mock).mockClear()
    await runInTerminalDock("ssh h", "/w", "c")
    expect((spawnFromDock as jest.Mock).mock.calls[0][0].req.shell).toBe("pwsh.exe")
  })

  it("throws when the spawn is denied", async () => {
    ;(spawnFromDock as jest.Mock).mockResolvedValueOnce({ kind: "denied" })
    await expect(runInTerminalDock("ssh h", "/w", "c")).rejects.toThrow(/denied/)
  })

  it("throws with the message when the spawn errors", async () => {
    ;(spawnFromDock as jest.Mock).mockResolvedValueOnce({ kind: "error", message: "no backend" })
    await expect(runInTerminalDock("ssh h", "/w", "c")).rejects.toThrow(/no backend/)
  })

  it("falls back to the active project's cwd + id when none is passed", async () => {
    const fake = makeFakeSession("spawned-1")
    registerLiveSession(fake as unknown as Parameters<typeof registerLiveSession>[0])
    useProjectStore.setState({
      projects: [{ id: "p1", rootDir: "/proj/root" }],
      activeProjectId: "p1",
    } as never)
    ;(spawnFromDock as jest.Mock).mockClear()
    try {
      await runInTerminalDock("ssh h", "   ", "chat-1")
      const req = (spawnFromDock as jest.Mock).mock.calls[0][0].req
      expect(req.cwd).toBe("/proj/root")
      expect(req.projectId).toBe("p1")
      expect(fake.write).toHaveBeenCalledWith("ssh h\r")
    } finally {
      useProjectStore.setState({ projects: [], activeProjectId: null } as never)
    }
  })

  it("layers option env over the project env and titles the tab", async () => {
    const fake = makeFakeSession("spawned-1")
    registerLiveSession(fake as unknown as Parameters<typeof registerLiveSession>[0])
    useProjectStore.setState({
      projects: [{ id: "p1", rootDir: "/proj", terminalConfig: { env: { A: "1", B: "1" } } }],
      activeProjectId: "p1",
    } as never)
    ;(spawnFromDock as jest.Mock).mockClear()
    try {
      await runInTerminalDock("pnpm dev", "/proj", "chat-1", { env: { B: "2" }, title: "web" })
      const input = (spawnFromDock as jest.Mock).mock.calls[0][0]
      expect(input.req.env).toEqual({ A: "1", B: "2" })
      expect(input.title).toBe("web")
    } finally {
      useProjectStore.setState({ projects: [], activeProjectId: null } as never)
    }
  })

  it("belongs to the project it is run for, whichever is on screen", async () => {
    const fake = makeFakeSession("spawned-1")
    registerLiveSession(fake as unknown as Parameters<typeof registerLiveSession>[0])
    useProjectStore.setState({
      projects: [
        { id: "p1", rootDir: "/a", terminalConfig: { env: { FROM: "p1" } } },
        { id: "p2", rootDir: "/b", terminalConfig: { env: { FROM: "p2" } } },
      ],
      activeProjectId: "p2",
    } as never)
    ;(spawnFromDock as jest.Mock).mockClear()
    try {
      await runInTerminalDock("pnpm dev", "/a", "chat-1", { projectId: "p1" })
      const { req } = (spawnFromDock as jest.Mock).mock.calls[0][0]
      expect(req).toMatchObject({ projectId: "p1", env: { FROM: "p1" } })
    } finally {
      useProjectStore.setState({ projects: [], activeProjectId: null } as never)
    }
  })

  it("starts nothing when the Host is no longer the one the command was chosen for", async () => {
    ;(spawnFromDock as jest.Mock).mockClear()
    await expect(
      runInTerminalDock("pnpm dev", "/w", "c", { hostKey: "another-host" })
    ).rejects.toThrow(ExecutionRouteChangedError)
    expect(spawnFromDock).not.toHaveBeenCalled()
  })

  it("throws when the Host did not take the command", async () => {
    const fake = makeFakeSession("spawned-1")
    fake.write.mockRejectedValueOnce(new Error("disconnected"))
    registerLiveSession(fake as unknown as Parameters<typeof registerLiveSession>[0])
    await expect(runInTerminalDock("pnpm dev", "/w", "c")).rejects.toThrow("disconnected")
  })

  it("throws when the spawned session is not live, so nobody takes the command for sent", async () => {
    ;(spawnFromDock as jest.Mock).mockResolvedValueOnce({
      kind: "spawned",
      sessionId: "ghost-1",
      shell: "/bin/bash",
    })
    await expect(runInTerminalDock("ssh h", "/w", "c")).rejects.toThrow("not live")
    expect(useTerminalStore.getState().panelOpen).toBe(true)
  })
})

it("F5 runInDock binds the live session before command timeout and retains it until Host exit", async () => {
  const fixture = createDbTestFixture()
  await fixture.initialize()
  const { startToolExecutionRun, LOCAL_PERSON_RUN } =
    await import("@/lib/execution/acting-authority")
  const { addPersonalMarksToRun } = await import("@/lib/execution/personal-marks")
  const { readRunPersonalTaint } = await import("@/lib/execution/personal-sink")
  const parent = await startToolExecutionRun("f5-run-dock", {
    localAuthorization:
      LOCAL_PERSON_RUN as import("@/lib/execution/acting-authority").LocalPersonRun,
  })
  const child = await startToolExecutionRun("f5-run-dock-child", { parentRunId: parent.id })
  const fake = makeFakeSession("f5-run-dock-session")
  let exited = false
  Object.defineProperty(fake, "processExitConfirmed", { get: () => exited })
  registerLiveSession(fake as never)
  useTerminalStore.getState().registerSession(fake.info)
  await grantTrust("f5-chat", fake.id)
  const mark = { person: { kind: "local-person" as const }, source: "F5", markedAt: 1 }
  try {
    await expect(
      runInDockTab({
        chatSessionId: "f5-chat",
        tabId: fake.id,
        command: "sleep 100",
        timeoutMs: 1,
        credentialContext: { executionRunId: parent.id },
      })
    ).resolves.toEqual({ kind: "timeout", sessionId: fake.id })
    expect(await readRunPersonalTaint({ executionRunId: child.id })).toMatchObject({
      verified: true,
      marks: [],
    })
    await expect(addPersonalMarksToRun({ executionRunId: child.id }, [mark])).rejects.toMatchObject(
      { code: "personal-egress-denied" }
    )
    exited = true
    await expect(
      addPersonalMarksToRun({ executionRunId: child.id }, [mark])
    ).resolves.toBeUndefined()
  } finally {
    exited = true
    await fixture.dispose()
  }
})

describe("A10 + C02 regressions in runInDockTab", () => {
  it("A10: serializes concurrent runs on one session, uses writeConfirmed, and requires command_start when busy", async () => {
    const fake = makeFakeSession("a10-serial") as ReturnType<typeof makeFakeSession> & {
      writeConfirmed: jest.Mock<Promise<void>, [string]>
    }
    const order: string[] = []
    fake.writeConfirmed = jest.fn(async (data: string) => {
      order.push(`write:${data.trim()}`)
    })
    registerLiveSession(fake as never)
    useTerminalStore.getState().registerSession(fake.info)
    useTerminalStore.getState().setSessionStatus(fake.id, "running")
    await grantTrust("a10-chat", fake.id)

    const p1 = runInDockTab({
      chatSessionId: "a10-chat",
      tabId: fake.id,
      command: "cmd-one",
      timeoutMs: 5_000,
    })
    const p2 = runInDockTab({
      chatSessionId: "a10-chat",
      tabId: fake.id,
      command: "cmd-two",
      timeoutMs: 5_000,
    })

    // Wait for run 1 to acquire lock and write cmd-one; run 2 must still be queued.
    await new Promise((r) => setTimeout(r, 10))
    expect(order).toEqual(["write:cmd-one"])

    // Stale command_end from previous foreground command BEFORE fresh command_start must be ignored!
    fake._fireIntegration({ kind: "command_end", exit_code: 99 })
    await new Promise((r) => setTimeout(r, 10))
    expect(order).toEqual(["write:cmd-one"])

    // Fresh command_start + output + command_end finishes run 1, unlocking run 2.
    fake._fireIntegration({ kind: "command_start" })
    fake._emit("\x1b]633;C;n\x07out-one\x1b]633;D;n;0\x07")
    fake._fireIntegration({ kind: "command_end", exit_code: 0 })
    const r1 = await p1
    expect(r1).toMatchObject({ kind: "ok", exitCode: 0, output: "out-one" })

    await new Promise((r) => setTimeout(r, 10))
    expect(order).toEqual(["write:cmd-one", "write:cmd-two"])
    fake._fireIntegration({ kind: "command_start" })
    fake._emit("\x1b]633;C;n\x07out-two\x1b]633;D;n;0\x07")
    fake._fireIntegration({ kind: "command_end", exit_code: 0 })
    const r2 = await p2
    expect(r2).toMatchObject({ kind: "ok", exitCode: 0, output: "out-two" })
  })

  it("A10: uses writeConfirmed in the requireCommandEnd=false fallback branch too", async () => {
    const fake = makeFakeSession("a10-noend") as ReturnType<typeof makeFakeSession> & {
      writeConfirmed: jest.Mock<Promise<void>, [string]>
    }
    fake.info = {
      ...fake.info,
      integrationCapabilities: {
        osc633: false,
        commandStatus: false,
        cwdTracking: false,
        degradedReason: "shell_integration_unsupported:cmd",
      },
    }
    fake.writeConfirmed = jest.fn(async (_data: string): Promise<void> => {
      throw new Error("host rejected stdin")
    })
    registerLiveSession(fake as never)
    useTerminalStore.getState().registerSession(fake.info)
    await grantTrust("a10-chat-2", fake.id)

    const signal = new AbortController().signal
    const outcome = await runInDockTab({
      chatSessionId: "a10-chat-2",
      signal,
      tabId: fake.id,
      command: "dir",
      requireCommandEnd: false,
    })
    expect(fake.writeConfirmed).toHaveBeenCalledWith("dir\r", signal)
    expect(outcome).toEqual({ kind: "error", message: "host rejected stdin" })
  })

  it("C02: forwards global sandboxed setting when spawning a new dock tab via runInDockTab", async () => {
    const { useSettingsStore } = await import("@/stores/settings")
    const prev = useSettingsStore.getState().settings
    useSettingsStore.setState({
      settings: { ...(prev ?? {}), terminal: { sandboxed: true, forceUtf8: false } },
    } as never)
    const mockedSpawn = jest.mocked(spawnFromDock)
    mockedSpawn.mockClear()
    const fake = makeFakeSession("spawned-c02")
    mockedSpawn.mockResolvedValueOnce({
      kind: "spawned",
      sessionId: fake.id,
      shell: "/bin/bash",
    })
    registerLiveSession(fake as never)
    useTerminalStore.getState().registerSession(fake.info)
    await grantTrust("c02-chat", fake.id)
    try {
      const pending = runInDockTab({
        chatSessionId: "c02-chat",
        newTab: { req: { shell: "/bin/bash", rows: 24, cols: 80 } },
        command: "echo ok",
        timeoutMs: 2_000,
      })
      await new Promise((r) => setTimeout(r, 15))
      fake._fireIntegration({ kind: "command_start" })
      fake._fireIntegration({ kind: "command_end", exit_code: 0 })
      await pending
      expect(mockedSpawn).toHaveBeenCalledWith(
        expect.objectContaining({
          req: expect.objectContaining({ sandboxed: true }),
        })
      )
    } finally {
      useSettingsStore.setState({ settings: prev } as never)
    }
  })
})

it("keeps a cancelled submission's output separate until its command ends", async () => {
  const fake = makeFakeSession("late-start")
  registerLiveSession(fake as unknown as Parameters<typeof registerLiveSession>[0])
  useTerminalStore.getState().registerSession(fake.info)
  await grantTrust("c", fake.id)
  const controller = new AbortController()
  const input = { chatSessionId: "c", tabId: fake.id, timeoutMs: 500 }
  const first = runInDockTab({ ...input, command: "first", signal: controller.signal })
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(fake.write).toHaveBeenCalledWith("first\r")
  controller.abort()
  await expect(first).rejects.toMatchObject({ name: "AbortError" })
  const second = runInDockTab({ ...input, command: "second" })
  await new Promise((resolve) => setTimeout(resolve, 0))
  const writesBeforeEnd = fake.write.mock.calls.length
  const complete = (text: string) => {
    fake._fireIntegration({ kind: "command_start" })
    fake._emit("\x1b]633;C;n\x07" + text + "\x1b]633;D;n;0\x07")
    fake._fireIntegration({ kind: "command_end", exit_code: 0 })
  }
  complete("first output")
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(fake.write).toHaveBeenLastCalledWith("second\r")
  complete("second output")
  await expect(second).resolves.toMatchObject({ kind: "ok", output: "second output" })
  expect(writesBeforeEnd).toBe(1)
})

it.each(["pty", "events-first", "missing-start"])(
  "withdraws queued commands when a cancelled owner times out and releases the queue (%s)",
  async (order) => {
    const fake = makeFakeSession("timed-out-owner")
    registerLiveSession(fake as unknown as Parameters<typeof registerLiveSession>[0])
    useTerminalStore.getState().registerSession(fake.info)
    await grantTrust("c", fake.id)
    const controller = new AbortController()
    const input = { chatSessionId: "c", tabId: fake.id, timeoutMs: 25 }
    const first = runInDockTab({ ...input, command: "first", signal: controller.signal })
    await new Promise((resolve) => setTimeout(resolve, 0))
    controller.abort()
    await expect(first).rejects.toMatchObject({ name: "AbortError" })
    const queued = ["second", "third"].map((command) => runInDockTab({ ...input, command }))
    for (const result of await Promise.all(queued)) {
      expect(result).toMatchObject({ kind: "error", message: expect.stringMatching(/not sent/i) })
    }
    expect(fake.write).toHaveBeenCalledTimes(1)
    const premature = runInDockTab({ ...input, command: "early", timeoutMs: 500 })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const start = "\x1b]633;C;n\x07"
    const stale = "stale output\x1b]633;D;n;7\x07"
    if (order === "pty") fake._emit(start)
    fake._fireIntegration({ kind: "command_start" })
    if (order === "pty") fake._emit(stale)
    if (order === "missing-start") fake._emit(start + stale)
    fake._fireIntegration({ kind: "command_end", exit_code: 7 })
    await expect(premature).resolves.toMatchObject({
      kind: "error",
      message: expect.stringMatching(/not sent.*may still be running/i),
    })
    expect(fake.write).toHaveBeenCalledTimes(1)
    const retry = runInDockTab({ ...input, command: "after", timeoutMs: 500 })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(fake.write).toHaveBeenLastCalledWith("after\r")
    if (order === "events-first") fake._emit(start + stale)
    if (order === "pty") fake._emit(start)
    if (order !== "missing-start") fake._fireIntegration({ kind: "command_start" })
    const fresh = "new output\x1b]633;D;n;0\x07"
    fake._emit(order === "pty" ? fresh : start + fresh)
    fake._fireIntegration({ kind: "command_end", exit_code: 0 })
    await expect(retry).resolves.toMatchObject({
      kind: "ok",
      exitCode: 0,
      output: "new output",
      outputTruncated: false,
    })
  }
)

it.each(["exit", "replacement", "reconnect"])(
  "releases only the timed-out session's observers on %s",
  async (change) => {
    const fake = makeFakeSession("busy-timeout")
    registerLiveSession(fake as unknown as Parameters<typeof registerLiveSession>[0])
    useTerminalStore.getState().registerSession(fake.info)
    useTerminalStore.getState().setSessionStatus(fake.id, "running")
    await grantTrust("c", fake.id)
    const input = { chatSessionId: "c", tabId: fake.id, timeoutMs: 20 }
    await expect(runInDockTab({ ...input, command: "owner" })).resolves.toMatchObject({
      kind: "timeout",
    })
    fake.info.shellGeneration = 1
    fake._fireInfo(fake.info)
    fake._fireIntegration({ kind: "command_end", exit_code: 99 })
    await expect(runInDockTab({ ...input, command: "early" })).resolves.toMatchObject({
      kind: "error",
      message: expect.stringMatching(/not sent.*may still be running/i),
    })
    expect(fake.write).toHaveBeenCalledTimes(1)
    expect(fake._observers()).toEqual({ taps: 0, integrations: 1, exits: 1 })
    if (change === "exit") fake._exit()
    const next = change === "replacement" ? makeFakeSession(fake.id) : fake
    if (change === "replacement") {
      registerLiveSession(next as unknown as Parameters<typeof registerLiveSession>[0])
    } else if (change === "reconnect") {
      fake.info.shellGeneration = 2
      fake._fireInfo(fake.info)
    }
    expect(fake._observers()).toEqual({ taps: 0, integrations: 0, exits: 0 })
    const retry = runInDockTab({ ...input, command: "after", timeoutMs: 500 })
    if (change === "exit") {
      await expect(retry).resolves.toMatchObject({ kind: "error" })
      expect(fake.write).toHaveBeenCalledTimes(1)
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(next.write).toHaveBeenLastCalledWith("after\r")
    next._fireIntegration({ kind: "command_start" })
    next._emit("\x1b]633;C;n\x07new output\x1b]633;D;n;0\x07")
    next._fireIntegration({ kind: "command_end", exit_code: 0 })
    await expect(retry).resolves.toMatchObject({ kind: "ok", output: "new output" })
  }
)

it.each(["cancel", "timeout"])(
  "withdraws a confirmed write still waiting for earlier input on %s",
  async (mode) => {
    let release!: () => void
    const ready = new Promise<void>((resolve) => {
      release = resolve
    })
    const dispatched = jest.fn()
    const fake = {
      ...makeFakeSession("blocked-input"),
      writeConfirmed: jest.fn(async (data: string, signal?: AbortSignal) => {
        await ready
        signal?.throwIfAborted()
        dispatched(data)
      }),
    }
    registerLiveSession(fake as unknown as Parameters<typeof registerLiveSession>[0])
    useTerminalStore.getState().registerSession(fake.info)
    await grantTrust("c", fake.id)
    const controller = new AbortController()
    const pending = runInDockTab({
      chatSessionId: "c",
      tabId: fake.id,
      command: "delayed",
      timeoutMs: mode === "cancel" ? 500 : 20,
      signal: controller.signal,
    })
    if (mode === "cancel") {
      await new Promise((resolve) => setTimeout(resolve, 0))
      controller.abort()
      await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    } else {
      await expect(pending).resolves.toMatchObject({ kind: "timeout" })
    }
    expect(fake.writeConfirmed).toHaveBeenCalledTimes(1)
    release()
    await Promise.resolve()
    expect(dispatched).not.toHaveBeenCalled()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const retry = runInDockTab({
      chatSessionId: "c",
      tabId: fake.id,
      command: "next",
      timeoutMs: 500,
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(dispatched).toHaveBeenCalledWith("next\r")
    fake._emit("\x1b]633;C;n\x07new output\x1b]633;D;n;0\x07")
    fake._fireIntegration({ kind: "command_end", exit_code: 0 })
    await expect(retry).resolves.toMatchObject({ kind: "ok", output: "new output" })
  }
)

it("cancels a queued command without waiting for the tab lock or releasing its predecessor", async () => {
  const fake = makeFakeSession("queued")
  registerLiveSession(fake as unknown as Parameters<typeof registerLiveSession>[0])
  useTerminalStore.getState().registerSession(fake.info)
  await grantTrust("c", "queued")
  const firstController = new AbortController()
  const queuedController = new AbortController()
  const start = (command: string, signal: AbortSignal) =>
    runInDockTab({ chatSessionId: "c", tabId: "queued", command, timeoutMs: 500, signal }).catch(
      (error) => error
    )
  const first = start("first", firstController.signal)
  const queued = start("second", queuedController.signal)
  await new Promise((resolve) => setTimeout(resolve, 0))
  queuedController.abort()
  const result = await Promise.race([
    queued,
    new Promise((resolve) => setTimeout(() => resolve("late"), 35)),
  ])
  firstController.abort()
  await first
  expect(result).toMatchObject({ name: "AbortError" })
  expect(fake.write).toHaveBeenCalledTimes(1)
})
