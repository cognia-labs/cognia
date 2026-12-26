import {
  assessSessionHostBinding,
  guardSessionHostSend,
  hostSetsUpEnvironments,
  runsOnAlwaysOnHost,
  sessionHostLiveState,
  sessionHostWorkspaceRoots,
  switchSessionHostTarget,
  type SessionHostLiveState,
} from "./session-host-binding"
import { callTaskWorkspaceOrigin, captureTaskWorkspaceOrigin } from "@/lib/task-workspace/origin"
import { getActiveRuntimeTargetContext } from "@/lib/runtime/runtime-target-context"
import {
  setRuntimeSnapshot,
  __resetRuntimeSnapshotForTesting,
} from "@/lib/runtime/runtime-snapshot-store"
import { buildLocalHostFeatureManifest } from "@/lib/platform/host-feature-manifest"
import { useRemoteHostStore } from "@/stores/remote-host/remote-host-store"
import { isStandaloneChatMode } from "@/lib/runtime/standalone-mode"
import type { ExecutionHostSwitch } from "@/hooks/devices/use-execution-host-switch"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import type { ChatSession } from "@cognia/agent-config-types"

jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  isTauri: () => false,
  isHeadlessHost: () => false,
}))
jest.mock("@/lib/runtime/standalone-mode", () => ({ isStandaloneChatMode: jest.fn(() => false) }))
jest.mock("@/lib/runtime/runtime-target-context", () => ({
  ...jest.requireActual("@/lib/runtime/runtime-target-context"),
  getActiveRuntimeTargetContext: jest.fn(() => null),
}))
jest.mock("@/lib/task-workspace/origin", () => ({
  ...jest.requireActual("@/lib/task-workspace/origin"),
  captureTaskWorkspaceOrigin: jest.fn(() => ({ kind: "local" })),
  callTaskWorkspaceOrigin: jest.fn(),
}))

const local = { kind: "local" as const }
const a = { kind: "remote" as const, hostId: "a", accountId: "account-a" }
const ready: SessionHostLiveState = { online: true, connectionState: "ready", capable: true }

describe("hostSetsUpEnvironments", () => {
  const operation = "agent_send_environment_setup"
  const paired = (operations: string[]) =>
    ({ target: { kind: "companion" }, host: { platform: "tauri", operations } }) as never
  const driven = (id: string, platform: "tauri" | "headless") => ({
    id,
    featureManifest: buildLocalHostFeatureManifest({ platform }),
  })
  const remote = (activeHostId: string | null) =>
    ({ activeHostId, hosts: [driven("mac", "tauri"), driven("server", "headless")] }) as never
  const unpaired = { target: null } as never

  it("asks the paired Host whether it does", () => {
    expect(hostSetsUpEnvironments(null, paired([operation]), remote(null))).toBe(true)
    expect(hostSetsUpEnvironments(null, paired(["agent_send"]), remote("mac"))).toBe(false)
  })

  it("asks the Host this desktop drives, or the one a chat is bound to", () => {
    expect(hostSetsUpEnvironments(null, unpaired, remote("mac"))).toBe(true)
    expect(hostSetsUpEnvironments(null, unpaired, remote("server"))).toBe(false)
    expect(hostSetsUpEnvironments(null, unpaired, remote(null))).toBe(false)
    const bound = (origin: unknown) => ({ hostBinding: { origin } }) as never
    expect(hostSetsUpEnvironments(bound({ kind: "local" }), unpaired, remote("mac"))).toBe(false)
  })
})

describe("runsOnAlwaysOnHost", () => {
  const nothing = { activeHostId: null, hosts: [] }
  const hosts = [
    { id: "server", featureManifest: { platform: "headless" } },
    { id: "mac", featureManifest: { platform: "tauri" } },
  ] as never
  const paired = (platform: string) =>
    ({ target: { kind: "companion" }, host: { platform } }) as never
  const unpaired = { target: null } as never

  it("asks the paired Host, else the one this desktop drives", () => {
    expect(runsOnAlwaysOnHost(null, paired("headless"), nothing)).toBe(true)
    expect(runsOnAlwaysOnHost(null, paired("tauri"), { activeHostId: "server", hosts })).toBe(false)
    expect(runsOnAlwaysOnHost(null, unpaired, { activeHostId: "server", hosts })).toBe(true)
    expect(runsOnAlwaysOnHost(null, unpaired, { activeHostId: "mac", hosts })).toBe(false)
    expect(runsOnAlwaysOnHost(null, unpaired, nothing)).toBe(false)
  })

  it("follows a chat that is bound to a machine", () => {
    const remote = { activeHostId: "server", hosts }
    const bound = (origin: unknown) => ({ hostBinding: { origin } }) as never
    expect(runsOnAlwaysOnHost(bound({ kind: "local" }), unpaired, remote)).toBe(false)
    expect(runsOnAlwaysOnHost(bound({ kind: "remote", hostId: "mac" }), unpaired, remote)).toBe(
      false
    )
    expect(
      runsOnAlwaysOnHost(bound({ kind: "remote", hostId: "server" }), unpaired, {
        activeHostId: "mac",
        hosts,
      })
    ).toBe(true)
  })
})

describe("assessSessionHostBinding", () => {
  it("binds an unbound session on its first send", () => {
    expect(assessSessionHostBinding(undefined, a, ready)).toBe("bind")
  })
  it("allows the same Host and account", () => {
    expect(assessSessionHostBinding({ origin: a }, a, ready)).toBe("ok")
  })
  it("requires switching from another Host even if it is ready", () => {
    expect(assessSessionHostBinding({ origin: a }, { ...a, hostId: "b" }, ready)).toBe(
      "switch-required"
    )
  })
  it("treats another account on the same Host as another target", () => {
    expect(assessSessionHostBinding({ origin: a }, { ...a, accountId: "account-b" }, ready)).toBe(
      "switch-required"
    )
    expect(assessSessionHostBinding({ origin: a }, { kind: "remote", hostId: "a" }, ready)).toBe(
      "switch-required"
    )
  })
  it("refuses the active bound Host when offline", () => {
    expect(assessSessionHostBinding({ origin: a }, a, { ...ready, online: false })).toBe(
      "host-unavailable"
    )
  })
  it.each(["connecting", "degraded", "versionMismatch", "revoked", "disconnected"])(
    "refuses a %s connection",
    (connectionState) => {
      expect(assessSessionHostBinding({ origin: a }, a, { ...ready, connectionState })).toBe(
        "host-unavailable"
      )
    }
  )
  it("refuses a Host missing the built-in runtime capability", () => {
    expect(assessSessionHostBinding({ origin: a }, a, { ...ready, capable: false })).toBe(
      "host-unavailable"
    )
  })
  it("allows local only when local is active and available", () => {
    expect(assessSessionHostBinding({ origin: local }, local, ready)).toBe("ok")
    expect(assessSessionHostBinding({ origin: local }, local, { ...ready, capable: false })).toBe(
      "host-unavailable"
    )
  })
  it("never substitutes local for remote or remote for local", () => {
    expect(assessSessionHostBinding({ origin: a }, local, ready)).toBe("switch-required")
    expect(assessSessionHostBinding({ origin: local }, a, ready)).toBe("switch-required")
  })
  it("preserves companion target identity", () => {
    const companion = { ...a, hostId: "companion:paired-a" }
    expect(assessSessionHostBinding({ origin: companion }, companion, ready)).toBe("ok")
    expect(assessSessionHostBinding({ origin: companion }, a, ready)).toBe("switch-required")
  })
})

describe("live target evidence", () => {
  afterEach(() => {
    __resetRuntimeSnapshotForTesting()
    jest.mocked(isStandaloneChatMode).mockReturnValue(false)
  })
  it("keeps the existing browser/mobile standalone built-in lane available", () => {
    jest.mocked(isStandaloneChatMode).mockReturnValue(true)
    expect(sessionHostLiveState(local)).toEqual(ready)
  })
  it("requires the paired Host's live operation and unlocked capability evidence", () => {
    const origin = { kind: "remote" as const, hostId: "companion:paired" }
    const snapshot = {
      target: {
        kind: "companion" as const,
        id: "paired",
        platform: "web" as const,
        hostKind: "desktop" as const,
      },
      connectionState: "online" as const,
      vaultState: "unlocked" as const,
      host: { compatible: true, operations: ["agent_send"] },
    }
    setRuntimeSnapshot(snapshot)
    expect(sessionHostLiveState(origin)).toEqual(ready)
    setRuntimeSnapshot({ ...snapshot, vaultState: "locked" })
    expect(sessionHostLiveState(origin).capable).toBe(false)
    setRuntimeSnapshot({ ...snapshot, host: { compatible: true, operations: [] } })
    expect(sessionHostLiveState(origin).capable).toBe(false)
    setRuntimeSnapshot({ ...snapshot, host: { ...snapshot.host, grants: ["host.observe"] } })
    expect(sessionHostLiveState(origin).capable).toBe(false)
    setRuntimeSnapshot({ ...snapshot, connectionState: "offline" })
    expect(sessionHostLiveState(origin).online).toBe(false)
    expect(sessionHostLiveState({ ...origin, hostId: "companion:other" }).online).toBe(false)
  })
  it("reads and validates only roots reported by the named Host", async () => {
    jest.mocked(callTaskWorkspaceOrigin).mockResolvedValueOnce({
      roots: [
        { path: "/host/repo", source: "desktop-project" },
        { path: "/workspaces", source: "headless-workspaces-dir" },
        { path: "", source: "desktop-project" },
        { path: "/untrusted", source: "other" },
        null,
      ],
    })
    expect(await sessionHostWorkspaceRoots(a)).toEqual(["/host/repo", "/workspaces"])
    expect(callTaskWorkspaceOrigin).toHaveBeenCalledWith(a, "fs_workspace_roots", {})
  })
})

describe("guarded switch completion", () => {
  beforeEach(() => {
    jest.useFakeTimers()
    jest.mocked(captureTaskWorkspaceOrigin).mockReturnValue(local)
    jest
      .mocked(getActiveRuntimeTargetContext)
      .mockReturnValue({ accountId: "account-a", targetId: "target-a", routingGeneration: 1 })
  })
  afterEach(() => {
    jest.useRealTimers()
    jest.mocked(getActiveRuntimeTargetContext).mockReturnValue(null)
  })
  it("waits for delayed route activation after credential hydration", async () => {
    const request: ExecutionHostSwitch["requestSwitch"] = jest.fn(async (_id, options) => {
      options?.onSwitched?.()
      return "switched"
    })
    const switched = switchSessionHostTarget(a, request)
    jest.mocked(captureTaskWorkspaceOrigin).mockReturnValue(a)
    useRemoteHostStore.setState({ hosts: [] })
    expect(await switched).toBe(true)
  })
  it("does not impose an activation timeout while the user is still confirming", async () => {
    let accept: (() => void) | undefined
    const request: ExecutionHostSwitch["requestSwitch"] = jest.fn(async (_id, options) => {
      accept = options?.onSwitched
      return "confirming"
    })
    const answer = jest.fn()
    const switched = switchSessionHostTarget(a, request)
    void switched.then(answer)
    await jest.advanceTimersByTimeAsync(60_000)
    expect(answer).not.toHaveBeenCalled()
    jest.mocked(captureTaskWorkspaceOrigin).mockReturnValue(a)
    accept?.()
    expect(await switched).toBe(true)
  })
  it("refuses another account without trying to activate the Host", async () => {
    const request: ExecutionHostSwitch["requestSwitch"] = jest.fn()
    expect(await switchSessionHostTarget({ ...a, accountId: "other-account" }, request)).toBe(false)
    expect(request).not.toHaveBeenCalled()
  })
  it("refuses an unknown Host", async () => {
    const request: ExecutionHostSwitch["requestSwitch"] = jest.fn(async () => "unknown-host")
    expect(await switchSessionHostTarget(a, request)).toBe(false)
  })
  it("cancels waiting without claiming a switch", async () => {
    const controller = new AbortController()
    const request: ExecutionHostSwitch["requestSwitch"] = jest.fn(async () => "confirming")
    const switched = switchSessionHostTarget(a, request, controller.signal)
    controller.abort()
    expect(await switched).toBe(false)
  })
  it("times out activation that never reaches the requested target", async () => {
    const request: ExecutionHostSwitch["requestSwitch"] = jest.fn(async (_id, options) => {
      options?.onSwitched?.()
      return "switched"
    })
    const switched = switchSessionHostTarget(a, request)
    await jest.advanceTimersByTimeAsync(30_000)
    expect(await switched).toBe(false)
  })
})

describe("the first binding on a paired client", () => {
  const paired = { kind: "remote" as const, hostId: "companion:paired" }
  const fixture = createDbTestFixture({ seeded: false })
  beforeAll(fixture.initialize)
  afterAll(fixture.dispose)
  beforeEach(async () => {
    await fixture.restore()
    jest.mocked(captureTaskWorkspaceOrigin).mockReturnValue(paired)
    jest.mocked(callTaskWorkspaceOrigin).mockResolvedValue({
      roots: [{ path: "/host/workspaces", source: "headless-workspaces-dir" }],
    })
    setRuntimeSnapshot({
      target: { kind: "companion", id: "paired", platform: "web", hostKind: "cloud" },
      connectionState: "online",
      vaultState: "unlocked",
      host: { compatible: true, operations: ["agent_send"] },
    })
  })
  afterEach(() => {
    __resetRuntimeSnapshotForTesting()
    jest.mocked(captureTaskWorkspaceOrigin).mockReturnValue(local)
    jest.mocked(callTaskWorkspaceOrigin).mockReset()
    useRemoteHostStore.setState({ hosts: [] })
  })

  const taskWorkspace = { taskId: "t", workspaceKey: "w" }
  const inProject = {
    location: "local" as const,
    projectId: "project-app",
    projectRoot: "/host/workspaces/app",
    taskWorkspace,
  }
  async function bindFirst(
    fields: Partial<ChatSession>,
    origin: typeof paired | typeof a = paired
  ): Promise<ChatSession> {
    await getDb().sessions.put({ id: "s", title: "S", createdAt: 1, updatedAt: 1, ...fields })
    expect(await guardSessionHostSend("s", async () => false)).toEqual(origin)
    return (await getDb().sessions.get("s"))!
  }

  it("keeps the workspace and the engine conversation the session has on that Host", async () => {
    const engineSession = { engine: "claude-agent-sdk" as const, nativeId: "host-sdk" }
    const saved = await bindFirst({ executionContext: inProject, engineSession })
    expect(saved).toMatchObject({
      executionContext: inProject,
      engineSession,
      hostBinding: { origin: paired, workspaceRoot: "/host/workspaces/app" },
    })
    expect(saved.workingDir).toBeUndefined()
  })

  it("names the source folder of a session that runs in a working copy", async () => {
    const executionContext = {
      ...inProject,
      location: "managedWorktree" as const,
      execution: {
        mode: "managed" as const,
        base: { kind: "workingState" as const },
        bundleId: "bundle",
        roots: [
          {
            logicalRootId: "r",
            role: "primary" as const,
            aliasPath: "/host/data/executions/bundle",
            workspaceId: "ws",
          },
        ],
      },
    }
    const saved = await bindFirst({ executionContext })
    expect(saved.executionContext).toEqual(executionContext)
    expect(saved.hostBinding?.workspaceRoot).toBe("/host/workspaces/app")
  })

  it("keeps the folder made for a session without a project folder", async () => {
    const localRoot = "/host/workspaces/managed-workspaces/s"
    const executionContext = {
      ...inProject,
      location: "managedWorktree" as const,
      projectRoot: localRoot,
      workspaceBinding: { kind: "managed" as const, workspaceId: "managed-s" },
      managedWorkspace: { availability: "available" as const, localRoot },
    }
    const saved = await bindFirst({ executionContext })
    expect(saved.executionContext).toEqual(executionContext)
    expect(saved.hostBinding?.workspaceRoot).toBe(localRoot)
  })

  it("keeps an SSH workspace, whose folder no root of the Host names", async () => {
    const executionContext = {
      ...inProject,
      projectRoot: "/srv/on-the-other-machine",
      workspaceBinding: { kind: "ssh" as const } as never,
    }
    const saved = await bindFirst({ executionContext })
    expect(saved.executionContext).toEqual(executionContext)
    expect(saved.hostBinding).toEqual({ origin: paired })
  })

  it("takes a folder the Host opens to this device when the session names none of them", async () => {
    const saved = await bindFirst({
      executionContext: { ...inProject, projectRoot: "/elsewhere/app" },
    })
    expect(saved.executionContext).toBeUndefined()
    expect(saved).toMatchObject({
      workingDir: "/host/workspaces",
      hostBinding: { origin: paired, workspaceRoot: "/host/workspaces" },
    })
  })

  it("carries no folder of this machine onto a Host from the registry", async () => {
    jest.mocked(captureTaskWorkspaceOrigin).mockReturnValue(a)
    useRemoteHostStore.setState({
      hosts: [{ id: "a", connectionState: "ready", capabilities: ["sidecar"] } as never],
    })
    const saved = await bindFirst({ executionContext: inProject }, a)
    expect(saved.executionContext).toBeUndefined()
    expect(saved.hostBinding).toEqual({ origin: a, workspaceRoot: "/host/workspaces" })
  })
})
