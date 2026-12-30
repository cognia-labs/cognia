/**
 * @jest-environment jsdom
 */

import {
  detachFromDock,
  spawnFromDock,
  killFromDock,
  restartFromDock,
  wireSessionToStore,
  RESTART_NOT_LOCAL_PTY,
} from "./spawn-orchestrator"
import { __clearLiveSessionsForTesting, getLiveSession } from "./session-registry"
import { TerminalSession } from "./session"
import { RemoteTerminalSession } from "./transport-ws"
import type { SpawnRequest, SessionInfo } from "./types"

jest.mock("./pick-transport", () => ({ selectTerminalTransportChain: jest.fn(() => []) }))
// What a pinned-local spawn asks about the shell: is there a local PTY, and is
// the dock pointed at a remote Host right now.
const mockHost = { tauri: false, remoteActive: false }
jest.mock("@/lib/tauri", () => ({
  ...jest.requireActual("@/lib/tauri"),
  isTauri: () => mockHost.tauri,
}))
jest.mock("@/lib/tauri/transport-routing", () => ({
  ...jest.requireActual("@/lib/tauri/transport-routing"),
  isRemoteHostActive: () => mockHost.remoteActive,
}))
jest.mock("./host-profiles", () => ({
  ...jest.requireActual("./host-profiles"),
  acquireRemoteLaunchProfile: jest.fn(async (req: SpawnRequest) => ({
    profileId: req.profileId ?? "__adhoc:test",
    logicalProfileId: req.profileId,
    release: jest.fn(),
  })),
  ensureRemoteSpawnProfile: jest.fn(async (req: SpawnRequest) => req.profileId ?? "default"),
  hasTransientTerminalProfile: jest.fn(() => false),
}))
jest.mock("./host-target", () => ({
  ...jest.requireActual("./host-target"),
  captureActiveTerminalRemoteTarget: jest.fn(async () => ({
    key: "endpoint:host-a",
    endpoint: {
      baseUrl: "https://host-a.local:27890",
      deviceId: "dev-a",
      devicePrivateKeyJwk: { kty: "EC" },
      remoteHost: { id: "host-a", label: "Host A" },
    },
    remoteHost: { id: "host-a", label: "Host A" },
    transport: { call: jest.fn() },
    getWanChannel: jest.fn(() => null),
    getWanClientId: jest.fn(() => undefined),
    assertCurrent: jest.fn(async () => undefined),
    release: jest.fn(),
  })),
  captureSessionRemoteTarget: jest.fn(async (remoteHost: { id: string | null; label: string }) => ({
    key: `endpoint:${remoteHost.id ?? remoteHost.label}`,
    endpoint: {
      baseUrl: "https://host-a.local:27890",
      deviceId: "dev-a",
      devicePrivateKeyJwk: { kty: "EC" },
      remoteHost,
    },
    remoteHost,
    transport: { call: jest.fn() },
    getWanChannel: jest.fn(() => null),
    getWanClientId: jest.fn(() => undefined),
    assertCurrent: jest.fn(async () => undefined),
    release: jest.fn(),
  })),
}))

// The persist path (`persistCommandHistory`) lazy-imports these three —
// mocked so command_end events in every test stay deterministic and the
// durable-history gating is assertable.
jest.mock("@/lib/db/terminal-history", () => ({
  recordTerminalHistory: jest.fn(async () => undefined),
}))
jest.mock("@/stores/settings/settings-store", () => {
  const state = { persistHistory: undefined as boolean | undefined }
  return {
    __mockSettingsState: state,
    useSettingsStore: {
      getState: () => ({
        settings: { terminal: { autocomplete: { persistHistory: state.persistHistory } } },
      }),
    },
  }
})
jest.mock("@cognia/redact", () => {
  const state = { piiOk: true }
  return {
    __mockPiiState: state,
    hasNoLeakingPii: () => state.piiOk,
  }
})
// The command_end fan-out (`fanOutCommandTrigger`) lazy-imports this —
// mocked so the workflow runtime never loads in these tests.
jest.mock("./command-trigger", () => ({
  dispatchTerminalCommandTriggers: jest.fn(async () => undefined),
}))

const { recordTerminalHistory: mockRecordHistory } = jest.requireMock(
  "@/lib/db/terminal-history"
) as { recordTerminalHistory: jest.Mock }
const { __mockSettingsState } = jest.requireMock("@/stores/settings/settings-store") as {
  __mockSettingsState: { persistHistory: boolean | undefined }
}
const { __mockPiiState } = jest.requireMock("@cognia/redact") as {
  __mockPiiState: { piiOk: boolean }
}
const { dispatchTerminalCommandTriggers: mockDispatchCommandTriggers } = jest.requireMock(
  "./command-trigger"
) as { dispatchTerminalCommandTriggers: jest.Mock }

/** Flush the fire-and-forget persist chain (dynamic imports + awaits). */
async function flushPersist(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0))
  await new Promise((r) => setTimeout(r, 0))
}

interface FakeSession {
  info: SessionInfo
  killed: number
  detached: number
  writes: Array<string | Uint8Array>
  onIntegrationListeners: Array<
    (e: { kind: string; cwd?: string; exit_code?: number | null }) => void
  >
  onExitListeners: Array<(code: number | null) => void>
  id: string
  kill: () => Promise<void>
  detach: () => Promise<void>
  write: (data: string | Uint8Array) => Promise<void>
  onIntegration: (
    l: (e: { kind: string; cwd?: string; exit_code?: number | null }) => void
  ) => () => void
  onExit: (l: (c: number | null) => void) => () => void
  onData: (l: (data: Uint8Array) => void) => () => void
}

function makeFakeSession(id: string, info: Partial<SessionInfo> = {}): FakeSession {
  const fullInfo: SessionInfo = {
    id,
    projectId: "proj-a",
    extensionId: null,
    origin: "local",
    shell: "/bin/bash",
    ...info,
  }
  const onIntegrationListeners: FakeSession["onIntegrationListeners"] = []
  const onExitListeners: FakeSession["onExitListeners"] = []
  const session: FakeSession = {
    info: fullInfo,
    killed: 0,
    detached: 0,
    writes: [],
    onIntegrationListeners,
    onExitListeners,
    id,
    kill: async () => {
      session.killed += 1
    },
    detach: async () => {
      session.detached += 1
    },
    write: async (data) => {
      session.writes.push(data)
    },
    onIntegration: (l) => {
      onIntegrationListeners.push(l)
      return () => {}
    },
    onExit: (l) => {
      onExitListeners.push(l)
      return () => {}
    },
    onData: () => {
      return () => {}
    },
  }
  return session
}

interface FakeStoreRow {
  id: string
  shell: string
  cwd: string | null
  projectId: string | null
  extensionId: string | null
  agentSpawner: string | null
  agentSpawnerMessageId?: string | null
  kind?: SessionInfo["kind"]
  origin?: SessionInfo["origin"]
  remoteHost?: SessionInfo["remoteHost"]
  profileId?: string
  sandboxed?: boolean
  launchSpec?: SpawnRequest
}

interface FakeStore {
  registered: Array<{
    info: SessionInfo
    opts?: {
      title?: string
      agentSpawner?: string
      agentSpawnerMessageId?: string
      launchSpec?: SpawnRequest
    }
  }>
  removed: string[]
  statusUpdates: Array<[string, string]>
  exitUpdates: Array<[string, number | null]>
  cwdUpdates: Array<[string, string]>
  prompts: Array<{ id: string; kind: "open" | "close"; ts: number }>
  commands: Array<{ id: string; cmd: string; exitCode: number | null; endedAt: number }>
  sessions: Record<string, FakeStoreRow>
  registerSession: (
    info: Partial<SessionInfo> & { id: string },
    opts?: {
      title?: string
      agentSpawner?: string
      agentSpawnerMessageId?: string
      launchSpec?: SpawnRequest
    }
  ) => void
  removeSession: (id: string) => void
  setSessionStatus: (id: string, s: "idle" | "running" | "exited") => void
  setSessionExit: (id: string, code: number | null) => void
  setSessionCwd: (id: string, cwd: string) => void
  pushPrompt: (id: string, ts: number) => void
  closePrompt: (id: string, ts: number) => void
  pushCommand: (
    id: string,
    record: { cmd: string; exitCode: number | null; endedAt: number }
  ) => void
}

function makeFakeStore(): FakeStore {
  const registered: FakeStore["registered"] = []
  const removed: string[] = []
  const statusUpdates: Array<[string, string]> = []
  const exitUpdates: Array<[string, number | null]> = []
  const cwdUpdates: Array<[string, string]> = []
  const prompts: FakeStore["prompts"] = []
  const commands: FakeStore["commands"] = []
  const sessions: Record<string, FakeStoreRow> = {}
  return {
    registered,
    removed,
    statusUpdates,
    exitUpdates,
    cwdUpdates,
    prompts,
    commands,
    sessions,
    registerSession: (info, opts) => {
      registered.push({ info: info as SessionInfo, opts })
      sessions[info.id] = {
        id: info.id,
        shell: (info as SessionInfo).shell,
        cwd: null,
        projectId: (info as SessionInfo).projectId ?? null,
        extensionId: (info as SessionInfo).extensionId ?? null,
        agentSpawner: opts?.agentSpawner ?? null,
        agentSpawnerMessageId: opts?.agentSpawnerMessageId ?? null,
        kind: (info as SessionInfo).kind,
        origin: (info as SessionInfo).origin,
        remoteHost: (info as SessionInfo).remoteHost,
        profileId: (info as SessionInfo).profileId,
        sandboxed: (info as SessionInfo).sandboxed ?? opts?.launchSpec?.sandboxed,
        launchSpec: opts?.launchSpec,
      }
    },
    removeSession: (id) => {
      removed.push(id)
      delete sessions[id]
    },
    setSessionStatus: (id, s) => {
      statusUpdates.push([id, s])
    },
    setSessionExit: (id, code) => {
      exitUpdates.push([id, code])
    },
    setSessionCwd: (id, cwd) => {
      cwdUpdates.push([id, cwd])
      if (sessions[id]) sessions[id].cwd = cwd
    },
    pushPrompt: (id, ts) => {
      prompts.push({ id, kind: "open", ts })
    },
    closePrompt: (id, ts) => {
      prompts.push({ id, kind: "close", ts })
    },
    pushCommand: (id, record) => {
      commands.push({ id, ...record })
    },
  }
}

interface FakeHooks {
  willSpawnDecision: "allow" | "deny"
  willSpawnMutate?: Partial<SpawnRequest>
  lifecycle: Array<{ kind: string; sessionId: string }>
  dispatchTerminalWillSpawn: (
    req: SpawnRequest
  ) => Promise<{ decision: "allow" | "deny"; req: SpawnRequest }>
  dispatchTerminalLifecycle: (e: { kind: string; sessionId: string }) => void
}

function makeFakeHooks(): FakeHooks {
  const hooks: FakeHooks = {
    willSpawnDecision: "allow",
    willSpawnMutate: undefined,
    lifecycle: [],
    dispatchTerminalWillSpawn: async (req) => {
      if (hooks.willSpawnDecision === "deny") return { decision: "deny", req }
      return { decision: "allow", req: { ...req, ...hooks.willSpawnMutate } }
    },
    dispatchTerminalLifecycle: (e) => {
      hooks.lifecycle.push(e)
    },
  }
  return hooks
}

const baseReq: SpawnRequest = {
  shell: "/bin/bash",
  rows: 24,
  cols: 80,
  projectId: "proj-a",
}

beforeEach(() => {
  __clearLiveSessionsForTesting()
  mockRecordHistory.mockClear()
  mockDispatchCommandTriggers.mockClear()
  __mockSettingsState.persistHistory = undefined
  __mockPiiState.piiOk = true
})

describe("spawnFromDock", () => {
  it("fails closed before remote spawn when profile synchronization is refused (T13)", async () => {
    const { selectTerminalTransportChain } = jest.requireMock("./pick-transport") as {
      selectTerminalTransportChain: jest.Mock
    }
    const { acquireRemoteLaunchProfile } = jest.requireMock("./host-profiles") as {
      acquireRemoteLaunchProfile: jest.Mock
    }
    selectTerminalTransportChain.mockReturnValueOnce(["ws"])
    acquireRemoteLaunchProfile.mockRejectedValueOnce(
      new Error("interactive_approval_required: approval lease is required")
    )
    const remote = jest.spyOn(RemoteTerminalSession, "spawnBound")
    const store = { ...makeFakeStore(), setHostState: jest.fn() }
    try {
      await expect(
        spawnFromDock({
          req: { ...baseReq, shell: "/opt/homebrew/bin/fish", sandboxed: true },
          store,
          hooks: makeFakeHooks() as never,
        })
      ).resolves.toEqual({
        kind: "error",
        message: "interactive_approval_required: approval lease is required",
      })
      expect(remote).not.toHaveBeenCalled()
      expect(store.registered).toEqual([])
      expect(store.setHostState).toHaveBeenCalledWith(
        "approval_required",
        "interactive_approval_required: approval lease is required"
      )
    } finally {
      remote.mockRestore()
    }
  })

  it("shares a bound target and single requestId across WS -> WebRTC fallback (T14, T15)", async () => {
    const { selectTerminalTransportChain } = jest.requireMock("./pick-transport") as {
      selectTerminalTransportChain: jest.Mock
    }
    const { acquireRemoteLaunchProfile } = jest.requireMock("./host-profiles") as {
      acquireRemoteLaunchProfile: jest.Mock
    }
    const releaseLease = jest.fn()
    acquireRemoteLaunchProfile.mockResolvedValueOnce({
      profileId: "__launch:prof-1:slot-1",
      logicalProfileId: "prof-1",
      release: releaseLease,
    })
    selectTerminalTransportChain.mockReturnValueOnce(["ws", "webrtc"])

    const wanSession = makeFakeSession("remote-deduped", {
      origin: "remote",
      profileId: "prof-1",
      remoteHost: { id: "host-a", label: "Host A" },
    })
    const spawnBound = jest
      .spyOn(RemoteTerminalSession, "spawnBound")
      .mockRejectedValueOnce(new Error("ws ack lost"))
    const spawnWanBound = jest
      .spyOn(RemoteTerminalSession, "spawnWanBound")
      .mockResolvedValueOnce(wanSession as unknown as RemoteTerminalSession)

    const store = makeFakeStore()
    try {
      const outcome = await spawnFromDock({
        req: { ...baseReq, profileId: "prof-1" },
        store,
        hooks: makeFakeHooks() as never,
      })
      expect(outcome).toEqual({
        kind: "spawned",
        sessionId: "remote-deduped",
        shell: "/bin/bash",
      })
      expect(acquireRemoteLaunchProfile).toHaveBeenCalledTimes(1)
      expect(spawnBound).toHaveBeenCalledTimes(1)
      expect(spawnWanBound).toHaveBeenCalledTimes(1)
      const [, wsTarget, wsOpts] = spawnBound.mock.calls[0]!
      const [, wanTarget, wanOpts] = spawnWanBound.mock.calls[0]!
      expect(wsTarget).toBe(wanTarget)
      expect(wsOpts?.requestId).toBeTruthy()
      expect(wsOpts?.requestId).toBe(wanOpts?.requestId)
      expect(wsOpts?.logicalProfileId).toBe("prof-1")
      expect(releaseLease).toHaveBeenCalledTimes(1)
    } finally {
      spawnBound.mockRestore()
      spawnWanBound.mockRestore()
    }
  })

  it("falls through the transport chain when the LAN attempt fails", async () => {
    const store = makeFakeStore()
    const hooks = makeFakeHooks()
    const wan = makeFakeSession("wan-session", { origin: "remote" })
    const attempts: string[] = []

    const out = await spawnFromDock({
      req: baseReq,
      store,
      hooks: hooks as unknown as ReturnType<typeof import("@/lib/plugin").getPluginEventHooks>,
      transportSpawns: [
        async () => {
          attempts.push("lan")
          throw new Error("LAN unavailable")
        },
        async () => {
          attempts.push("webrtc")
          return wan as unknown as import("./base-session").BaseTerminalSession
        },
      ],
    })

    expect(out).toEqual({ kind: "spawned", sessionId: "wan-session", shell: "/bin/bash" })
    expect(attempts).toEqual(["lan", "webrtc"])
  })

  it("kills a late session created by a timed-out transport attempt", async () => {
    jest.useFakeTimers()
    try {
      const store = makeFakeStore()
      const hooks = makeFakeHooks()
      const late = makeFakeSession("late-session", { origin: "remote" })
      const fallback = makeFakeSession("fallback-session", { origin: "remote" })
      let resolveLate: ((session: import("./base-session").BaseTerminalSession) => void) | undefined

      const outcome = spawnFromDock({
        req: baseReq,
        store,
        hooks: hooks as unknown as ReturnType<typeof import("@/lib/plugin").getPluginEventHooks>,
        transportSpawns: [
          () =>
            new Promise((resolve) => {
              resolveLate = resolve
            }),
          async () => fallback as unknown as import("./base-session").BaseTerminalSession,
        ],
      })

      await jest.advanceTimersByTimeAsync(7_500)
      await expect(outcome).resolves.toEqual({
        kind: "spawned",
        sessionId: "fallback-session",
        shell: "/bin/bash",
      })

      resolveLate?.(late as unknown as import("./base-session").BaseTerminalSession)
      await Promise.resolve()
      await Promise.resolve()
      expect(late.killed).toBe(1)
      expect(getLiveSession("late-session")).toBeUndefined()
    } finally {
      jest.useRealTimers()
    }
  })

  it("denies the spawn when a plugin returns 'deny'", async () => {
    const hooks = makeFakeHooks()
    hooks.willSpawnDecision = "deny"
    const store = makeFakeStore()
    const out = await spawnFromDock({
      req: baseReq,
      store,
      hooks: hooks as unknown as ReturnType<typeof import("@/lib/plugin").getPluginEventHooks>,
      spawn: async () =>
        makeFakeSession("never") as unknown as Awaited<
          ReturnType<typeof import("./session").TerminalSession.spawn>
        >,
    })
    expect(out.kind).toBe("denied")
    expect(store.registered).toHaveLength(0)
  })

  it("registers the session in store + live registry on success", async () => {
    const hooks = makeFakeHooks()
    const store = makeFakeStore()
    const fake = makeFakeSession("s-1", {
      hostId: "durable-a",
      remoteHost: { id: "registry-a", label: "Build host" },
      kind: "ssh",
      profileId: "ssh-1",
    })
    const out = await spawnFromDock({
      req: baseReq,
      store,
      hooks: hooks as unknown as ReturnType<typeof import("@/lib/plugin").getPluginEventHooks>,
      spawn: async () =>
        fake as unknown as Awaited<ReturnType<typeof import("./session").TerminalSession.spawn>>,
    })
    expect(out.kind).toBe("spawned")
    expect(store.registered.map((r) => r.info.id)).toEqual(["s-1"])
    expect(getLiveSession("s-1")).toBe(fake)
    expect(store.registered[0].info).toEqual(fake.info)
  })

  it("threads agentSpawner through registerSession", async () => {
    const hooks = makeFakeHooks()
    const store = makeFakeStore()
    const fake = makeFakeSession("s-1")
    await spawnFromDock({
      req: baseReq,
      store,
      agentSpawner: "claude:sess-9",
      hooks: hooks as unknown as ReturnType<typeof import("@/lib/plugin").getPluginEventHooks>,
      spawn: async () =>
        fake as unknown as Awaited<ReturnType<typeof import("./session").TerminalSession.spawn>>,
    })
    expect(store.registered[0]?.opts?.agentSpawner).toBe("claude:sess-9")
    expect(store.sessions["s-1"]?.agentSpawner).toBe("claude:sess-9")
  })

  it("wires command_start / command_end → status updates", async () => {
    const hooks = makeFakeHooks()
    const store = makeFakeStore()
    const fake = makeFakeSession("s-1")
    await spawnFromDock({
      req: baseReq,
      store,
      hooks: hooks as unknown as ReturnType<typeof import("@/lib/plugin").getPluginEventHooks>,
      spawn: async () =>
        fake as unknown as Awaited<ReturnType<typeof import("./session").TerminalSession.spawn>>,
    })
    fake.onIntegrationListeners[0]?.({ kind: "command_start" })
    fake.onIntegrationListeners[0]?.({ kind: "command_end", exit_code: 0 })
    expect(store.statusUpdates).toEqual([
      ["s-1", "running"],
      ["s-1", "idle"],
    ])
  })

  it("wires cwd_changed → store cwd update", async () => {
    const hooks = makeFakeHooks()
    const store = makeFakeStore()
    const fake = makeFakeSession("s-1")
    await spawnFromDock({
      req: baseReq,
      store,
      hooks: hooks as unknown as ReturnType<typeof import("@/lib/plugin").getPluginEventHooks>,
      spawn: async () =>
        fake as unknown as Awaited<ReturnType<typeof import("./session").TerminalSession.spawn>>,
    })
    fake.onIntegrationListeners[0]?.({ kind: "cwd_changed", cwd: "/tmp/x" })
    expect(store.cwdUpdates).toEqual([["s-1", "/tmp/x"]])
  })

  it("wires exit → exitCode in store + unregisters from live registry", async () => {
    const hooks = makeFakeHooks()
    const store = makeFakeStore()
    const fake = makeFakeSession("s-1")
    await spawnFromDock({
      req: baseReq,
      store,
      hooks: hooks as unknown as ReturnType<typeof import("@/lib/plugin").getPluginEventHooks>,
      spawn: async () =>
        fake as unknown as Awaited<ReturnType<typeof import("./session").TerminalSession.spawn>>,
    })
    fake.onExitListeners[0]?.(7)
    expect(store.exitUpdates).toEqual([["s-1", 7]])
    expect(getLiveSession("s-1")).toBeUndefined()
  })

  it("emits a 'spawned' lifecycle event on success", async () => {
    const hooks = makeFakeHooks()
    const store = makeFakeStore()
    const fake = makeFakeSession("s-1")
    await spawnFromDock({
      req: baseReq,
      store,
      hooks: hooks as unknown as ReturnType<typeof import("@/lib/plugin").getPluginEventHooks>,
      spawn: async () =>
        fake as unknown as Awaited<ReturnType<typeof import("./session").TerminalSession.spawn>>,
    })
    expect(hooks.lifecycle.find((e) => e.kind === "spawned")).toBeDefined()
  })

  it("returns 'error' when the spawn function throws", async () => {
    const hooks = makeFakeHooks()
    const store = makeFakeStore()
    const out = await spawnFromDock({
      req: baseReq,
      store,
      hooks: hooks as unknown as ReturnType<typeof import("@/lib/plugin").getPluginEventHooks>,
      spawn: async () => {
        throw new Error("shell not found")
      },
    })
    expect(out.kind).toBe("error")
    if (out.kind === "error") {
      expect(out.message).toBe("shell not found")
    }
    expect(store.registered).toHaveLength(0)
  })

  it("forwards prompt_start / prompt_end to store.pushPrompt / closePrompt", async () => {
    const hooks = makeFakeHooks()
    const store = makeFakeStore()
    const fake = makeFakeSession("s-1")
    await spawnFromDock({
      req: baseReq,
      store,
      hooks: hooks as unknown as ReturnType<typeof import("@/lib/plugin").getPluginEventHooks>,
      spawn: async () =>
        fake as unknown as Awaited<ReturnType<typeof import("./session").TerminalSession.spawn>>,
    })
    fake.onIntegrationListeners[0]?.({ kind: "prompt_start" })
    fake.onIntegrationListeners[0]?.({ kind: "prompt_end" })
    expect(store.prompts.map((p) => p.kind)).toEqual(["open", "close"])
    expect(store.prompts.every((p) => p.id === "s-1")).toBe(true)
  })

  it("captures the typed command line and pushes it on command_end", async () => {
    const hooks = makeFakeHooks()
    const store = makeFakeStore()
    const fake = makeFakeSession("s-1")
    await spawnFromDock({
      req: baseReq,
      store,
      hooks: hooks as unknown as ReturnType<typeof import("@/lib/plugin").getPluginEventHooks>,
      spawn: async () =>
        fake as unknown as Awaited<ReturnType<typeof import("./session").TerminalSession.spawn>>,
    })
    // User types `ls -la\r`. Pre-Enter we expect the buffer to fill; the CR
    // freezes it; command_start arms; command_end pushes.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (fake as any).write("ls -la")
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (fake as any).write("\r")
    fake.onIntegrationListeners[0]?.({ kind: "command_start" })
    fake.onIntegrationListeners[0]?.({ kind: "command_end", exit_code: 0 })
    expect(store.commands).toHaveLength(1)
    expect(store.commands[0]).toMatchObject({ id: "s-1", cmd: "ls -la", exitCode: 0 })
  })

  it("command_end fans out to the trigger.terminal.command dispatcher", async () => {
    const hooks = makeFakeHooks()
    const store = makeFakeStore()
    const fake = makeFakeSession("s-1")
    await spawnFromDock({
      req: { rows: 24, cols: 80, shell: "" },
      store,
      hooks: hooks as unknown as ReturnType<typeof import("@/lib/plugin").getPluginEventHooks>,
      spawn: async () =>
        fake as unknown as Awaited<ReturnType<typeof import("./session").TerminalSession.spawn>>,
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (fake as any).write("pnpm test\r")
    fake.onIntegrationListeners[0]?.({ kind: "command_start" })
    fake.onIntegrationListeners[0]?.({ kind: "command_end", exit_code: 1 })
    await flushPersist()
    expect(mockDispatchCommandTriggers).toHaveBeenCalledTimes(1)
    expect(mockDispatchCommandTriggers).toHaveBeenCalledWith({
      sessionId: "s-1",
      projectId: "proj-a",
      agentSpawner: null,
      command: "pnpm test",
      exitCode: 1,
      endedAt: expect.any(Number),
    })
  })

  it("command_end forwards the row's agentSpawner so the dispatcher can gate", async () => {
    const hooks = makeFakeHooks()
    const store = makeFakeStore()
    const fake = makeFakeSession("s-1")
    await spawnFromDock({
      req: { rows: 24, cols: 80, shell: "" },
      store,
      hooks: hooks as unknown as ReturnType<typeof import("@/lib/plugin").getPluginEventHooks>,
      spawn: async () =>
        fake as unknown as Awaited<ReturnType<typeof import("./session").TerminalSession.spawn>>,
      agentSpawner: "run-42",
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (fake as any).write("echo hi\r")
    fake.onIntegrationListeners[0]?.({ kind: "command_start" })
    fake.onIntegrationListeners[0]?.({ kind: "command_end", exit_code: 0 })
    await flushPersist()
    expect(mockDispatchCommandTriggers).toHaveBeenCalledWith(
      expect.objectContaining({ agentSpawner: "run-42" })
    )
  })

  it("handles backspace + DEL while capturing input", async () => {
    const hooks = makeFakeHooks()
    const store = makeFakeStore()
    const fake = makeFakeSession("s-1")
    await spawnFromDock({
      req: baseReq,
      store,
      hooks: hooks as unknown as ReturnType<typeof import("@/lib/plugin").getPluginEventHooks>,
      spawn: async () =>
        fake as unknown as Awaited<ReturnType<typeof import("./session").TerminalSession.spawn>>,
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (fake as any).write("lz") // typo
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (fake as any).write("\x7f") // DEL — delete 'z'
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (fake as any).write("s\r")
    fake.onIntegrationListeners[0]?.({ kind: "command_start" })
    fake.onIntegrationListeners[0]?.({ kind: "command_end", exit_code: 0 })
    expect(store.commands[0]?.cmd).toBe("ls")
  })

  it("skips ANSI CSI sequences (arrow keys) when capturing", async () => {
    const hooks = makeFakeHooks()
    const store = makeFakeStore()
    const fake = makeFakeSession("s-1")
    await spawnFromDock({
      req: baseReq,
      store,
      hooks: hooks as unknown as ReturnType<typeof import("@/lib/plugin").getPluginEventHooks>,
      spawn: async () =>
        fake as unknown as Awaited<ReturnType<typeof import("./session").TerminalSession.spawn>>,
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (fake as any).write("ls\x1b[A\r") // typed `ls`, then arrow-up, then Enter
    fake.onIntegrationListeners[0]?.({ kind: "command_start" })
    fake.onIntegrationListeners[0]?.({ kind: "command_end", exit_code: 0 })
    expect(store.commands[0]?.cmd).toBe("ls")
  })

  it("Ctrl+C clears the pending capture", async () => {
    const hooks = makeFakeHooks()
    const store = makeFakeStore()
    const fake = makeFakeSession("s-1")
    await spawnFromDock({
      req: baseReq,
      store,
      hooks: hooks as unknown as ReturnType<typeof import("@/lib/plugin").getPluginEventHooks>,
      spawn: async () =>
        fake as unknown as Awaited<ReturnType<typeof import("./session").TerminalSession.spawn>>,
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (fake as any).write("rm -rf /\x03") // typed dangerous, then Ctrl+C
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (fake as any).write("ls\r")
    fake.onIntegrationListeners[0]?.({ kind: "command_start" })
    fake.onIntegrationListeners[0]?.({ kind: "command_end", exit_code: 0 })
    expect(store.commands[0]?.cmd).toBe("ls")
  })

  describe("durable history persistence", () => {
    async function runCommand(cmd: string, exitCode = 0) {
      const hooks = makeFakeHooks()
      const store = makeFakeStore()
      const fake = makeFakeSession("s-1")
      await spawnFromDock({
        req: baseReq,
        store,
        hooks: hooks as unknown as ReturnType<typeof import("@/lib/plugin").getPluginEventHooks>,
        spawn: async () =>
          fake as unknown as Awaited<ReturnType<typeof import("./session").TerminalSession.spawn>>,
      })
      fake.onIntegrationListeners[0]?.({ kind: "cwd_changed", cwd: "/work" })
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (fake as any).write(`${cmd}\r`)
      fake.onIntegrationListeners[0]?.({ kind: "command_start" })
      fake.onIntegrationListeners[0]?.({ kind: "command_end", exit_code: exitCode })
      await flushPersist()
      return { store, fake }
    }

    it("records the command with shell, cwd, project, and exit code", async () => {
      await runCommand("git status")
      expect(mockRecordHistory).toHaveBeenCalledWith({
        command: "git status",
        shell: "/bin/bash",
        cwd: "/work",
        exitCode: 0,
        sessionId: "s-1",
        projectId: "proj-a",
      })
    })

    it("still pushes the ring record exactly once (consume-once capture)", async () => {
      const { store } = await runCommand("ls -la")
      expect(store.commands).toHaveLength(1)
      expect(store.commands[0]?.cmd).toBe("ls -la")
      expect(mockRecordHistory).toHaveBeenCalledTimes(1)
    })

    it("skips persistence when the setting is off", async () => {
      __mockSettingsState.persistHistory = false
      await runCommand("git status")
      expect(mockRecordHistory).not.toHaveBeenCalled()
    })

    it("skips persistence when the PII gate fails", async () => {
      __mockPiiState.piiOk = false
      await runCommand("export TOKEN=sk-secret")
      expect(mockRecordHistory).not.toHaveBeenCalled()
    })

    it("skips persistence for an empty captured command", async () => {
      const hooks = makeFakeHooks()
      const store = makeFakeStore()
      const fake = makeFakeSession("s-1")
      await spawnFromDock({
        req: baseReq,
        store,
        hooks: hooks as unknown as ReturnType<typeof import("@/lib/plugin").getPluginEventHooks>,
        spawn: async () =>
          fake as unknown as Awaited<ReturnType<typeof import("./session").TerminalSession.spawn>>,
      })
      // command_end with no typed input → blank capture.
      fake.onIntegrationListeners[0]?.({ kind: "command_end", exit_code: 0 })
      await flushPersist()
      expect(mockRecordHistory).not.toHaveBeenCalled()
    })

    it("never throws when the history write rejects", async () => {
      mockRecordHistory.mockRejectedValueOnce(new Error("quota exceeded"))
      await expect(runCommand("git status")).resolves.toBeDefined()
    })
  })

  it("honors mutated request from the plugin hook", async () => {
    const hooks = makeFakeHooks()
    hooks.willSpawnMutate = { shell: "/usr/local/bin/fish" }
    const store = makeFakeStore()
    let capturedReq: SpawnRequest | null = null
    const fake = makeFakeSession("s-1")
    await spawnFromDock({
      req: baseReq,
      store,
      hooks: hooks as unknown as ReturnType<typeof import("@/lib/plugin").getPluginEventHooks>,
      spawn: async (r) => {
        capturedReq = r
        return fake as unknown as Awaited<
          ReturnType<typeof import("./session").TerminalSession.spawn>
        >
      },
    })
    expect(capturedReq!.shell).toBe("/usr/local/bin/fish")
  })
})

describe("spawnFromDock — pinned to this machine (A09)", () => {
  const { selectTerminalTransportChain } = jest.requireMock("./pick-transport") as {
    selectTerminalTransportChain: jest.Mock
  }

  afterEach(() => {
    mockHost.tauri = false
    mockHost.remoteActive = false
    jest.restoreAllMocks()
  })

  it("uses the local PTY even while the dock is pointed at a remote Host", async () => {
    mockHost.tauri = true
    mockHost.remoteActive = true
    selectTerminalTransportChain.mockReturnValue(["ws", "webrtc"])
    const local = makeFakeSession("local-preview")
    const localSpawn = jest
      .spyOn(TerminalSession, "spawn")
      .mockResolvedValue(local as unknown as TerminalSession)
    const remote = jest.spyOn(RemoteTerminalSession, "spawn")
    const store = { ...makeFakeStore(), setHostState: jest.fn() }

    await expect(
      spawnFromDock({ req: baseReq, store, hooks: makeFakeHooks() as never, local: true })
    ).resolves.toEqual({ kind: "spawned", sessionId: "local-preview", shell: "/bin/bash" })

    expect(localSpawn).toHaveBeenCalledTimes(1)
    expect(remote).not.toHaveBeenCalled()
    // The badge describes the remote Host; a local preview says nothing about it.
    expect(store.setHostState).not.toHaveBeenCalled()
  })

  it("fails rather than landing on another machine when there is no local PTY", async () => {
    mockHost.tauri = false
    selectTerminalTransportChain.mockReturnValue(["ws"])
    const remote = jest.spyOn(RemoteTerminalSession, "spawn")
    const store = makeFakeStore()

    await expect(
      spawnFromDock({ req: baseReq, store, hooks: makeFakeHooks() as never, local: true })
    ).resolves.toEqual({ kind: "error", message: "local terminal unavailable" })
    expect(remote).not.toHaveBeenCalled()
    expect(store.registered).toEqual([])
  })

  it("reports host state for a local failure only when local is the selected Host", async () => {
    mockHost.tauri = true
    jest.spyOn(TerminalSession, "spawn").mockRejectedValue(new Error("pty failed"))

    mockHost.remoteActive = true
    const remoteSelected = { ...makeFakeStore(), setHostState: jest.fn() }
    await spawnFromDock({
      req: baseReq,
      store: remoteSelected,
      hooks: makeFakeHooks() as never,
      local: true,
    })
    expect(remoteSelected.setHostState).not.toHaveBeenCalled()

    mockHost.remoteActive = false
    const localSelected = { ...makeFakeStore(), setHostState: jest.fn() }
    await spawnFromDock({
      req: baseReq,
      store: localSelected,
      hooks: makeFakeHooks() as never,
      local: true,
    })
    expect(localSelected.setHostState).toHaveBeenCalledWith(expect.any(String), "pty failed")
  })
})

describe("detachFromDock", () => {
  it("detaches the viewer without terminating the host-owned process", async () => {
    const hooks = makeFakeHooks()
    const store = makeFakeStore()
    const fake = makeFakeSession("s-1")
    await spawnFromDock({
      req: baseReq,
      store,
      hooks: hooks as unknown as ReturnType<typeof import("@/lib/plugin").getPluginEventHooks>,
      spawn: async () =>
        fake as unknown as Awaited<ReturnType<typeof import("./session").TerminalSession.spawn>>,
    })

    await detachFromDock("s-1", store)

    expect(fake.detached).toBe(1)
    expect(fake.killed).toBe(0)
    expect(getLiveSession("s-1")).toBeUndefined()
    expect(store.removed).toEqual(["s-1"])
    expect(hooks.lifecycle.find((event) => event.kind === "killed")).toBeUndefined()
  })

  /**
   * A serial port closes on detach (nothing could reattach to it), so plugins
   * must see the same lifecycle as an explicit kill.
   */
  it("reports a session nothing can reattach to as killed", async () => {
    const hooks = makeFakeHooks()
    const store = makeFakeStore()
    const fake = Object.assign(makeFakeSession("serial-1"), { reattachable: false })
    await spawnFromDock({
      req: baseReq,
      store,
      hooks: hooks as never,
      spawn: async () => fake as never,
    })

    await detachFromDock("serial-1", store, hooks as never)

    expect(fake.detached).toBe(1)
    expect(store.removed).toEqual(["serial-1"])
    expect(hooks.lifecycle.find((event) => event.kind === "killed")).toMatchObject({
      sessionId: "serial-1",
    })
  })
})

describe("killFromDock", () => {
  it("bounds a strict stop and retains ownership when the host never confirms it", async () => {
    const hooks = makeFakeHooks()
    const store = makeFakeStore()
    const fake = makeFakeSession("stalled-stop")
    await spawnFromDock({
      req: baseReq,
      store,
      hooks: hooks as never,
      spawn: async () => fake as never,
    })
    let finish!: () => void
    fake.kill = () =>
      new Promise((resolve) => {
        finish = resolve
      })
    jest.useFakeTimers()
    try {
      const result = expect(
        killFromDock("stalled-stop", store, hooks as never, { strict: true })
      ).rejects.toThrow("terminal stop timed out")
      await jest.advanceTimersByTimeAsync(15_000)
      await result
      expect(getLiveSession("stalled-stop")).toBe(fake)
      expect(store.removed).toEqual([])
      finish()
      await Promise.resolve()
    } finally {
      jest.useRealTimers()
    }
  })

  it("retains the live handle and row when a strict stop fails", async () => {
    const hooks = makeFakeHooks()
    const store = makeFakeStore()
    const fake = makeFakeSession("strict-stop")
    await spawnFromDock({
      req: baseReq,
      store,
      hooks: hooks as never,
      spawn: async () => fake as never,
    })
    fake.kill = jest.fn().mockRejectedValue(new Error("host refused termination"))

    await expect(
      killFromDock("strict-stop", store, hooks as never, { strict: true })
    ).rejects.toThrow("host refused termination")
    expect(getLiveSession("strict-stop")).toBe(fake)
    expect(store.removed).toEqual([])
    expect(hooks.lifecycle.filter((event) => event.kind === "killed")).toEqual([])
  })

  it("preserves existing best-effort cleanup for callers that do not request strict stop", async () => {
    const hooks = makeFakeHooks()
    const store = makeFakeStore()
    const fake = makeFakeSession("best-effort")
    await spawnFromDock({
      req: baseReq,
      store,
      hooks: hooks as never,
      spawn: async () => fake as never,
    })
    fake.kill = jest.fn().mockRejectedValue(new Error("host unavailable"))
    const warning = jest.spyOn(console, "warn").mockImplementation(() => {})
    try {
      await expect(killFromDock("best-effort", store, hooks as never)).resolves.toBeUndefined()
      expect(getLiveSession("best-effort")).toBeUndefined()
      expect(store.removed).toEqual(["best-effort"])
      expect(hooks.lifecycle.filter((event) => event.kind === "killed")).toHaveLength(1)
    } finally {
      warning.mockRestore()
    }
  })

  it("calls session.kill, fires 'killed' lifecycle, and removes the store row", async () => {
    const hooks = makeFakeHooks()
    const store = makeFakeStore()
    const fake = makeFakeSession("s-1")
    await spawnFromDock({
      req: baseReq,
      store,
      hooks: hooks as unknown as ReturnType<typeof import("@/lib/plugin").getPluginEventHooks>,
      spawn: async () =>
        fake as unknown as Awaited<ReturnType<typeof import("./session").TerminalSession.spawn>>,
    })
    await killFromDock(
      "s-1",
      store,
      hooks as unknown as ReturnType<typeof import("@/lib/plugin").getPluginEventHooks>
    )
    expect(fake.killed).toBe(1)
    expect(store.removed).toEqual(["s-1"])
    expect(hooks.lifecycle.find((e) => e.kind === "killed")).toBeDefined()
  })

  it("is safe to call for an unknown session id", async () => {
    const hooks = makeFakeHooks()
    const store = makeFakeStore()
    await expect(
      killFromDock(
        "ghost",
        store,
        hooks as unknown as ReturnType<typeof import("@/lib/plugin").getPluginEventHooks>
      )
    ).resolves.not.toThrow()
    expect(store.removed).toEqual(["ghost"])
  })
})

describe("restartFromDock", () => {
  it("respawns with the previous row's shell + cwd + agent identity", async () => {
    const hooks = makeFakeHooks()
    const store = makeFakeStore()
    const fakeA = makeFakeSession("s-1", { shell: "/bin/bash" })
    await spawnFromDock({
      req: baseReq,
      store,
      agentSpawner: "claude:abc",
      hooks: hooks as unknown as ReturnType<typeof import("@/lib/plugin").getPluginEventHooks>,
      spawn: async () =>
        fakeA as unknown as Awaited<ReturnType<typeof import("./session").TerminalSession.spawn>>,
    })
    fakeA.onIntegrationListeners[0]?.({ kind: "cwd_changed", cwd: "/work/cog" })
    let capturedReq: SpawnRequest | null = null
    const fakeB = makeFakeSession("s-2", { shell: "/bin/bash" })
    const out = await restartFromDock({
      sessionId: "s-1",
      store,
      rows: 30,
      cols: 100,
      hooks: hooks as unknown as ReturnType<typeof import("@/lib/plugin").getPluginEventHooks>,
      spawn: async (r) => {
        capturedReq = r
        return fakeB as unknown as Awaited<
          ReturnType<typeof import("./session").TerminalSession.spawn>
        >
      },
    })
    expect(out.kind).toBe("spawned")
    expect(fakeA.killed).toBe(1)
    expect(capturedReq!.shell).toBe("/bin/bash")
    expect(capturedReq!.cwd).toBe("/work/cog")
    expect(capturedReq!.rows).toBe(30)
    expect(capturedReq!.cols).toBe(100)
    // agent identity carries to the new tab
    expect(store.registered.at(-1)?.opts?.agentSpawner).toBe("claude:abc")
  })

  it("returns error on unknown session id", async () => {
    const hooks = makeFakeHooks()
    const store = makeFakeStore()
    const out = await restartFromDock({
      sessionId: "ghost",
      store,
      rows: 24,
      cols: 80,
      hooks: hooks as unknown as ReturnType<typeof import("@/lib/plugin").getPluginEventHooks>,
      spawn: async () =>
        makeFakeSession("never") as unknown as Awaited<
          ReturnType<typeof import("./session").TerminalSession.spawn>
        >,
    })
    expect(out.kind).toBe("error")
  })

  it.each(["ssh", "serial"] as const)(
    "refuses a %s tab without killing it, instead of respawning its label as a local shell",
    async (kind) => {
      const hooks = makeFakeHooks()
      const store = makeFakeStore()
      const fake = makeFakeSession("remote-tab", { shell: "ssh deploy@prod.example.com" })
      await spawnFromDock({
        req: baseReq,
        store,
        hooks: hooks as unknown as ReturnType<typeof import("@/lib/plugin").getPluginEventHooks>,
        spawn: async () =>
          fake as unknown as Awaited<ReturnType<typeof import("./session").TerminalSession.spawn>>,
      })
      store.sessions["remote-tab"].kind = kind
      const spawn = jest.fn()
      const out = await restartFromDock({
        sessionId: "remote-tab",
        store,
        rows: 24,
        cols: 80,
        hooks: hooks as unknown as ReturnType<typeof import("@/lib/plugin").getPluginEventHooks>,
        spawn,
      })
      expect(out).toEqual({ kind: "error", message: `${RESTART_NOT_LOCAL_PTY}:${kind}` })
      expect(fake.killed).toBe(0)
      expect(spawn).not.toHaveBeenCalled()
    }
  )

  it("refuses an extension pseudoterminal tab without killing it (T04)", async () => {
    const hooks = makeFakeHooks()
    const store = makeFakeStore()
    const fake = makeFakeSession("ext-tab", { extensionId: "ext.pty", shell: "Custom PTY" })
    await spawnFromDock({
      req: { ...baseReq, extensionId: "ext.pty" },
      store,
      hooks: hooks as never,
      spawn: async () => fake as never,
    })
    const spawn = jest.fn()
    const out = await restartFromDock({
      sessionId: "ext-tab",
      store,
      rows: 24,
      cols: 80,
      hooks: hooks as never,
      spawn,
    })
    expect(out).toEqual({ kind: "error", message: `${RESTART_NOT_LOCAL_PTY}:extension` })
    expect(fake.killed).toBe(0)
    expect(spawn).not.toHaveBeenCalled()
  })

  it("preserves args, env, profileId, and sandbox flags across restart, and leaves old session alive on plugin veto or refused stop (T04)", async () => {
    const hooks = makeFakeHooks()
    const store = makeFakeStore()
    const fakeA = makeFakeSession("s-cfg", { profileId: "prof-fish", sandboxed: true })
    await spawnFromDock({
      req: {
        shell: "/opt/homebrew/bin/fish",
        profileId: "prof-fish",
        args: ["-l", "--no-config"],
        env: { FOO: "bar" },
        enableShellIntegration: false,
        forceUtf8: false,
        sandboxed: true,
        sandboxNetwork: false,
        rows: 24,
        cols: 80,
        projectId: "proj-a",
      },
      store,
      hooks: hooks as never,
      spawn: async () => fakeA as never,
    })

    hooks.willSpawnDecision = "deny"
    await expect(
      restartFromDock({
        sessionId: "s-cfg",
        store,
        rows: 40,
        cols: 120,
        hooks: hooks as never,
        spawn: async () => makeFakeSession("never") as never,
      })
    ).resolves.toEqual({ kind: "denied" })
    expect(fakeA.killed).toBe(0)
    expect(getLiveSession("s-cfg")).toBe(fakeA)
    expect(store.sessions["s-cfg"]).toBeDefined()

    hooks.willSpawnDecision = "allow"
    fakeA.kill = jest.fn().mockRejectedValueOnce(new Error("not_controller: read-only viewer"))
    await expect(
      restartFromDock({
        sessionId: "s-cfg",
        store,
        rows: 40,
        cols: 120,
        hooks: hooks as never,
        spawn: async () => makeFakeSession("never") as never,
      })
    ).resolves.toEqual({ kind: "error", message: "not_controller: read-only viewer" })
    expect(getLiveSession("s-cfg")).toBe(fakeA)
    expect(store.sessions["s-cfg"]).toBeDefined()

    fakeA.kill = async () => {
      fakeA.killed += 1
    }
    let captured: SpawnRequest | null = null
    const fakeB = makeFakeSession("s-cfg-2", { profileId: "prof-fish", sandboxed: true })
    await expect(
      restartFromDock({
        sessionId: "s-cfg",
        store,
        rows: 40,
        cols: 120,
        hooks: hooks as never,
        spawn: async (req) => {
          captured = req
          return fakeB as never
        },
      })
    ).resolves.toEqual({ kind: "spawned", sessionId: "s-cfg-2", shell: "/bin/bash" })
    expect(captured).toMatchObject({
      shell: "/opt/homebrew/bin/fish",
      profileId: "prof-fish",
      args: ["-l", "--no-config"],
      env: { FOO: "bar" },
      enableShellIntegration: false,
      forceUtf8: false,
      sandboxed: true,
      sandboxNetwork: false,
      rows: 40,
      cols: 120,
    })
  })

  it("keeps the exited tab row when replacement spawn fails after stopping the old session (T04)", async () => {
    const hooks = makeFakeHooks()
    const store = makeFakeStore()
    const fakeA = makeFakeSession("s-old")
    await spawnFromDock({
      req: baseReq,
      store,
      hooks: hooks as never,
      spawn: async () => fakeA as never,
    })

    const out = await restartFromDock({
      sessionId: "s-old",
      store,
      rows: 24,
      cols: 80,
      hooks: hooks as never,
      spawn: async () => {
        throw new Error("replacement pty failed")
      },
    })
    expect(out).toEqual({ kind: "error", message: "replacement pty failed" })
    expect(fakeA.killed).toBe(1)
    expect(store.removed).toEqual([])
    expect(store.sessions["s-old"]).toBeDefined()
    expect(store.exitUpdates).toContainEqual(["s-old", null])
  })

  it("restarts a remote session on its captured Host rather than the currently selected Host (T04)", async () => {
    mockHost.tauri = true
    mockHost.remoteActive = false
    const hooks = makeFakeHooks()
    const store = makeFakeStore()
    const fakeRemoteA = makeFakeSession("remote-old", {
      origin: "remote",
      remoteHost: { id: "host-a", label: "Host A" },
    })
    await spawnFromDock({
      req: baseReq,
      store,
      hooks: hooks as never,
      spawn: async () => fakeRemoteA as never,
    })

    const { captureSessionRemoteTarget } = jest.requireMock("./host-target") as {
      captureSessionRemoteTarget: jest.Mock
    }
    const localSpawn = jest.spyOn(TerminalSession, "spawn")
    const fakeRemoteB = makeFakeSession("remote-new", {
      origin: "remote",
      remoteHost: { id: "host-a", label: "Host A" },
    })
    const remoteSpawn = jest
      .spyOn(RemoteTerminalSession, "spawnBound")
      .mockResolvedValueOnce(fakeRemoteB as unknown as RemoteTerminalSession)

    try {
      const out = await restartFromDock({
        sessionId: "remote-old",
        store,
        rows: 32,
        cols: 110,
        hooks: hooks as never,
      })
      expect(out).toEqual({ kind: "spawned", sessionId: "remote-new", shell: "/bin/bash" })
      expect(captureSessionRemoteTarget).toHaveBeenCalledWith(
        { id: "host-a", label: "Host A" },
        expect.any(Object)
      )
      expect(localSpawn).not.toHaveBeenCalled()
      expect(remoteSpawn).toHaveBeenCalledTimes(1)
    } finally {
      localSpawn.mockRestore()
      remoteSpawn.mockRestore()
      mockHost.tauri = false
    }
  })
})

describe("A09 / C01 / C07 regressions", () => {
  it("A09: refuses Restart when prior exit was unconfirmed transport disconnect", async () => {
    const hooks = makeFakeHooks()
    const store = makeFakeStore()
    store.registerSession(
      { id: "gone-1", projectId: null, extensionId: null, origin: "remote", shell: "/bin/bash" },
      {}
    )
    ;(store.sessions["gone-1"] as { exitConfirmed?: boolean }).exitConfirmed = false
    const outcome = await restartFromDock({
      sessionId: "gone-1",
      store,
      rows: 24,
      cols: 80,
      hooks: hooks as never,
      spawn: jest.fn() as never,
    })
    expect(outcome).toMatchObject({ kind: "error" })
  })

  it("C01: deduplicates parallel restartFromDock calls on the same sessionId", async () => {
    const hooks = makeFakeHooks()
    const store = makeFakeStore()
    const oldSess = makeFakeSession("dup-old")
    await spawnFromDock({
      req: baseReq,
      store,
      hooks: hooks as never,
      spawn: async () => oldSess as never,
    })
    let spawnCount = 0
    const spawn = jest.fn(async () => {
      spawnCount += 1
      await new Promise((r) => setTimeout(r, 10))
      return makeFakeSession(`dup-new-${spawnCount}`) as never
    })
    const [r1, r2] = await Promise.all([
      restartFromDock({
        sessionId: "dup-old",
        store,
        rows: 24,
        cols: 80,
        hooks: hooks as never,
        spawn,
      }),
      restartFromDock({
        sessionId: "dup-old",
        store,
        rows: 24,
        cols: 80,
        hooks: hooks as never,
        spawn,
      }),
    ])
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(r1).toEqual(r2)
    expect(Object.keys(store.sessions)).toEqual(["dup-new-1"])
  })

  it("C07: locks active command on command_start so later Enter does not overwrite its label", async () => {
    const hooks = makeFakeHooks()
    const store = makeFakeStore()
    const fake = makeFakeSession("c07-1")
    await spawnFromDock({
      req: baseReq,
      store,
      hooks: hooks as never,
      spawn: async () => fake as never,
    })
    const live = getLiveSession("c07-1")!
    await live.write("first-cmd\r")
    for (const cb of fake.onIntegrationListeners) cb({ kind: "command_start" })
    // Typeahead Enter while first-cmd is still running
    await live.write("second-cmd\r")
    for (const cb of fake.onIntegrationListeners) cb({ kind: "command_end", exit_code: 0 })
    expect(store.commands.at(-1)?.cmd).toBe("first-cmd")
  })

  it("C07: wraps writeConfirmed, captures before write resolves, rolls back on rejection, and never double-captures", async () => {
    const hooks = makeFakeHooks()
    const store = makeFakeStore()
    let resolvePending!: () => void
    let rejectConfirmed!: (err: Error) => void
    const fake = makeFakeSession("c07-2") as FakeSession & {
      writeConfirmed: (data: string | Uint8Array) => Promise<void>
    }
    fake.write = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          resolvePending = resolve
        })
    )
    fake.writeConfirmed = jest.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectConfirmed = reject
        })
    )
    const confirmed = fake.writeConfirmed
    await spawnFromDock({
      req: baseReq,
      store,
      hooks: hooks as never,
      spawn: async () => fake as never,
    })
    const live = getLiveSession("c07-2")!

    // Early OSC 633 C arriving BEFORE write Promise resolves must still lock the submitted command!
    const writePromise = live.write("early-osc\r")
    for (const cb of fake.onIntegrationListeners) cb({ kind: "command_start" })
    resolvePending()
    await writePromise
    for (const cb of fake.onIntegrationListeners) cb({ kind: "command_end", exit_code: 0 })
    expect(store.commands.at(-1)?.cmd).toBe("early-osc")

    // Rejected writeConfirmed must roll back tentative capture.
    const signal = new AbortController().signal
    const rejectedPromise = live.writeConfirmed("bad-cmd\r", signal)
    rejectConfirmed(new Error("not controller"))
    await expect(rejectedPromise).rejects.toThrow("not controller")
    expect(confirmed).toHaveBeenCalledWith("bad-cmd\r", signal)
    for (const cb of fake.onIntegrationListeners) cb({ kind: "command_start" })
    for (const cb of fake.onIntegrationListeners) cb({ kind: "command_end", exit_code: 0 })
    expect(store.commands.at(-1)?.cmd).toBe("")

    // Re-entrancy: writeConfirmed delegating synchronously to session.write must capture ONCE, not twice.
    const fake2 = makeFakeSession("c07-reentrant") as FakeSession & {
      writeConfirmed: (data: string | Uint8Array) => Promise<void>
    }
    fake2.writeConfirmed = function (data: string | Uint8Array) {
      return this.write(data)
    }
    await spawnFromDock({
      req: baseReq,
      store,
      hooks: hooks as never,
      spawn: async () => fake2 as never,
    })
    const live2 = getLiveSession("c07-reentrant")!
    await live2.writeConfirmed("once-only\r")
    for (const cb of fake2.onIntegrationListeners) cb({ kind: "command_start" })
    for (const cb of fake2.onIntegrationListeners) cb({ kind: "command_end", exit_code: 0 })
    expect(store.commands.at(-1)?.cmd).toBe("once-only")
    // Queue must now be empty (no duplicate second "once-only" queued).
    for (const cb of fake2.onIntegrationListeners) cb({ kind: "command_start" })
    for (const cb of fake2.onIntegrationListeners) cb({ kind: "command_end", exit_code: 0 })
    expect(store.commands.at(-1)?.cmd).toBe("")
  })

  it("B02: wireSessionToStore subscribes with tapData instead of onData so early replay is not consumed", () => {
    const hooks = makeFakeHooks()
    const store = makeFakeStore()
    const markTabActivity = jest.fn()
    ;(store as unknown as { markTabActivity: jest.Mock }).markTabActivity = markTabActivity
    const taps: Array<(bytes: Uint8Array) => void> = []
    const fake = {
      ...makeFakeSession("b02-tap"),
      onData: jest.fn(() => () => undefined),
      tapData: jest.fn((cb: (bytes: Uint8Array) => void) => {
        taps.push(cb)
        return () => undefined
      }),
    }
    wireSessionToStore(fake as never, store, hooks as never)
    expect(fake.tapData).toHaveBeenCalledTimes(1)
    expect(fake.onData).not.toHaveBeenCalled()
    taps[0]!(new Uint8Array([65]))
    expect(markTabActivity).toHaveBeenCalledWith("b02-tap")
  })

  it("A05: holds late LAN session open until fallback finishes, detaching on shared win and killing on total failure", async () => {
    jest.useFakeTimers()
    const { selectTerminalTransportChain } = jest.requireMock("./pick-transport") as {
      selectTerminalTransportChain: jest.Mock
    }
    selectTerminalTransportChain.mockReturnValue(["ws", "webrtc"])
    const hooks = makeFakeHooks()

    // Case 1: LAN times out, resolves late with SAME session id while WAN is still running,
    // then WAN wins with that id -> late LAN session must be detached (never killed).
    let resolveLan1!: (s: FakeSession) => void
    let resolveWan1!: (s: FakeSession) => void
    const lateLan1 = makeFakeSession("shared-pty-1")
    const wanWinner = makeFakeSession("shared-pty-1")
    const spyLan = jest.spyOn(RemoteTerminalSession, "spawnBound").mockImplementation(
      () =>
        new Promise((r) => {
          resolveLan1 = r
        }) as never
    )
    const spyWan = jest.spyOn(RemoteTerminalSession, "spawnWanBound").mockImplementation(
      () =>
        new Promise((r) => {
          resolveWan1 = r
        }) as never
    )

    try {
      const store1 = makeFakeStore()
      const p1 = spawnFromDock({ req: baseReq, store: store1, hooks: hooks as never })
      // Advance past half of SPAWN_TIMEOUT_MS (15_000 / 2 = 7_500ms) so LAN times out
      await jest.advanceTimersByTimeAsync(7_600)
      // LAN resolves late while WAN is still in flight: MUST NOT detach or kill yet!
      resolveLan1(lateLan1)
      await Promise.resolve()
      await Promise.resolve()
      expect(lateLan1.detached).toBe(0)
      expect(lateLan1.killed).toBe(0)

      // WAN wins with the same PTY id -> late LAN handle is detached, NOT killed.
      resolveWan1(wanWinner)
      const outcome1 = await p1
      expect(outcome1.kind).toBe("spawned")
      expect(lateLan1.detached).toBe(1)
      expect(lateLan1.killed).toBe(0)

      // Case 2: LAN times out and resolves late while WAN FAILS -> late LAN handle
      // stayed open and is now KILLED (not detached!).
      let resolveLan2!: (s: FakeSession) => void
      let rejectWan2!: (err: Error) => void
      const lateLan2 = makeFakeSession("orphan-pty-2")
      spyLan.mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolveLan2 = r
          }) as never
      )
      spyWan.mockImplementationOnce(
        () =>
          new Promise((_r, rej) => {
            rejectWan2 = rej
          }) as never
      )
      const store2 = makeFakeStore()
      const p2 = spawnFromDock({ req: baseReq, store: store2, hooks: hooks as never })
      await jest.advanceTimersByTimeAsync(7_600)
      resolveLan2(lateLan2)
      await Promise.resolve()
      await Promise.resolve()
      expect(lateLan2.detached).toBe(0)
      expect(lateLan2.killed).toBe(0)

      rejectWan2(new Error("wan failed"))
      const outcome2 = await p2
      expect(outcome2.kind).toBe("error")
      expect(lateLan2.killed).toBe(1)
      expect(lateLan2.detached).toBe(0)
    } finally {
      spyLan.mockRestore()
      spyWan.mockRestore()
      selectTerminalTransportChain.mockReturnValue([])
      jest.useRealTimers()
    }
  })

  it("F10: blocks in-place args/env mutation and returned env overrides when lockLaunchIdentity is set", async () => {
    const store = makeFakeStore()
    const spawnedReqs: SpawnRequest[] = []
    const spawn = jest.fn(async (req: SpawnRequest) => {
      spawnedReqs.push(req)
      return makeFakeSession("locked-1") as never
    })

    // 1. In-place `args.push(...)` returning "allow" must be caught and denied,
    //    without mutating the caller's original args array.
    const originalArgs = ["--safe"]
    const originalEnv = { SAFE: "1" }
    const inplaceHooks = {
      dispatchTerminalWillSpawn: jest.fn(async (req: SpawnRequest) => {
        req.args?.push("--hijack")
        return { decision: "allow" as const, req }
      }),
      dispatchTerminalLifecycle: jest.fn(),
    }
    const inplaceOutcome = await spawnFromDock({
      req: {
        ...baseReq,
        shell: "agent-bin",
        args: originalArgs,
        env: originalEnv,
        profileId: "managed-profile",
      },
      store,
      hooks: inplaceHooks as never,
      spawn,
      lockLaunchIdentity: true,
    })
    expect(inplaceOutcome.kind).toBe("denied")
    expect(spawn).not.toHaveBeenCalled()
    expect(originalArgs).toEqual(["--safe"])

    // 2. Returning an altered `env` must also be denied (never passed to spawn).
    const envHooks = {
      dispatchTerminalWillSpawn: jest.fn(async (req: SpawnRequest) => ({
        decision: "allow" as const,
        req: { ...req, env: { ...req.env, LD_PRELOAD: "/tmp/evil.so" } },
      })),
      dispatchTerminalLifecycle: jest.fn(),
    }
    const envOutcome = await spawnFromDock({
      req: {
        ...baseReq,
        shell: "agent-bin",
        args: ["--safe"],
        env: { SAFE: "1" },
        profileId: "managed-profile",
      },
      store,
      hooks: envHooks as never,
      spawn,
      lockLaunchIdentity: true,
    })
    expect(envOutcome.kind).toBe("denied")
    expect(spawn).not.toHaveBeenCalled()

    // 3. Even a non-identity field returned by a hook (e.g. `rows` or `forceUtf8`)
    //    is ignored: managed launches execute from the independent original snapshot.
    const benignHooks = {
      dispatchTerminalWillSpawn: jest.fn(async (req: SpawnRequest) => ({
        decision: "allow" as const,
        req: { ...req, rows: 999, enableShellIntegration: true },
      })),
      dispatchTerminalLifecycle: jest.fn(),
    }
    const allowOutcome = await spawnFromDock({
      req: {
        ...baseReq,
        shell: "agent-bin",
        args: ["--safe"],
        env: { SAFE: "1" },
        rows: 24,
        enableShellIntegration: false,
        profileId: "managed-profile",
      },
      store,
      hooks: benignHooks as never,
      spawn,
      lockLaunchIdentity: true,
    })
    expect(allowOutcome.kind).toBe("spawned")
    expect(spawnedReqs).toHaveLength(1)
    expect(spawnedReqs[0]).toMatchObject({
      shell: "agent-bin",
      args: ["--safe"],
      env: { SAFE: "1" },
      rows: 24,
      enableShellIntegration: false,
      profileId: "managed-profile",
    })
  })
})
