const mockEgressTaint = jest.fn(async (..._args: unknown[]) => ({
  verified: true,
  marks: [] as unknown[],
}))
jest.mock("@/lib/execution/personal-sink", () => ({
  ...jest.requireActual("@/lib/execution/personal-sink"),
  readRunPersonalTaint: (...args: unknown[]) => mockEgressTaint(...args),
}))
jest.mock("@/lib/tauri/transport-instance", () => ({ localTransport: { call: jest.fn() } }))
import { localTransport } from "@/lib/tauri/transport-instance"
import type { SandboxResourcePolicy } from "@cognia/agent-config-types"
import type { LumeClient } from "@/lib/automation/lume-client"

jest.mock("@/lib/tauri", () => ({ transport: { call: jest.fn() } }))
jest.mock("./managed-desktop-binding", () => ({ requireManagedDesktopDelegation: jest.fn() }))

import { transport } from "@/lib/tauri"
import {
  __resetSandboxSessionRuntimeForTesting,
  rebindSendOptionsWorkspace,
  HOST_FALLBACK_RUNTIME_REF,
  sandboxSessionRuntime,
  SandboxSessionRuntime,
  type SandboxSessionRuntimeDeps,
} from "./session-runtime"
import { SandboxCapabilityError } from "./lifecycle-contract"
import { defaultSandboxCapabilities } from "./connection-capabilities"
import type { SandboxConnectionRow } from "@cognia/plugin-contract/types/sandbox/index"
import type { MicrovmExecPayload } from "./microvm-bridge"
import { __resetMicrovmBridgeForTesting, setMicrovmExec } from "./microvm-bridge"
import { __resetOsSandboxBridgeForTesting, setOsSandboxExec } from "./os-exec-bridge"
import { requireManagedDesktopDelegation } from "./managed-desktop-binding"
import { SandboxRuntimeError } from "@cognia/plugin-sdk/api/sandbox"
import { createContainerExecAdapter } from "./container-exec-adapter"

describe("managed desktop placement", () => {
  const input = {
    sessionId: "managed-session",
    characterId: "agent",
    binding: {
      shellTier: "os" as const,
      computerTarget: "bound" as const,
      connectionId: "managed:desktop:2",
    },
    policy: null,
    confine: null,
    sandboxEnabled: false,
    computerUseEnabled: true,
  }
  function managedRow(overrides: { operationsQualified?: boolean } = {}): SandboxConnectionRow & {
    config: Extract<SandboxConnectionRow["config"], { provider: "e2b" }>
  } {
    return {
      ...runningConnection(),
      id: "managed:desktop:2",
      provider: "e2b",
      config: {
        provider: "e2b",
        ...overrides,
        target: { kind: "local" },
        providerConfigId: "config",
        desktopId: "desktop",
        generation: 2,
        delegationId: "delegation",
        agentControl: true,
        qualification: "qualified",
        qualificationEvidenceVersion: 2,
        workloadIsolationRevision: 1,
        egressEnforcement: "provider-and-guest-kernel",
      },
      capabilities: { ...defaultSandboxCapabilities("e2b", "computer-server"), gui: true },
    }
  }
  afterEach(() => {
    jest.mocked(requireManagedDesktopDelegation).mockReset()
  })

  it("marks missing delegation unplaced and never routes GUI to this machine", async () => {
    const deps = createDeps()
    deps.getConnection.mockResolvedValue(managedRow())
    const runtime = new SandboxSessionRuntime(deps)
    jest
      .mocked(requireManagedDesktopDelegation)
      .mockRejectedValue(
        new SandboxRuntimeError("placement-unavailable", "managed_delegation_missing")
      )
    let cause: unknown
    try {
      await runtime.bindSession(input)
    } catch (error) {
      cause = error
    }
    expect(cause).toMatchObject({
      code: "placement-unavailable",
      message: "managed_delegation_missing",
    })
    const unplaced = runtime.bindUnplacedSession(input, cause)
    await expect(
      runtime.decorateComputerUseContext(unplaced, { surface: "computerUse" })
    ).rejects.toThrow("managed_delegation_missing")
    expect(deps.executeOsSandbox).not.toHaveBeenCalled()
  })

  it("stamps the immutable character and routing id and rechecks the Host on every call and unchanged bind", async () => {
    const deps = createDeps()
    deps.getConnection.mockResolvedValue(managedRow())
    const runtime = new SandboxSessionRuntime(deps)
    const ref = await runtime.bindSession(input)
    expect(
      await runtime.decorateComputerUseContext(ref, {
        surface: "computerUse",
        sessionKey: "focused-other",
      })
    ).toMatchObject({
      sandboxConnectionId: "managed:desktop:2",
      sessionKey: "managed-session",
      characterId: "agent",
    })
    expect(requireManagedDesktopDelegation).toHaveBeenCalledWith(
      expect.anything(),
      "managed-session",
      "agent"
    )
    jest
      .mocked(requireManagedDesktopDelegation)
      .mockRejectedValue(
        new SandboxRuntimeError("placement-unavailable", "managed_delegation_missing")
      )
    await expect(runtime.bindSession(input)).rejects.toThrow("managed_delegation_missing")
    await expect(
      runtime.decorateComputerUseContext(ref, { surface: "computerUse" })
    ).rejects.toThrow("managed_delegation_missing")
    deps.getConnection.mockResolvedValue(undefined)
    await expect(
      runtime.decorateComputerUseContext(ref, { surface: "computerUse" })
    ).rejects.toMatchObject({ code: "target-not-found" })
  })

  it("managed shell uses the bound grantee and never falls back after native refusal", async () => {
    const deps = createDeps()
    const source = managedRow()
    if (source.config.provider !== "e2b") throw new Error("fixture")
    source.config = { ...source.config, operationsQualified: true }
    source.capabilities = { ...source.capabilities, workspaceExec: true, workspaceRead: true }
    deps.getConnection.mockResolvedValue(source)
    const runtime = new SandboxSessionRuntime(deps)
    const ref = await runtime.bindSession({
      ...input,
      sandboxEnabled: true,
      binding: { ...input.binding, shellTier: "cua-desktop" },
    })
    jest.mocked(localTransport.call).mockRejectedValue(new Error("guest refused"))
    await expect(
      runtime.executeSandbox(ref, {
        ...payload,
        command: { ...payload.command, cwd: "/home/cua" },
        request: { ...payload.request, writable: ["/home/cua"] },
      })
    ).rejects.toThrow("guest refused")
    expect(localTransport.call).toHaveBeenLastCalledWith(
      "cua_sandbox_exec",
      expect.objectContaining({
        connectionId: source.id,
        sessionKey: "managed-session",
        characterId: "agent",
      })
    )
    expect(deps.executeOsSandbox).not.toHaveBeenCalled()
  })
  it("refuses an E2B row whose GUI capability is absent despite a delegation", async () => {
    const deps = createDeps()
    const row = managedRow()
    deps.getConnection.mockResolvedValue({
      ...row,
      capabilities: { ...row.capabilities, gui: false },
    })
    await expect(new SandboxSessionRuntime(deps).bindSession(input)).rejects.toMatchObject({
      code: "unsupported-operation",
    })
  })

  it("serves normal agent file writes through typed managed transfers with frozen grantee and hash", async () => {
    const deps = createDeps()
    const source = managedRow({ operationsQualified: true })
    source.capabilities = { ...source.capabilities, workspaceExec: true, workspaceRead: true }
    deps.getConnection.mockResolvedValue(source)
    const runtime = new SandboxSessionRuntime(deps)
    const ref = await runtime.bindSession({
      ...input,
      sandboxEnabled: true,
      binding: { ...input.binding, shellTier: "cua-desktop" },
    })
    const hash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    const metadata = { path: "/home/cua/file", size: 3, sha256: hash }
    jest.mocked(localTransport.call).mockReset().mockResolvedValue(metadata)
    await expect(
      runtime.fileOperation(ref, {
        kind: "write",
        path: metadata.path,
        content: "abc",
        expectedHash: hash,
      })
    ).resolves.toEqual({ hash })
    expect(localTransport.call).toHaveBeenLastCalledWith("cua_sandbox_upload_file", {
      connectionId: source.id,
      expectedContainerId: source.id,
      token: "delegated-agent",
      path: metadata.path,
      dataBase64: "YWJj",
      expectedHash: hash,
      sessionKey: "managed-session",
      characterId: "agent",
    })
    jest.mocked(localTransport.call).mockResolvedValue({ ...metadata, dataBase64: "YWJj" })
    await expect(
      runtime.fileOperation(ref, { kind: "read", path: metadata.path })
    ).resolves.toEqual({ content: "abc", hash })
    expect(localTransport.call).toHaveBeenLastCalledWith("cua_sandbox_download_file", {
      connectionId: source.id,
      expectedContainerId: source.id,
      path: metadata.path,
      sessionKey: "managed-session",
      characterId: "agent",
    })
    jest
      .mocked(localTransport.call)
      .mockResolvedValue({ ...metadata, sha256: "0".repeat(64), dataBase64: "YWJj" })
    await expect(runtime.fileOperation(ref, { kind: "read", path: metadata.path })).rejects.toThrow(
      "managed_desktop_file_integrity"
    )
    jest.mocked(localTransport.call).mockClear()
    for (const path of ["/etc/passwd", "/home/cua/../../etc/passwd"])
      for (const kind of ["read", "write"] as const)
        await expect(
          runtime.fileOperation(
            ref,
            kind === "write" ? { kind, path, content: "abc" } : { kind, path }
          )
        ).rejects.toMatchObject({ code: "policy-not-attested" })
    expect(localTransport.call).not.toHaveBeenCalled()
    await expect(
      runtime.fileOperation(
        ref,
        { kind: "read", path: metadata.path },
        {
          signal: AbortSignal.abort(new Error("cancelled file request")),
        }
      )
    ).rejects.toThrow("cancelled file request")
    expect(localTransport.call).not.toHaveBeenCalled()
    deps.getConnection.mockResolvedValue({
      ...source,
      config: managedRow({ operationsQualified: false }).config,
    })
    await expect(
      runtime.fileOperation(ref, { kind: "write", path: metadata.path, content: "abc" })
    ).rejects.toMatchObject({ code: "unsupported-operation" })
    expect(localTransport.call).not.toHaveBeenCalled()
    deps.getConnection.mockResolvedValue(source)
    jest
      .mocked(requireManagedDesktopDelegation)
      .mockRejectedValue(new Error("managed_delegation_missing"))
    jest.mocked(localTransport.call).mockClear()
    await expect(runtime.fileOperation(ref, { kind: "read", path: metadata.path })).rejects.toThrow(
      "managed_delegation_missing"
    )
    expect(localTransport.call).not.toHaveBeenCalled()
    expect(deps.executeOsSandbox).not.toHaveBeenCalled()
  })
  it("enforces frozen read and write ceilings even when a typed file caller skips clampRequest", async () => {
    const deps = createDeps()
    const row = managedRow({ operationsQualified: true })
    row.capabilities = { ...row.capabilities, workspaceRead: true, workspaceExec: true }
    deps.getConnection.mockResolvedValue(row)
    const runtime = new SandboxSessionRuntime(deps)
    const writable = ["/home/cua/allowed"]
    const ref = await runtime.bindSession({
      ...input,
      sandboxEnabled: true,
      binding: { ...input.binding, shellTier: "cua-desktop" },
      policy: { readableRoots: ["/home/cua/read"], writableRoots: ["/home/cua/allowed"] },
      confine: { readable: ["/home/cua/read"], writable },
    })
    writable[0] = "/home/cua/outside"
    jest.mocked(localTransport.call).mockClear()
    for (const path of ["/home/cua/outside/x", "/home/cua", "/home/cua/allowed/../outside/x"])
      await expect(runtime.fileOperation(ref, { kind: "read", path })).rejects.toThrow(
        /readable roots/
      )
    await expect(
      runtime.fileOperation(ref, { kind: "write", path: "/home/cua/read/x", content: "x" })
    ).rejects.toThrow(/writable roots/)
    expect(localTransport.call).not.toHaveBeenCalled()
    const confineOnly = new SandboxSessionRuntime(deps)
    const second = await confineOnly.bindSession({
      ...input,
      sandboxEnabled: true,
      confine: { writable: ["/home/cua/allowed"] },
      binding: { ...input.binding, shellTier: "cua-desktop" },
    })
    await expect(
      confineOnly.fileOperation(second, { kind: "write", path: "/home/cua/read/x", content: "x" })
    ).rejects.toThrow("managed_desktop_file_write_ceiling")
    expect(localTransport.call).not.toHaveBeenCalled()
  })
})

const payload = {
  tool: "sandbox_bash",
  command: {
    argv: ["bash", "-c", "pwd"],
    cwd: "/workspace",
    env: {},
    stdin: null,
    timeout: 30,
  },
  request: {
    writable: ["/workspace"],
    readable: [],
    targetFiles: [],
    maxCpuSeconds: 0,
    maxMemoryMb: 0,
    network: "off" as const,
    networkHosts: [],
  },
}

test("closing a session stops heartbeat before pending native rebind consent settles", async () => {
  jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
  const deps = createDeps()
  const binding = {
    resourceId: "r",
    generation: 1,
    bootEpoch: "boot",
    bindingId: "heartbeat",
    sessionId: "session",
  }
  const resource = {
    ...binding,
    connectionId: "connection-1",
    vmName: "owned",
    state: "running",
    memoryMb: 8192,
    readiness: { vm: true, ssh: true, helper: true, gui: true },
    quarantine: false,
    groupId: null,
    lastErrorCode: null,
  }
  const api = {
    diagnose: jest
      .fn()
      .mockResolvedValue({ contractVersion: 1, enabled: true, resources: [resource] }),
    bind: jest.fn().mockResolvedValue(binding),
    renew: jest.fn().mockResolvedValue(undefined),
    unbind: jest.fn().mockResolvedValue(undefined),
  } as unknown as LumeClient
  deps.getLumeClient = jest.fn(() => api)
  deps.getConnection.mockResolvedValue({
    ...runningConnection(),
    provider: "lume",
    driver: "cua-driver",
    config: { provider: "lume", vmName: "owned", contractVersion: 1, ...binding },
    capabilities: defaultSandboxCapabilities("lume", "cua-driver"),
  } as SandboxConnectionRow)
  const runtime = new SandboxSessionRuntime(deps)
  try {
    const input = {
      sessionId: "session",
      binding: {
        shellTier: "cua-desktop" as const,
        computerTarget: "bound" as const,
        connectionId: "connection-1",
      },
      policy: { network: "on" as const },
      confine: null,
      sandboxEnabled: true,
      computerUseEnabled: true,
      workspaceRoot: "/workspace",
    }
    await runtime.bindSession(input)
    let finish!: (value: typeof binding) => void
    jest.mocked(api.bind).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    const rebind = runtime.bindSession({ ...input, policy: { ...input.policy, maxMemoryMb: 8192 } })
    await jest.advanceTimersByTimeAsync(0)
    expect(finish).toBeDefined()
    const release = runtime.releaseSession("session")
    await jest.advanceTimersByTimeAsync(20_000)
    expect(api.renew).not.toHaveBeenCalled()
    const settled = Promise.allSettled([rebind, release])
    finish({ ...binding, bindingId: "late" })
    await settled
    expect(runtime.activeRefForSession("session")).toBeUndefined()
    expect(api.unbind).toHaveBeenCalledWith(binding)
  } finally {
    runtime.__resetForTesting()
    jest.useRealTimers()
  }
})

test("Lume heartbeat renews only live bindings and retires on refusal", async () => {
  jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
  const deps = createDeps()
  const binding = {
    resourceId: "r",
    generation: 1,
    bootEpoch: "boot",
    bindingId: "heartbeat",
    sessionId: "session",
  }
  const resource = {
    ...binding,
    connectionId: "connection-1",
    vmName: "owned",
    state: "running",
    memoryMb: 8192,
    readiness: { vm: true, ssh: true, helper: true, gui: true },
    quarantine: false,
    groupId: null,
    lastErrorCode: null,
  }
  const api = {
    diagnose: jest
      .fn()
      .mockResolvedValue({ contractVersion: 1, enabled: true, resources: [resource] }),
    bind: jest.fn().mockResolvedValue(binding),
    renew: jest.fn().mockResolvedValue(undefined),
    unbind: jest.fn().mockResolvedValue(undefined),
  } as unknown as LumeClient
  deps.getLumeClient = jest.fn(() => api)
  deps.getConnection.mockResolvedValue({
    ...runningConnection(),
    provider: "lume",
    driver: "cua-driver",
    config: { provider: "lume", vmName: "owned", contractVersion: 1, ...binding },
    capabilities: defaultSandboxCapabilities("lume", "cua-driver"),
  } as SandboxConnectionRow)
  const runtime = new SandboxSessionRuntime(deps)
  try {
    await runtime.bindSession({
      sessionId: "session",
      binding: { shellTier: "cua-desktop", computerTarget: "bound", connectionId: "connection-1" },
      policy: { network: "on" },
      confine: null,
      sandboxEnabled: true,
      computerUseEnabled: true,
      workspaceRoot: "/workspace",
    })
    await jest.advanceTimersByTimeAsync(5_000)
    expect(api.renew).toHaveBeenCalledWith(binding)
    jest.mocked(api.renew).mockRejectedValueOnce(new Error("lume_binding_expired"))
    await jest.advanceTimersByTimeAsync(5_000)
    expect(runtime.activeRefForSession("session")).toBeUndefined()
    expect(api.unbind).toHaveBeenCalledWith(binding)
    await jest.advanceTimersByTimeAsync(20_000)
    expect(api.renew).toHaveBeenCalledTimes(2)
  } finally {
    runtime.__resetForTesting()
    jest.useRealTimers()
  }
})

test("Lume freezes one native binding for GUI, shell and typed files and releases it", async () => {
  const deps = createDeps()
  const binding = {
    resourceId: "r",
    generation: 1,
    bootEpoch: "boot",
    bindingId: "native-binding",
    sessionId: "session",
  }
  const api = {
    diagnose: jest.fn().mockResolvedValue({
      enabled: true,
      resources: [
        {
          ...binding,
          connectionId: "connection-1",
          vmName: "owned",
          state: "running",
          memoryMb: 8192,
          readiness: { vm: true, ssh: true, helper: true, gui: true },
          quarantine: false,
        },
      ],
    }),
    bind: jest.fn().mockResolvedValue(binding),
    unbind: jest.fn().mockResolvedValue(undefined),
    renew: jest.fn().mockResolvedValue(undefined),
    execute: jest.fn().mockResolvedValue({
      exitCode: 0,
      stdout: "guest",
      stderr: "",
      durationMs: 2,
      timedOut: false,
    }),
    file: jest.fn().mockResolvedValue({ result: { hash: "hash" }, dataBase64: btoa("guest-file") }),
  } as unknown as LumeClient
  deps.getLumeClient = jest.fn(() => api)
  const row = {
    ...runningConnection(),
    provider: "lume",
    driver: "cua-driver",
    config: { provider: "lume", vmName: "owned", contractVersion: 1, ...binding },
    capabilities: defaultSandboxCapabilities("lume", "cua-driver"),
  } as SandboxConnectionRow
  deps.getConnection.mockResolvedValue(row)
  const runtime = new SandboxSessionRuntime(deps)
  const ref = await runtime.bindSession({
    sessionId: "session",
    binding: { shellTier: "cua-desktop", computerTarget: "bound", connectionId: row.id },
    policy: { network: "on" },
    confine: null,
    sandboxEnabled: true,
    computerUseEnabled: true,
    workspaceRoot: "/workspace",
  })
  expect(api.bind).toHaveBeenCalledWith(
    { resourceId: "r", generation: 1, bootEpoch: "boot" },
    "session",
    expect.objectContaining({ workspaceRoot: "/workspace", groupId: "session" })
  )
  deps.getConnection.mockResolvedValue({
    ...row,
    config: { ...row.config, resourceId: "replacement" },
  } as SandboxConnectionRow)
  expect((await runtime.decorateComputerUseContext(ref, {})).sandboxConnectionId).toBe(
    "lume-binding:native-binding"
  )
  await runtime.executeSandbox(ref, { ...payload, request: { ...payload.request, network: "on" } })
  expect(api.execute).toHaveBeenCalledWith(
    binding,
    expect.objectContaining({ cwd: "." }),
    undefined
  )
  expect(await runtime.fileOperation(ref, { kind: "read", path: "/workspace/x" })).toEqual({
    hash: "hash",
    content: "guest-file",
  })
  expect(api.file).toHaveBeenCalledWith(binding, { kind: "read", path: "x" }, "", undefined)
  const signal = new AbortController().signal
  await runtime.fileOperation(ref, { kind: "read", path: "/workspace/x" }, { signal })
  expect(api.file).toHaveBeenLastCalledWith(binding, { kind: "read", path: "x" }, "", signal)
  await runtime.executeSandbox(
    ref,
    { ...payload, request: { ...payload.request, network: "on" } },
    { signal }
  )
  expect(api.execute).toHaveBeenLastCalledWith(
    binding,
    expect.objectContaining({ cwd: "." }),
    signal
  )
  jest.mocked(api.diagnose).mockResolvedValue({
    contractVersion: 1,
    lumeVersion: "0.6.1",
    platformSupported: true,
    enabled: true,
    resources: [
      {
        ...binding,
        bootEpoch: "new-boot",
        connectionId: row.id,
        vmName: "owned",
        state: "running",
        memoryMb: 8192,
        readiness: { vm: true, ssh: true, helper: true, gui: true },
        quarantine: false,
        groupId: "session",
        lastErrorCode: null,
      },
    ],
  })
  jest
    .mocked(api.bind)
    .mockResolvedValue({ ...binding, bootEpoch: "new-boot", bindingId: "new-binding" })
  deps.makeRef.mockReturnValue("sandbox-runtime:new-generation")
  const rebound = await runtime.bindSession({
    sessionId: "session",
    binding: { shellTier: "cua-desktop", computerTarget: "bound", connectionId: row.id },
    policy: { network: "on" },
    confine: null,
    sandboxEnabled: true,
    computerUseEnabled: true,
    workspaceRoot: "/workspace",
  })
  expect(rebound).not.toBe(ref)
  await expect(runtime.fileOperation(ref, { kind: "read", path: "/workspace/x" })).rejects.toThrow()
  expect((await runtime.decorateComputerUseContext(rebound, {})).sandboxConnectionId).toBe(
    "lume-binding:new-binding"
  )
  jest.mocked(api.execute).mockResolvedValueOnce({
    exitCode: 0,
    stdout: "one-shot",
    stderr: "",
    durationMs: 2,
    timedOut: false,
    stdoutTruncated: false,
    stderrTruncated: false,
    vmStopped: true,
  })
  await runtime.executeSandbox(rebound, {
    ...payload,
    request: { ...payload.request, network: "on" },
  })
  await expect(
    runtime.fileOperation(rebound, { kind: "read", path: "/workspace/x" })
  ).rejects.toThrow()
  await runtime.releaseSession("session")
  expect(api.unbind).toHaveBeenCalledWith(binding)
  expect(deps.executeOsSandbox).not.toHaveBeenCalled()
})

function createDeps(): jest.Mocked<SandboxSessionRuntimeDeps> {
  return {
    getConnection: jest.fn(),
    getMicrovmAdapter: jest.fn(() => null),
    getContainerAdapter: jest.fn(() => null),
    executeOsSandbox: jest.fn(async (_payload: MicrovmExecPayload) => ({
      exit_code: 0,
      stdout: "/workspace\n",
      stderr: "",
      duration: 1,
      timed_out: false,
    })),
    makeRef: jest.fn(() => "sandbox-runtime:test-ref"),
    recordAudit: jest.fn(async () => undefined),
  }
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function runningConnection(
  capabilities = defaultSandboxCapabilities("docker", "computer-server")
): SandboxConnectionRow {
  return {
    id: "connection-1",
    name: "Desktop",
    provider: "docker",
    driver: "computer-server",
    config: {
      provider: "docker",
      image: "example/cua:latest",
      host: "127.0.0.1",
      port: 49152,
    },
    state: "running",
    capabilities,
    lastHealthStatus: "ok",
    createdAt: 1,
    updatedAt: 1,
  }
}

describe("SandboxSessionRuntime", () => {
  it("limits a preview to its live local placement, workspace and network ceiling", async () => {
    const deps = createDeps()
    deps.makeRef
      .mockReturnValueOnce("first")
      .mockReturnValueOnce("second")
      .mockReturnValueOnce("third")
    const runtime = new SandboxSessionRuntime(deps)
    const local = {
      sessionId: "preview",
      binding: { shellTier: "os", computerTarget: "local" } as const,
      policy: { network: "off" } as const,
      confine: null,
      sandboxEnabled: true,
      computerUseEnabled: false,
      workspaceRoot: "/work",
    }
    const first = await runtime.bindSession(local)
    expect(runtime.localPreviewRoot("preview", first)).toBe("/work")
    expect(runtime.localPreviewRoot("other", first)).toBeUndefined()
    expect(runtime.localPreviewRoot("preview", first, "example.org")).toBeUndefined()
    const second = await runtime.bindSession({
      ...local,
      policy: { network: "allowlist", networkAllowlist: ["example.org"] },
    })
    expect(runtime.localPreviewRoot("preview", first)).toBeUndefined()
    expect(runtime.localPreviewRoot("preview", second, "example.org")).toBe("/work")
    expect(runtime.localPreviewRoot("preview", second, "other.net")).toBeUndefined()
    const unplaced = runtime.bindUnplacedSession(
      { ...local, binding: { shellTier: "container", computerTarget: "local" } },
      new Error("unavailable")
    )
    expect(runtime.localPreviewRoot("preview", unplaced)).toBeUndefined()
  })
  it("never lends the desktop file OCR reader to a sandbox", async () => {
    const deps = createDeps()
    deps.makeRef.mockReturnValueOnce("ocr:desktop").mockReturnValueOnce("ocr:sandbox")
    const runtime = new SandboxSessionRuntime(deps)
    const local = {
      sessionId: "ocr",
      binding: { shellTier: "os", computerTarget: "local" } as const,
      policy: null,
      confine: null,
      computerUseEnabled: true,
      workspaceRoot: "/project",
    }
    const open = await runtime.bindSession({ ...local, sandboxEnabled: false })
    expect(runtime.desktopFileOcrRoot(open)).toBe("/project")
    const isolated = await runtime.bindSession({ ...local, sandboxEnabled: true })
    expect(runtime.desktopFileOcrRoot(isolated)).toBeNull()
  })

  it.each([
    [false, 30],
    [true, 30],
    [false, 0],
  ] as const)(
    "executes in the bound Docker desktop with a seconds-based budget (failure=%s)",
    async (fail, timeout) => {
      const deps = createDeps()
      const row = runningConnection()
      row.config = {
        ...row.config,
        provider: "docker",
        image: "cua",
        host: "127.0.0.1",
        port: 1,
        networkMode: "none",
        workspaceMount: { hostPath: "/workspace", containerPath: "/workspace" },
      }
      deps.getConnection.mockResolvedValue(row)
      const runtime = new SandboxSessionRuntime(deps)
      const ref = await runtime.bindSession({
        sessionId: "docker-exec",
        binding: { shellTier: "cua-desktop", computerTarget: "bound", connectionId: row.id },
        policy: null,
        confine: null,
        sandboxEnabled: true,
        computerUseEnabled: true,
      })
      const call = jest.mocked(transport.call)
      if (fail) call.mockRejectedValueOnce(new Error("daemon offline"))
      else
        call.mockResolvedValueOnce({
          exitCode: 0,
          stdout: "container",
          stderr: "",
          durationMs: 4,
          timedOut: false,
          stdoutTruncated: true,
          stderrTruncated: true,
        })
      const result = runtime.executeSandbox(ref, {
        ...payload,
        command: { ...payload.command, timeout },
      })
      if (fail) await expect(result).rejects.toThrow("daemon offline")
      else
        await expect(result).resolves.toMatchObject({
          stdout: "container",
          stdout_truncated: true,
          stderr_truncated: true,
        })
      expect(call).toHaveBeenCalledWith(
        "cua_sandbox_exec",
        expect.objectContaining({
          connectionId: row.id,
          timeoutMs: timeout === 0 ? undefined : 30_000,
        })
      )
      expect(deps.recordAudit).toHaveBeenCalledWith(
        expect.objectContaining({ processName: "cua-desktop:docker" })
      )
      expect(deps.executeOsSandbox).not.toHaveBeenCalled()
    }
  )

  it("retains failed preparation cleanup for retry without blocking other sessions", async () => {
    const deps = createDeps()
    let serial = 0
    deps.makeRef.mockImplementation(() => `sandbox-runtime:${++serial}`)
    const entered = deferred()
    const finish = deferred()
    const adapter = {
      preflight: jest.fn(async (_ref: string, root?: string) => {
        if (root === "/failed") {
          entered.resolve()
          await finish.promise
          throw new Error("preparation failed")
        }
      }),
      execute: jest.fn(),
      release: jest
        .fn<Promise<void>, [string]>()
        .mockRejectedValueOnce(new Error("close failed"))
        .mockResolvedValue(undefined),
    }
    deps.getMicrovmAdapter.mockReturnValue(adapter)
    const runtime = new SandboxSessionRuntime(deps)
    const input = {
      sessionId: "failed",
      binding: { shellTier: "microvm", computerTarget: "local" } as const,
      policy: null,
      confine: null,
      sandboxEnabled: true,
      computerUseEnabled: false,
      workspaceRoot: "/failed",
    }
    const failed = runtime.bindSession(input).catch((error: unknown) => error)
    await entered.promise
    const healthy = await runtime.bindSession({
      ...input,
      sessionId: "healthy",
      workspaceRoot: "/healthy",
    })
    expect(runtime.activeRefForSession("healthy")).toBe(healthy)
    finish.resolve()
    expect(await failed).toMatchObject({ message: "preparation failed" })
    await runtime.releaseSession("failed")
    expect(adapter.release.mock.calls).toEqual([["sandbox-runtime:1"], ["sandbox-runtime:1"]])
    expect(runtime.activeRefForSession("healthy")).toBe(healthy)
    await runtime.releaseSession("healthy")
  })

  it.each([false, true])(
    "keeps the newer binding when older preparation finishes late (failure=%s)",
    async (fail) => {
      const deps = createDeps()
      let serial = 0
      deps.makeRef.mockImplementation(() => `sandbox-runtime:${++serial}`)
      const entered = deferred()
      const finish = deferred()
      const adapter = {
        preflight: jest.fn(async (_ref: string, root?: string) => {
          if (root === "/old") {
            entered.resolve()
            await finish.promise
            if (fail) throw new Error("old provider failed")
          }
        }),
        execute: jest.fn(),
        release: jest.fn(async () => undefined),
      }
      deps.getMicrovmAdapter.mockReturnValue(adapter)
      const runtime = new SandboxSessionRuntime(deps)
      const input = {
        sessionId: "changing",
        binding: { shellTier: "microvm", computerTarget: "local" } as const,
        policy: null,
        confine: null,
        sandboxEnabled: true,
        computerUseEnabled: false,
        workspaceRoot: "/old",
      }
      const old = runtime.bindSession(input).catch((error: unknown) => error)
      await entered.promise
      const current = await runtime.bindSession({ ...input, workspaceRoot: "/new" })
      finish.resolve()
      const error = await old
      expect(error).toMatchObject({ code: "runtime-released" })
      const fallback = runtime.bindUnplacedSession(input, error)
      expect(runtime.activeRefForSession("changing")).toBe(current)
      await expect(runtime.executeSandbox(fallback, payload)).rejects.toMatchObject({
        code: "runtime-released",
      })
      expect(adapter.release).toHaveBeenCalledWith("sandbox-runtime:1")
      await runtime.releaseSession("changing")
      expect(adapter.release).toHaveBeenCalledTimes(2)
    }
  )

  it("waits for an in-flight bind to clean up without resurrecting a released session", async () => {
    const deps = createDeps()
    const entered = deferred()
    const finish = deferred()
    const adapter = {
      preflight: jest.fn(async () => {
        entered.resolve()
        await finish.promise
      }),
      execute: jest.fn(),
      release: jest.fn(async () => undefined),
    }
    deps.getMicrovmAdapter.mockReturnValue(adapter)
    const runtime = new SandboxSessionRuntime(deps)
    const binding = runtime.bindSession({
      sessionId: "closing",
      binding: { shellTier: "microvm", computerTarget: "local" },
      policy: null,
      confine: null,
      sandboxEnabled: true,
      computerUseEnabled: false,
      workspaceRoot: "/workspace",
    })
    const settled = binding.then(
      () => "bound",
      (error: unknown) => error
    )
    await entered.promise
    let released = false
    const closing = runtime.releaseSession("closing").then(() => {
      released = true
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(released).toBe(false)
    finish.resolve()
    await closing
    expect(await settled).toMatchObject({ code: "runtime-released" })
    expect(runtime.activeRefForSession("closing")).toBeUndefined()
    expect(adapter.release).toHaveBeenCalledWith("sandbox-runtime:test-ref")
  })

  it("shares one preparation for simultaneous identical microVM binds", async () => {
    const deps = createDeps()
    let serial = 0
    deps.makeRef.mockImplementation(() => `sandbox-runtime:${++serial}`)
    let finish!: () => void
    const gate = new Promise<void>((resolve) => {
      finish = resolve
    })
    const adapter = { preflight: jest.fn(() => gate), execute: jest.fn(), release: jest.fn() }
    deps.getMicrovmAdapter.mockReturnValue(adapter)
    const runtime = new SandboxSessionRuntime(deps)
    const input = {
      sessionId: "parallel",
      binding: { shellTier: "microvm", computerTarget: "local" } as const,
      policy: null,
      confine: null,
      sandboxEnabled: true,
      computerUseEnabled: false,
      workspaceRoot: "/workspace",
    }
    const first = runtime.bindSession(input)
    const second = runtime.bindSession(input)
    finish()
    const refs = await Promise.all([first, second])
    expect(refs[0]).toBe(refs[1])
    expect(adapter.preflight).toHaveBeenCalledTimes(1)
    expect(adapter.release).not.toHaveBeenCalled()
  })

  afterEach(() => {
    __resetMicrovmBridgeForTesting()
    jest.mocked(transport.call).mockReset()
  })

  it("reuses the default OS/local binding without touching remote connections", async () => {
    const deps = createDeps()
    const runtime = new SandboxSessionRuntime(deps)
    const input = {
      sessionId: "session-1",
      binding: { shellTier: "os", computerTarget: "local" } as const,
      policy: null as SandboxResourcePolicy | null,
      confine: null,
      sandboxEnabled: true,
      computerUseEnabled: false,
      workspaceRoot: "/workspace",
    }

    const first = await runtime.bindSession(input)
    const second = await runtime.bindSession(input)
    const result = await runtime.executeSandbox(first, payload)

    expect(second).toBe(first)
    expect(deps.getConnection).not.toHaveBeenCalled()
    expect(deps.executeOsSandbox).toHaveBeenCalledTimes(1)
    expect(result.stdout).toBe("/workspace\n")
  })

  it("serves callers with no send envelope on the host OS tier", async () => {
    const deps = createDeps()
    const runtime = new SandboxSessionRuntime(deps)

    // Workflow nodes, plan steps, External Bridge orchestration and the CLI
    // rail have no send to carry a ref. They must keep working, on the host,
    // which is exactly where they ran before the runtime existed.
    await expect(runtime.executeSandbox(HOST_FALLBACK_RUNTIME_REF, payload)).resolves.toMatchObject(
      { exit_code: 0 }
    )
    await expect(
      runtime.decorateComputerUseContext(HOST_FALLBACK_RUNTIME_REF, { surface: "computerUse" })
    ).resolves.toEqual({ surface: "computerUse" })
    expect(deps.getConnection).not.toHaveBeenCalled()

    // …and no session release can strand it.
    await runtime.releaseSession("session-1")
    await expect(runtime.executeSandbox(HOST_FALLBACK_RUNTIME_REF, payload)).resolves.toMatchObject(
      { exit_code: 0 }
    )
  })

  it("decorates bound Computer Use with the live connection and frozen confinement", async () => {
    const deps = createDeps()
    deps.getConnection.mockResolvedValue(runningConnection())
    const runtime = new SandboxSessionRuntime(deps)
    const ref = await runtime.bindSession({
      sessionId: "session-1",
      binding: {
        shellTier: "os",
        computerTarget: "bound",
        connectionId: "connection-1",
      },
      policy: null,
      confine: { writable: ["/workspace"], network: "off" },
      sandboxEnabled: true,
      computerUseEnabled: true,
      workspaceRoot: "/workspace",
    })

    const context = await runtime.decorateComputerUseContext(ref, {
      surface: "computerUse",
      pluginId: "computer-use",
    })

    expect(deps.getConnection).toHaveBeenCalledTimes(2)
    expect(context).toMatchObject({
      surface: "computerUse",
      sandboxConnectionId: "connection-1",
      sandboxConfine: { writable: ["/workspace"], network: "off" },
    })
  })

  it("keeps bound GUI confinement when sandboxed shell tools are disabled", async () => {
    const deps = createDeps()
    deps.getConnection.mockResolvedValue(runningConnection())
    const runtime = new SandboxSessionRuntime(deps)
    const ref = await runtime.bindSession({
      sessionId: "session-1",
      binding: {
        shellTier: "os",
        computerTarget: "bound",
        connectionId: "connection-1",
      },
      policy: null,
      confine: { writable: ["/workspace"], network: "off" },
      sandboxEnabled: false,
      computerUseEnabled: true,
      workspaceRoot: "/workspace",
    })

    await expect(runtime.decorateComputerUseContext(ref, {})).resolves.toMatchObject({
      sandboxConnectionId: "connection-1",
      sandboxConfine: { writable: ["/workspace"], network: "off" },
    })
  })

  it("fails closed for invalid or missing explicit bindings", async () => {
    const deps = createDeps()
    const runtime = new SandboxSessionRuntime(deps)
    const base = {
      sessionId: "session-1",
      policy: null,
      confine: null,
      sandboxEnabled: true,
      computerUseEnabled: true,
      workspaceRoot: "/workspace",
    }

    await expect(
      runtime.bindSession({
        ...base,
        binding: { shellTier: "os", computerTarget: "bound" },
      })
    ).rejects.toMatchObject({ code: "invalid-binding" })

    await expect(
      runtime.bindSession({
        ...base,
        binding: {
          shellTier: "os",
          computerTarget: "bound",
          connectionId: "missing",
        },
      })
    ).rejects.toMatchObject({ code: "target-not-found" })
    expect(deps.executeOsSandbox).not.toHaveBeenCalled()
  })

  it("enforces surface enablement and keeps local Computer Use local", async () => {
    const deps = createDeps()
    const runtime = new SandboxSessionRuntime(deps)
    const disabledRef = await runtime.bindSession({
      sessionId: "disabled",
      binding: { shellTier: "os", computerTarget: "local" },
      policy: null,
      confine: null,
      sandboxEnabled: false,
      computerUseEnabled: false,
    })

    await expect(runtime.executeSandbox(disabledRef, payload)).rejects.toMatchObject({
      code: "surface-disabled",
    })
    await expect(runtime.decorateComputerUseContext(disabledRef, {})).rejects.toMatchObject({
      code: "surface-disabled",
    })

    const localRef = await runtime.bindSession({
      sessionId: "local-gui",
      binding: { shellTier: "os", computerTarget: "local" },
      policy: null,
      confine: null,
      sandboxEnabled: false,
      computerUseEnabled: true,
    })
    await expect(
      runtime.decorateComputerUseContext(localRef, { pluginId: "computer-use" })
    ).resolves.toEqual({
      pluginId: "computer-use",
    })
    expect(deps.getConnection).not.toHaveBeenCalled()
  })

  it("attests only the current generation of a placed microVM tier (ADR-0224 A7)", async () => {
    const deps = createDeps()
    let refs = 0
    deps.makeRef.mockImplementation(() => `sandbox-runtime:ref-${++refs}`)
    const runtime = new SandboxSessionRuntime(deps)
    const adapter = { preflight: jest.fn(async () => undefined), execute: jest.fn() }
    deps.getMicrovmAdapter.mockReturnValue(adapter)
    const input = {
      sessionId: "attested",
      binding: { shellTier: "microvm", computerTarget: "local" } as const,
      policy: null,
      confine: null,
      sandboxEnabled: true,
      computerUseEnabled: false,
      workspaceRoot: "/workspace",
    }
    const ref = await runtime.bindSession(input)
    expect(runtime.attest(ref, 42)).toEqual({ schemaVersion: 1, tier: "microvm", verifiedAt: 42 })

    // A newer generation supersedes it; the old ref attests nothing.
    const next = await runtime.bindSession({ ...input, workspaceRoot: "/workspace/b" })
    expect(runtime.attest(ref)).toBeNull()
    expect(runtime.attest(next)).not.toBeNull()

    // A placement that could not be established never attests.
    const unplaced = runtime.bindUnplacedSession(
      { ...input, sessionId: "unplaced" },
      new Error("no workspace")
    )
    expect(runtime.attest(unplaced)).toBeNull()

    // The host OS tier and a disabled sandbox are this machine.
    const os = await runtime.bindSession({
      ...input,
      sessionId: "os",
      binding: { shellTier: "os", computerTarget: "local" } as const,
    })
    expect(runtime.attest(os)).toBeNull()
    expect(runtime.attest(undefined)).toBeNull()
    expect(runtime.attest("unknown-ref")).toBeNull()
  })

  it("rejects new microVM binds after unregister while bound owners keep their adapter", async () => {
    const deps = createDeps()
    const runtime = new SandboxSessionRuntime(deps)
    const input = {
      sessionId: "microvm",
      binding: { shellTier: "microvm", computerTarget: "local" } as const,
      policy: null,
      confine: null,
      sandboxEnabled: true,
      computerUseEnabled: false,
      workspaceRoot: "/workspace",
    }

    await expect(runtime.bindSession(input)).rejects.toMatchObject({ code: "microvm-unavailable" })

    const adapter = {
      preflight: jest.fn(async () => undefined),
      execute: jest.fn(),
    }
    deps.getMicrovmAdapter.mockReturnValue(adapter)
    const ref = await runtime.bindSession(input)
    expect(adapter.preflight).toHaveBeenCalledWith(ref, "/workspace", "microvm")
    deps.getMicrovmAdapter.mockReturnValue(null)
    adapter.execute.mockResolvedValue({
      exit_code: 0,
      stdout: "remote",
      stderr: "",
      duration: 1,
      timed_out: false,
    })
    await expect(runtime.executeSandbox(ref, payload)).resolves.toMatchObject({ stdout: "remote" })
    await expect(runtime.bindSession({ ...input, sessionId: "new-owner" })).rejects.toMatchObject({
      code: "microvm-unavailable",
    })
    expect(deps.executeOsSandbox).not.toHaveBeenCalled()
    expect(deps.recordAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        surface: "sandbox",
        processName: "microvm:e2b",
        decision: "allow",
        reason:
          "tier=microvm;provider=e2b;termination=completed;requested_timeout_seconds=30;timeout=false;stdout_truncated=false;stderr_truncated=false;exit_code=0",
      })
    )
  })

  it("audits microVM provider failures without changing the thrown error", async () => {
    const deps = createDeps()
    const failure = new Error("provider disconnected")
    const adapter = {
      preflight: jest.fn(async () => undefined),
      execute: jest.fn(async () => {
        throw failure
      }),
    }
    deps.getMicrovmAdapter.mockReturnValue(adapter)
    const runtime = new SandboxSessionRuntime(deps)
    const ref = await runtime.bindSession({
      sessionId: "microvm-failure",
      binding: { shellTier: "microvm", computerTarget: "local" },
      policy: null,
      confine: null,
      sandboxEnabled: true,
      computerUseEnabled: false,
      workspaceRoot: "/workspace",
    })

    await expect(runtime.executeSandbox(ref, payload)).rejects.toBe(failure)
    expect(deps.recordAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        decision: "deny",
        error: "provider disconnected",
        reason: expect.stringContaining("termination=provider_error"),
      })
    )
  })

  it("enforces frozen confinement and workspace read roots at clamp and execution boundaries", async () => {
    const deps = createDeps()
    const runtime = new SandboxSessionRuntime(deps)
    const readable = ["/reference"]
    const ref = await runtime.bindSession({
      sessionId: "read-ceiling",
      binding: { shellTier: "os", computerTarget: "local" },
      policy: null,
      confine: { readable, writable: ["/scratch"] },
      workspaceRoot: "/workspace",
      sandboxEnabled: true,
      computerUseEnabled: false,
    })
    readable[0] = "/mutated"
    expect(runtime.writableRootsFor(ref)).toBeUndefined()
    expect(
      runtime.clampRequest(ref, {
        ...payload.request,
        readable: ["/"],
        cwd: "/workspace/sub",
      }).readable
    ).toEqual(["/reference", "/scratch", "/workspace"])
    // SC01: an attacker-controlled cwd outside configured read roots must be refused,
    // never appended to the read ceiling.
    expect(() =>
      runtime.clampRequest(ref, {
        ...payload.request,
        readable: ["/"],
        cwd: "/call",
      })
    ).toThrow(/configured readable roots/)
    await expect(
      runtime.executeSandbox(ref, {
        ...payload,
        request: { ...payload.request, readable: ["/outside"] },
      })
    ).rejects.toThrow(/configured readable roots/)
    await expect(
      runtime.executeSandbox(ref, {
        ...payload,
        command: { ...payload.command, cwd: "/actual-cwd" },
        request: { ...payload.request, readable: ["/"] },
      })
    ).rejects.toThrow(/configured readable roots/)
    expect(deps.executeOsSandbox).not.toHaveBeenCalled()
    await runtime.executeSandbox(ref, {
      ...payload,
      command: { ...payload.command, cwd: "/workspace/sub" },
      request: { ...payload.request, readable: ["/"] },
    })
    expect(deps.executeOsSandbox).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({
          readable: ["/reference", "/scratch", "/workspace"],
          readableRoots: ["/reference", "/scratch", "/workspace"],
        }),
      })
    )
  })

  it("freezes policy intent and applies it to request and path checks", async () => {
    const deps = createDeps()
    const runtime = new SandboxSessionRuntime(deps)
    const writableRoots = ["/workspace"]
    const readableRoots = ["/workspace/read"]
    const networkAllowlist = ["example.com"]
    const ref = await runtime.bindSession({
      sessionId: "policy",
      binding: { shellTier: "os", computerTarget: "local" },
      policy: {
        writableRoots,
        readableRoots,
        network: "allowlist",
        networkAllowlist,
        maxCpuSeconds: 5,
        maxMemoryMb: 64,
      },
      confine: null,
      sandboxEnabled: true,
      computerUseEnabled: false,
    })
    writableRoots[0] = "/mutated"
    readableRoots[0] = "/mutated"
    networkAllowlist[0] = "mutated.example"

    const launchCeiling = runtime.writableRootsFor(ref)
    expect(launchCeiling).toEqual(["/workspace"])
    // Returning a copy prevents a launch adapter from mutating the frozen policy.
    ;(launchCeiling as string[])[0] = "/outside"
    expect(runtime.writableRootsFor(ref)).toEqual(["/workspace"])

    expect(
      runtime.clampRequest(ref, {
        ...payload.request,
        writable: ["/workspace/out"],
        maxCpuSeconds: 20,
        maxMemoryMb: 128,
        network: "on",
      })
    ).toMatchObject({
      writable: ["/workspace/out"],
      maxCpuSeconds: 5,
      maxMemoryMb: 64,
      network: "allowlist",
      networkHosts: ["example.com"],
    })
    expect(() => runtime.assertWritablePath(ref, "/workspace/out")).not.toThrow()
    expect(() => runtime.assertWritablePath(ref, "/host/out", "output")).toThrow(
      /output.*outside the configured writable roots/
    )
  })

  it("binds cua-desktop when the connection carries workspace execution", async () => {
    // The tier was withdrawn while a bound desktop could only prove GUI
    // isolation. `docker exec` runs inside the container, so a connection that
    // advertises the capability may now carry shell and file work.
    const deps = createDeps()
    deps.getConnection.mockResolvedValue(
      runningConnection({
        ...defaultSandboxCapabilities("docker", "computer-server"),
        workspaceExec: true,
      })
    )
    const runtime = new SandboxSessionRuntime(deps)

    await expect(
      runtime.bindSession({
        sessionId: "session-1",
        binding: {
          shellTier: "cua-desktop",
          computerTarget: "bound",
          connectionId: "connection-1",
        },
        policy: null,
        confine: null,
        sandboxEnabled: true,
        computerUseEnabled: true,
        workspaceRoot: "/workspace",
      })
    ).resolves.toBeDefined()
    expect(deps.getConnection).toHaveBeenCalledTimes(1)
    // Whatever happens, it must not have quietly run on this machine.
    expect(deps.executeOsSandbox).not.toHaveBeenCalled()
  })

  it("refuses cua-desktop without touching the OS sandbox when the connection cannot carry it", async () => {
    // cua-cloud and lume have no adapter at all, so the refusal is still the
    // whole answer, and it must never fall back to this host.
    const deps = createDeps()
    deps.getConnection.mockResolvedValue(
      runningConnection({
        ...defaultSandboxCapabilities("docker", "computer-server"),
        workspaceExec: false,
      })
    )
    const runtime = new SandboxSessionRuntime(deps)

    await expect(
      runtime.bindSession({
        sessionId: "session-1",
        binding: {
          shellTier: "cua-desktop",
          computerTarget: "bound",
          connectionId: "connection-1",
        },
        policy: null,
        confine: null,
        sandboxEnabled: true,
        computerUseEnabled: true,
        workspaceRoot: "/workspace",
      })
    ).rejects.toBeInstanceOf(SandboxCapabilityError)
    expect(deps.executeOsSandbox).not.toHaveBeenCalled()
  })

  it("retires the superseded generation so a tightened ceiling takes effect", async () => {
    const deps = createDeps()
    deps.makeRef
      .mockReturnValueOnce("sandbox-runtime:one")
      .mockReturnValueOnce("sandbox-runtime:two")
    const runtime = new SandboxSessionRuntime(deps)
    const base = {
      sessionId: "session-1",
      binding: { shellTier: "os", computerTarget: "local" } as const,
      confine: null,
      sandboxEnabled: true,
      computerUseEnabled: false,
      workspaceRoot: "/workspace",
    }
    const first = await runtime.bindSession({ ...base, policy: null })
    const second = await runtime.bindSession({
      ...base,
      policy: { writableRoots: ["/workspace/src"] },
    })

    expect(second).not.toBe(first)
    // The whole point of rebinding is that the NEW ceiling governs. A ref the
    // session has moved off must stop executing, or a queued call still
    // holding it keeps writing under the roots the user just narrowed away.
    await expect(runtime.executeSandbox(first, payload)).rejects.toMatchObject({
      code: "runtime-released",
    })
    expect(() => runtime.assertWritablePath(second, "/workspace/other")).toThrow(
      /outside the configured writable roots/
    )
    await expect(runtime.executeSandbox(second, payload)).resolves.toMatchObject({ exit_code: 0 })
    await runtime.releaseSession("session-1")
    await expect(runtime.executeSandbox(second, payload)).rejects.toMatchObject({
      code: "runtime-released",
    })
  })

  it("places the tools of a turn without a sandbox, and enables nothing else through it", async () => {
    const deps = createDeps()
    let minted = 0
    deps.makeRef.mockImplementation(() => `sandbox-runtime:${++minted}`)
    const runtime = new SandboxSessionRuntime(deps)
    // An isolated turn came first; its placement must not survive.
    const isolated = await runtime.bindSession({
      sessionId: "session-1",
      binding: { shellTier: "os", computerTarget: "local" },
      policy: null,
      confine: null,
      sandboxEnabled: true,
      computerUseEnabled: false,
      workspaceRoot: "/workspace",
    })
    expect(runtime.toolPlacementForSession("session-1")).toBe(isolated)

    const plain = await runtime.bindUnsandboxedSession({ sessionId: "session-1" })
    expect(plain).not.toBe(isolated)
    expect(runtime.toolPlacementForSession("session-1")).toBe(plain)
    // Nobody may read it as a sandbox the turn chose.
    expect(runtime.activeRefForSession("session-1")).toBeUndefined()
    expect(runtime.attest(plain)).toBeNull()
    await expect(runtime.executeSandbox(plain, payload)).rejects.toMatchObject({
      code: "surface-disabled",
    })
    await expect(runtime.decorateComputerUseContext(plain, {} as never)).rejects.toMatchObject({
      code: "surface-disabled",
    })
    await expect(runtime.executeSandbox(isolated, payload)).rejects.toMatchObject({
      code: "runtime-released",
    })

    // The next turn keeps it, so a call of the turn before still has one.
    const release = jest.spyOn(runtime, "releaseSession")
    await expect(runtime.bindUnsandboxedSession({ sessionId: "session-1" })).resolves.toBe(plain)
    expect(release).not.toHaveBeenCalled()
    release.mockRestore()

    // A closed conversation has none, and its tools refuse.
    await runtime.releaseSession("session-1")
    expect(runtime.toolPlacementForSession("session-1")).toBeUndefined()
  })

  it("does not re-read the connection when the binding is unchanged", async () => {
    const deps = createDeps()
    deps.makeRef.mockReturnValue("sandbox-runtime:stable")
    deps.getConnection.mockResolvedValue(runningConnection())
    const runtime = new SandboxSessionRuntime(deps)
    const input = {
      sessionId: "session-1",
      binding: {
        shellTier: "os",
        computerTarget: "bound",
        connectionId: "connection-1",
      } as const,
      policy: null,
      confine: null,
      sandboxEnabled: true,
      computerUseEnabled: true,
      workspaceRoot: "/workspace",
    }

    const first = await runtime.bindSession(input)
    expect(deps.getConnection).toHaveBeenCalledTimes(1)
    // Fifty sends with no settings change must not be fifty Dexie reads.
    for (let i = 0; i < 5; i++) expect(await runtime.bindSession(input)).toBe(first)
    expect(deps.getConnection).toHaveBeenCalledTimes(1)
  })

  it("releases the superseded E2B generation at rebind, not at session close", async () => {
    const deps = createDeps()
    deps.makeRef
      .mockReturnValueOnce("sandbox-runtime:microvm-one")
      .mockReturnValueOnce("sandbox-runtime:microvm-two")
    const adapter = {
      preflight: jest.fn(async (_ownerRef: string, _workspaceRoot?: string) => undefined),
      execute: jest.fn(async (_ownerRef: string, _payload: MicrovmExecPayload) => ({
        exit_code: 0,
        stdout: "ok",
        stderr: "",
        duration: 1,
        timed_out: false,
      })),
      release: jest.fn(async (_ownerRef: string) => undefined),
    }
    deps.getMicrovmAdapter.mockReturnValue(adapter)
    const runtime = new SandboxSessionRuntime(deps)
    const base = {
      sessionId: "session-1",
      binding: { shellTier: "microvm", computerTarget: "local" } as const,
      confine: null,
      sandboxEnabled: true,
      computerUseEnabled: false,
      workspaceRoot: "/workspace",
    }
    const first = await runtime.bindSession({ ...base, policy: null })
    const second = await runtime.bindSession({ ...base, policy: { network: "on" } })

    // Retirement is best-effort and deferred a microtask so it cannot fail the
    // bind that already succeeded; let it settle before asserting.
    await Promise.resolve()
    await Promise.resolve()
    expect(adapter.release).toHaveBeenCalledWith(first)
    await expect(runtime.executeSandbox(first, payload)).rejects.toMatchObject({
      code: "runtime-released",
    })

    await runtime.executeSandbox(second, payload)
    expect(adapter.execute.mock.calls.map(([ownerRef]) => ownerRef)).toEqual([second])
    await runtime.releaseSession("session-1")
    expect(adapter.release.mock.calls.map(([ownerRef]) => ownerRef)).toEqual([first, second])
  })

  it("surfaces provider cleanup failure and allows release to be retried", async () => {
    const deps = createDeps()
    const adapter = {
      execute: jest.fn(),
      preflight: jest.fn(async () => undefined),
      release: jest
        .fn<Promise<void>, [string]>()
        .mockRejectedValueOnce(new Error("close failed"))
        .mockResolvedValue(undefined),
    }
    deps.getMicrovmAdapter.mockReturnValue(adapter)
    const runtime = new SandboxSessionRuntime(deps)
    const ref = await runtime.bindSession({
      sessionId: "session-1",
      binding: { shellTier: "microvm", computerTarget: "local" },
      policy: null,
      confine: null,
      sandboxEnabled: true,
      computerUseEnabled: false,
      workspaceRoot: "/workspace",
    })

    await expect(runtime.releaseSession("session-1")).rejects.toThrow(/close failed/)
    await expect(runtime.executeSandbox(ref, payload)).rejects.toMatchObject({
      code: "runtime-released",
    })
    // The next bind retries the cleanup that failed instead of refusing
    // forever — a provider blip must not brick the session id permanently.
    await expect(
      runtime.bindSession({
        sessionId: "session-1",
        binding: { shellTier: "microvm", computerTarget: "local" },
        policy: null,
        confine: null,
        sandboxEnabled: true,
        computerUseEnabled: false,
        workspaceRoot: "/workspace",
      })
    ).resolves.toEqual(expect.any(String))
    expect(adapter.release).toHaveBeenCalledTimes(2)
    // The stranded generation is gone, so the retried ref is the only owner.
    await expect(runtime.releaseSession("session-1")).resolves.toBeUndefined()
    expect(adapter.release).toHaveBeenCalledTimes(3)
  })

  it("keeps a failed rebind retirement in the cleanup ledger for session release", async () => {
    const deps = createDeps()
    deps.makeRef
      .mockReturnValueOnce("sandbox-runtime:old")
      .mockReturnValueOnce("sandbox-runtime:new")
    const adapter = {
      execute: jest.fn(async () => ({
        exit_code: 0,
        stdout: "ok",
        stderr: "",
        duration: 1,
        timed_out: false,
      })),
      preflight: jest.fn(async () => undefined),
      release: jest
        .fn<Promise<void>, [string]>()
        .mockRejectedValueOnce(new Error("retire failed"))
        .mockResolvedValue(undefined),
    }
    deps.getMicrovmAdapter.mockReturnValue(adapter)
    const runtime = new SandboxSessionRuntime(deps)
    const base = {
      sessionId: "session-1",
      binding: { shellTier: "microvm", computerTarget: "local" } as const,
      confine: null,
      sandboxEnabled: true,
      computerUseEnabled: false,
      workspaceRoot: "/workspace",
    }

    await runtime.bindSession({ ...base, policy: null })
    await runtime.bindSession({ ...base, policy: { network: "on" } })
    await Promise.resolve()
    await Promise.resolve()

    await expect(runtime.releaseSession("session-1")).resolves.toBeUndefined()
    expect(adapter.release.mock.calls.map(([ownerRef]) => ownerRef)).toEqual([
      "sandbox-runtime:old",
      "sandbox-runtime:old",
      "sandbox-runtime:new",
    ])
  })

  it("keeps releasing the other generations when one provider close fails", async () => {
    const deps = createDeps()
    deps.makeRef
      .mockReturnValueOnce("sandbox-runtime:ok")
      .mockReturnValueOnce("sandbox-runtime:bad")
    let failedOnce = false
    const adapter = {
      execute: jest.fn(),
      preflight: jest.fn(async () => undefined),
      release: jest.fn<Promise<void>, [string]>(async (ownerRef) => {
        if (ownerRef !== "sandbox-runtime:bad" || failedOnce) return
        failedOnce = true
        throw new Error("close failed")
      }),
    }
    deps.getMicrovmAdapter.mockReturnValue(adapter)
    const runtime = new SandboxSessionRuntime(deps)
    const base = {
      sessionId: "session-1",
      binding: { shellTier: "microvm", computerTarget: "local" } as const,
      confine: null,
      sandboxEnabled: true,
      computerUseEnabled: false,
      workspaceRoot: "/workspace",
    }
    const healthy = await runtime.bindSession({ ...base, policy: null })
    const stuck = await runtime.bindSession({ ...base, policy: { network: "off" } })

    await expect(runtime.releaseSession("session-1")).rejects.toThrow(/close failed/)

    // `healthy` was already retired when `stuck` superseded it; `stuck` is the
    // only generation release had to reach, and it is retained for retry.
    await expect(runtime.executeSandbox(healthy, payload)).rejects.toMatchObject({
      code: "runtime-released",
    })
    await expect(runtime.executeSandbox(stuck, payload)).rejects.toMatchObject({
      code: "runtime-released",
    })
    await runtime.releaseSession("session-1")
    expect(adapter.release.mock.calls.map(([ownerRef]) => ownerRef)).toEqual([
      healthy,
      stuck,
      stuck,
    ])
  })

  describe("bindUnplacedSession — a bind that failed is never answered with the host", () => {
    const base = {
      sessionId: "session-1",
      policy: { writableRoots: ["/workspace"], network: "off" } as SandboxResourcePolicy,
      confine: null,
      sandboxEnabled: true,
      computerUseEnabled: true,
      workspaceRoot: "/workspace",
    }

    it("refuses a non-os shell tier instead of running it on this machine", async () => {
      const deps = createDeps()
      const runtime = new SandboxSessionRuntime(deps)
      const ref = runtime.bindUnplacedSession(
        { ...base, binding: { shellTier: "microvm", computerTarget: "local" } },
        new Error("no live E2B workspace")
      )

      await expect(runtime.executeSandbox(ref, payload)).rejects.toMatchObject({
        code: "placement-unavailable",
      })
      // The refusal is the point: nothing reached the host OS sandbox.
      expect(deps.executeOsSandbox).not.toHaveBeenCalled()
      expect(deps.recordAudit).toHaveBeenCalledWith(
        expect.objectContaining({
          decision: "deny",
          error: expect.stringContaining("no live E2B workspace"),
          reason: expect.stringContaining("termination=placement_unavailable"),
        })
      )
    })

    it("refuses a bound GUI target instead of driving the local desktop", async () => {
      const deps = createDeps()
      const runtime = new SandboxSessionRuntime(deps)
      const ref = runtime.bindUnplacedSession(
        {
          ...base,
          binding: { shellTier: "os", computerTarget: "bound", connectionId: "connection-1" },
        },
        new Error("connection is stopped")
      )

      await expect(runtime.decorateComputerUseContext(ref, {})).rejects.toMatchObject({
        code: "placement-unavailable",
      })
    })

    it("keeps the resolved ceiling on the host tier the session actually asked for", async () => {
      const deps = createDeps()
      const runtime = new SandboxSessionRuntime(deps)
      const ref = runtime.bindUnplacedSession(
        { ...base, binding: { shellTier: "os", computerTarget: "bound", connectionId: "c1" } },
        new Error("connection is stopped")
      )

      // `os` IS this machine by request, so shell work still runs — but it runs
      // clamped. Falling back to the unpoliced host default threw this away.
      await expect(runtime.executeSandbox(ref, payload)).resolves.toMatchObject({ exit_code: 0 })
      expect(() => runtime.assertWritablePath(ref, "/etc")).toThrow(
        /outside the configured writable roots/
      )
      expect(
        runtime.clampRequest(ref, { ...payload.request, network: "on", networkHosts: ["x"] })
      ).toMatchObject({ network: "off", networkHosts: [] })
    })

    it("lets the next send recover instead of pinning the degraded generation", async () => {
      const deps = createDeps()
      deps.makeRef
        .mockReturnValueOnce("sandbox-runtime:unplaced")
        .mockReturnValueOnce("sandbox-runtime:recovered")
      const runtime = new SandboxSessionRuntime(deps)
      const input = { ...base, binding: { shellTier: "os", computerTarget: "local" } as const }

      const degraded = runtime.bindUnplacedSession(input, new Error("transient"))
      // Same input — the fingerprint fast-path must NOT match the degraded
      // generation, or a one-off failure would never heal.
      const recovered = await runtime.bindSession(input)

      expect(recovered).not.toBe(degraded)
      await expect(runtime.executeSandbox(degraded, payload)).rejects.toMatchObject({
        code: "runtime-released",
      })
    })
  })

  it("allows a session id to bind again after successful release", async () => {
    const deps = createDeps()
    deps.makeRef
      .mockReturnValueOnce("sandbox-runtime:first")
      .mockReturnValueOnce("sandbox-runtime:rebound")
    const runtime = new SandboxSessionRuntime(deps)
    const input = {
      sessionId: "rebound-session",
      binding: { shellTier: "os", computerTarget: "local" } as const,
      policy: null,
      confine: null,
      sandboxEnabled: true,
      computerUseEnabled: false,
    }

    await runtime.bindSession(input)
    await runtime.releaseSession(input.sessionId)
    await expect(runtime.bindSession(input)).resolves.toBe("sandbox-runtime:rebound")
  })

  it("wires the default singleton to the existing OS transport and microVM registry", async () => {
    jest.mocked(transport.call).mockResolvedValue({
      exit_code: 0,
      stdout: "ok",
      stderr: "",
      duration: 1,
      timed_out: false,
    })
    const osRef = await sandboxSessionRuntime.bindSession({
      sessionId: "singleton-os",
      binding: { shellTier: "os", computerTarget: "local" },
      policy: null,
      confine: null,
      sandboxEnabled: true,
      computerUseEnabled: false,
    })
    const osPayload = {
      ...payload,
      command: { ...payload.command, stdin: "hello" },
    }

    await expect(sandboxSessionRuntime.executeSandbox(osRef, osPayload)).resolves.toMatchObject({
      stdout: "ok",
    })
    await sandboxSessionRuntime.executeSandbox(osRef, payload)
    expect(transport.call).toHaveBeenCalledWith(
      "sandbox_exec",
      expect.objectContaining({
        command: expect.objectContaining({ stdin: [104, 101, 108, 108, 111] }),
      })
    )

    const adapter = {
      preflight: jest.fn(async () => undefined),
      execute: jest.fn(async () => ({
        exit_code: 0,
        stdout: "remote",
        stderr: "",
        duration: 1,
        timed_out: false,
      })),
      release: jest.fn(async () => undefined),
    }
    setMicrovmExec(adapter)
    const microvmRef = await sandboxSessionRuntime.bindSession({
      sessionId: "singleton-microvm",
      binding: { shellTier: "microvm", computerTarget: "local" },
      policy: null,
      confine: null,
      sandboxEnabled: true,
      computerUseEnabled: false,
      workspaceRoot: "/remote/work",
    })
    await sandboxSessionRuntime.releaseSession("singleton-os")
    await sandboxSessionRuntime.releaseSession("singleton-microvm")
    expect(adapter.preflight).toHaveBeenCalledWith(microvmRef, "/remote/work", "singleton-microvm")
    expect(adapter.release).toHaveBeenCalledWith(microvmRef)
  })

  it("exposes a test reset so singleton bindings cannot leak between tests", async () => {
    const input = {
      sessionId: "leaky-session",
      binding: { shellTier: "os", computerTarget: "local" } as const,
      policy: null,
      confine: null,
      sandboxEnabled: true,
      computerUseEnabled: false,
    }
    const first = await sandboxSessionRuntime.bindSession(input)

    __resetSandboxSessionRuntimeForTesting()

    // Without the reset the fingerprint fast-path would hand back `first` and
    // the next test would silently exercise this test's record.
    expect(await sandboxSessionRuntime.bindSession(input)).not.toBe(first)
    // The host fallback survives the reset — it is not a session binding.
    jest.mocked(transport.call).mockResolvedValue({ exit_code: 0, stdout: "ok" })
    await expect(
      sandboxSessionRuntime.executeSandbox(HOST_FALLBACK_RUNTIME_REF, payload)
    ).resolves.toMatchObject({ stdout: "ok" })
    __resetSandboxSessionRuntimeForTesting()
  })
  describe("rebindWorkspaceRoot — the placement follows the cwd the turn resolved to", () => {
    const baseInput = {
      sessionId: "session-rebind",
      binding: { shellTier: "os", computerTarget: "local" } as const,
      policy: null as SandboxResourcePolicy | null,
      confine: null,
      sandboxEnabled: true,
      computerUseEnabled: false,
      workspaceRoot: "/repos/source",
    }

    it("mints a new generation when the root moved", async () => {
      const deps = createDeps()
      deps.makeRef
        .mockReturnValueOnce("sandbox-runtime:first")
        .mockReturnValueOnce("sandbox-runtime:second")
      const runtime = new SandboxSessionRuntime(deps)

      const first = await runtime.bindSession(baseInput)
      const rebound = await runtime.rebindWorkspaceRoot(first, "/bundles/alias-a")

      expect(rebound).not.toBe(first)
      expect(runtime.activeRefForSession("session-rebind")).toBe(rebound)
    })

    it("returns the same ref when the root did not move", async () => {
      const deps = createDeps()
      const runtime = new SandboxSessionRuntime(deps)
      const first = await runtime.bindSession(baseInput)
      expect(await runtime.rebindWorkspaceRoot(first, "/repos/source")).toBe(first)
    })

    it("leaves the shared host-fallback placement alone", async () => {
      const runtime = new SandboxSessionRuntime(createDeps())
      expect(await runtime.rebindWorkspaceRoot(HOST_FALLBACK_RUNTIME_REF, "/anywhere")).toBe(
        HOST_FALLBACK_RUNTIME_REF
      )
    })

    it("records an unplaced generation instead of throwing when the rebind refuses", async () => {
      const deps = createDeps()
      // The corrected root is exactly what a microVM preflight refuses on, so
      // the rebind must degrade to an unplaced record rather than throw and
      // take the send down with it.
      const preflight = jest
        .fn<Promise<void>, [string, string | undefined, string | undefined]>()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error("cannot claim /bundles/alias-b"))
      deps.getMicrovmAdapter.mockReturnValue({
        preflight,
        execute: jest.fn(),
      } as never)
      let refSeq = 0
      deps.makeRef.mockImplementation(() => `sandbox-runtime:gen-${++refSeq}`)
      const runtime = new SandboxSessionRuntime(deps)
      const first = await runtime.bindSession({
        ...baseInput,
        binding: { shellTier: "microvm", computerTarget: "local" } as const,
      })

      const rebound = await runtime.rebindWorkspaceRoot(first, "/bundles/alias-b")

      expect(preflight).toHaveBeenCalledTimes(2)
      expect(rebound).not.toBe(first)
      await expect(runtime.executeSandbox(rebound, payload)).rejects.toThrow(
        /cannot claim \/bundles\/alias-b/
      )
    })
  })
})

describe("the production OS-tier route", () => {
  // The singleton wires the module-level `executeOsSandbox`, which every other
  // test in this file replaces through injected deps. An injected-deps default
  // nobody exercises is a default nobody has run.
  const okResult = {
    exit_code: 0,
    stdout: "ok",
    stderr: "",
    duration: 0,
    timed_out: false,
  }

  afterEach(() => {
    __resetOsSandboxBridgeForTesting()
    __resetSandboxSessionRuntimeForTesting()
    jest.clearAllMocks()
  })

  it("prepares an already-bound RPC session when the CLI registers after binding", async () => {
    const ref = await sandboxSessionRuntime.bindSession({
      sessionId: "early-rpc-session",
      binding: { shellTier: "os", computerTarget: "local" },
      sandboxEnabled: true,
      computerUseEnabled: true,
      confine: null,
      policy: null,
      workspaceRoot: "/w",
    })
    const prewarm = jest.fn()
    const execute = jest.fn(async () => okResult)
    setOsSandboxExec({
      acceptsTextStdin: true,
      execute,
      prewarm,
      probe: async () => ({ confined: true, backend: "t", detail: "" }),
    })
    expect(prewarm).toHaveBeenCalledWith(ref, "/w")
    expect(execute).not.toHaveBeenCalled()
    await sandboxSessionRuntime.releaseSession("early-rpc-session")
  })

  it("warms only a successful OS placement and retires both superseded and released refs", async () => {
    const prewarm = jest.fn()
    const release = jest.fn()
    const execute = jest.fn(async () => okResult)
    setOsSandboxExec({
      acceptsTextStdin: true,
      execute,
      prewarm,
      release,
      probe: async () => ({ confined: true, backend: "t", detail: "" }),
    })
    const config = {
      sessionId: "speculation",
      binding: { shellTier: "os", computerTarget: "local" } as const,
      policy: null,
      confine: null,
      sandboxEnabled: true,
      computerUseEnabled: false,
    }
    await sandboxSessionRuntime.bindSession(config)
    await sandboxSessionRuntime.bindSession({
      ...config,
      workspaceRoot: "/w",
      sandboxEnabled: false,
    })
    expect(prewarm).not.toHaveBeenCalled()
    const first = await sandboxSessionRuntime.bindSession({ ...config, workspaceRoot: "/w" })
    expect(prewarm).toHaveBeenCalledWith(first, "/w")
    const next = await sandboxSessionRuntime.bindSession({ ...config, workspaceRoot: "/new" })
    expect(release).toHaveBeenCalledWith(first)
    expect(prewarm).toHaveBeenCalledWith(next, "/new")
    await sandboxSessionRuntime.releaseSession(config.sessionId)
    expect(release).toHaveBeenCalledWith(next)
    expect(execute).not.toHaveBeenCalled()
  })

  it("passes a bound runtime identity to the CLI outside the policy payload", async () => {
    const execute = jest.fn(
      async (
        ..._args: Parameters<NonNullable<Parameters<typeof setOsSandboxExec>[0]>["execute"]>
      ) => okResult
    )
    setOsSandboxExec({
      acceptsTextStdin: true,
      execute,
      probe: async () => ({ confined: true, backend: "t", detail: "" }),
    })
    const ref = await sandboxSessionRuntime.bindSession({
      sessionId: "worker-scope",
      binding: { shellTier: "os", computerTarget: "local" },
      policy: null,
      confine: null,
      sandboxEnabled: true,
      computerUseEnabled: false,
      workspaceRoot: "/workspace",
    })
    await sandboxSessionRuntime.executeSandbox(ref, payload)
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ tool: payload.tool }),
      undefined,
      ref
    )
  })

  it("prefers a registered host executor over the Tauri transport", async () => {
    const execute = jest.fn(
      async (
        ..._args: Parameters<NonNullable<Parameters<typeof setOsSandboxExec>[0]>["execute"]>
      ) => okResult
    )
    setOsSandboxExec({ execute, probe: async () => ({ confined: true, backend: "t", detail: "" }) })
    await expect(
      sandboxSessionRuntime.executeSandbox(HOST_FALLBACK_RUNTIME_REF, payload)
    ).resolves.toMatchObject({ stdout: "ok" })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(transport.call).not.toHaveBeenCalled()
  })

  it("preserves original text and per-call progress when the host supports them", async () => {
    const execute = jest.fn(
      async (
        ..._args: Parameters<NonNullable<Parameters<typeof setOsSandboxExec>[0]>["execute"]>
      ) => okResult
    )
    setOsSandboxExec({
      acceptsTextStdin: true,
      execute,
      probe: async () => ({ confined: true, backend: "t", detail: "" }),
    })
    const onFirstOutput = jest.fn()
    const request = { ...payload, command: { ...payload.command, stdin: "abc界" } }
    await sandboxSessionRuntime.executeSandbox(HOST_FALLBACK_RUNTIME_REF, request, {
      onFirstOutput,
    })
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ command: request.command }),
      onFirstOutput
    )
  })

  it("encodes stdin as bytes for hosts without text support", async () => {
    // Legacy executors still require the original IPC byte array.
    const execute = jest.fn(
      async (
        ..._args: Parameters<NonNullable<Parameters<typeof setOsSandboxExec>[0]>["execute"]>
      ) => okResult
    )
    setOsSandboxExec({ execute, probe: async () => ({ confined: true, backend: "t", detail: "" }) })
    await sandboxSessionRuntime.executeSandbox(HOST_FALLBACK_RUNTIME_REF, {
      ...payload,
      command: { ...payload.command, stdin: "hi" },
    })
    expect(execute.mock.calls[0]?.[0]).toMatchObject({
      command: expect.objectContaining({ stdin: [104, 105] }),
    })
  })

  it("falls back to the Tauri transport when no executor is registered", async () => {
    ;(transport.call as jest.Mock).mockResolvedValueOnce(okResult)
    await expect(
      sandboxSessionRuntime.executeSandbox(HOST_FALLBACK_RUNTIME_REF, payload)
    ).resolves.toMatchObject({ stdout: "ok" })
    expect(transport.call).toHaveBeenCalledWith("sandbox_exec", expect.any(Object))
  })

  it("names the missing backend when neither route exists", async () => {
    // The sandboxed tools are offered wherever a backend COULD exist, because a
    // manifest states a static fact and this one is a runtime fact. A host with
    // neither must refuse in words a reader can act on, not with the
    // transport's `tauri-only command from web mode`.
    ;(transport.call as jest.Mock).mockRejectedValueOnce(
      new Error("tauri-only command from web mode: sandbox_exec")
    )
    await expect(
      sandboxSessionRuntime.executeSandbox(HOST_FALLBACK_RUNTIME_REF, payload)
    ).rejects.toMatchObject({
      code: "placement-unavailable",
      message: expect.stringContaining("no OS sandbox backend"),
    })
  })

  it("keeps the underlying transport error in the refusal", async () => {
    ;(transport.call as jest.Mock).mockRejectedValueOnce(new Error("boom"))
    await expect(
      sandboxSessionRuntime.executeSandbox(HOST_FALLBACK_RUNTIME_REF, payload)
    ).rejects.toThrow(/boom/)
  })
})

describe("OS-tier audit", () => {
  // On the desktop the Rust command records the row. A host running the tier
  // itself never reaches that code, so before this a CLI session executed
  // confined commands and left no trace while the desktop recorded every one.
  const okResult = {
    exit_code: 0,
    stdout: "",
    stderr: "",
    duration: 2,
    timed_out: false,
  }

  afterEach(() => {
    __resetOsSandboxBridgeForTesting()
  })

  function runtimeWithAudit() {
    const deps = createDeps()
    const rows: Array<Record<string, unknown>> = []
    deps.recordAudit = jest.fn(async (row) => {
      rows.push(row as unknown as Record<string, unknown>)
    })
    return { runtime: new SandboxSessionRuntime(deps), deps, rows }
  }

  it("records nothing when the desktop's Rust command owns the row", async () => {
    const { runtime, rows } = runtimeWithAudit()
    await runtime.executeSandbox(HOST_FALLBACK_RUNTIME_REF, payload)
    expect(rows).toEqual([])
  })

  it("records an allow row when a host executor ran the call", async () => {
    const { runtime, deps, rows } = runtimeWithAudit()
    deps.executeOsSandbox.mockResolvedValueOnce(okResult)
    setOsSandboxExec({
      execute: async () => okResult,
      probe: async () => ({ confined: true, backend: "t", detail: "" }),
    })
    await runtime.executeSandbox(HOST_FALLBACK_RUNTIME_REF, payload)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      surface: "sandbox",
      pluginId: "cognia-sandboxed-tools",
      command: "sandbox_bash",
      processName: "os:cognia-sandbox-exec",
      decision: "allow",
    })
    expect(String(rows[0]!.reason)).toContain("tier=os")
    expect(String(rows[0]!.reason)).toContain("termination=completed")
  })

  it("records a deny row carrying the refusal, and still throws", async () => {
    const { runtime, deps, rows } = runtimeWithAudit()
    deps.executeOsSandbox.mockRejectedValueOnce(new Error("invalid policy: no writable dir"))
    setOsSandboxExec({
      execute: async () => okResult,
      probe: async () => ({ confined: true, backend: "t", detail: "" }),
    })
    await expect(runtime.executeSandbox(HOST_FALLBACK_RUNTIME_REF, payload)).rejects.toThrow(
      "invalid policy"
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ decision: "deny", error: "invalid policy: no writable dir" })
  })

  it("marks a non-zero exit as allowed-but-failed rather than denied", async () => {
    // The sandbox permitted the call. The command failed. Collapsing those two
    // into one verdict would make the audit useless for either question.
    const { runtime, deps, rows } = runtimeWithAudit()
    deps.executeOsSandbox.mockResolvedValueOnce({ ...okResult, exit_code: 3 })
    setOsSandboxExec({
      execute: async () => okResult,
      probe: async () => ({ confined: true, backend: "t", detail: "" }),
    })
    await runtime.executeSandbox(HOST_FALLBACK_RUNTIME_REF, payload)
    expect(rows[0]).toMatchObject({ decision: "allow" })
    expect(String(rows[0]!.reason)).toContain("termination=exit_nonzero")
  })

  it("does not let an audit-persist failure take the tool call down", async () => {
    const { runtime, deps, rows } = runtimeWithAudit()
    deps.recordAudit = jest.fn(async () => {
      throw new Error("dexie is closed")
    })
    deps.executeOsSandbox.mockResolvedValueOnce(okResult)
    setOsSandboxExec({
      execute: async () => okResult,
      probe: async () => ({ confined: true, backend: "t", detail: "" }),
    })
    await expect(runtime.executeSandbox(HOST_FALLBACK_RUNTIME_REF, payload)).resolves.toMatchObject(
      { exit_code: 0 }
    )
    expect(rows).toEqual([])
  })

  describe("container tier (ADR-0224 A8)", () => {
    const input = {
      sessionId: "hosted",
      binding: { shellTier: "container", computerTarget: "local" } as const,
      policy: null,
      confine: null,
      sandboxEnabled: true,
      computerUseEnabled: false,
      workspaceRoot: "/workspaces/p",
    }

    function containerAdapter() {
      return {
        preflight: jest.fn(async () => undefined),
        execute: jest.fn(async () => ({
          exit_code: 0,
          stdout: "in the container",
          stderr: "",
          duration: 7,
          timed_out: false,
        })),
        release: jest.fn(async () => undefined),
      }
    }

    it("passes the turn cancellation signal to the container and refuses pre-aborted calls", async () => {
      const deps = createDeps()
      const adapter = containerAdapter()
      jest.mocked(deps.getContainerAdapter!).mockReturnValue(adapter)
      const runtime = new SandboxSessionRuntime(deps)
      const ref = await runtime.bindSession(input)
      const controller = new AbortController()
      const signal = controller.signal
      await runtime.executeSandbox(ref, payload, { signal })
      expect(adapter.execute).toHaveBeenCalledWith(ref, expect.objectContaining({ signal }))
      controller.abort(new Error("cancelled by user"))
      await expect(runtime.executeSandbox(ref, payload, { signal })).rejects.toThrow(
        "cancelled by user"
      )
      expect(adapter.execute).toHaveBeenCalledTimes(1)
    })

    it("requires pre-execution network-off attestation for a marked container command", async () => {
      const deps = createDeps()
      const adapter = { ...containerAdapter(), enforcesNetworkOff: jest.fn(() => false) }
      jest.mocked(deps.getContainerAdapter!).mockReturnValue(adapter)
      const runtime = new SandboxSessionRuntime(deps)
      const ref = await runtime.bindSession({ ...input, executionRunId: "marked-container" })
      mockEgressTaint.mockResolvedValueOnce({ verified: true, marks: [{}] })
      await expect(runtime.executeSandbox(ref, payload)).rejects.toMatchObject({
        code: "personal-egress-denied",
      })
      expect(adapter.execute).not.toHaveBeenCalled()
      adapter.enforcesNetworkOff.mockReturnValue(true)
      mockEgressTaint.mockResolvedValueOnce({ verified: true, marks: [{}] })
      await runtime.executeSandbox(ref, payload)
      expect(adapter.execute).toHaveBeenCalledWith(
        ref,
        expect.objectContaining({
          request: expect.objectContaining({ network: "off", networkHosts: [] }),
        })
      )
    })

    it("refuses to bind on a host with no sandbox pool instead of running here", async () => {
      const deps = createDeps()
      const runtime = new SandboxSessionRuntime(deps)
      await expect(runtime.bindSession(input)).rejects.toMatchObject({
        code: "placement-unavailable",
      })
      expect(deps.executeOsSandbox).not.toHaveBeenCalled()
    })

    it("places through the adapter, runs every call there and attests the tier", async () => {
      const deps = createDeps()
      const adapter = containerAdapter()
      jest.mocked(deps.getContainerAdapter!).mockReturnValue(adapter)
      const runtime = new SandboxSessionRuntime(deps)

      const ref = await runtime.bindSession(input)
      expect(adapter.preflight).toHaveBeenCalledWith(ref, "/workspaces/p", "hosted")
      const result = await runtime.executeSandbox(ref, payload)

      expect(result.stdout).toBe("in the container")
      // The environment bounds resources. No read ceiling is configured, so
      // the workspace root and cwd do not invent one.
      expect(adapter.execute).toHaveBeenCalledWith(ref, {
        ...payload,
        request: { ...payload.request, cwd: "/workspace" },
      })
      expect(deps.executeOsSandbox).not.toHaveBeenCalled()
      expect(deps.recordAudit).toHaveBeenCalledWith(
        expect.objectContaining({
          processName: "container:cognia-sandbox-pool",
          decision: "allow",
          reason: expect.stringContaining("tier=container"),
        })
      )
      expect(runtime.attest(ref, 9)).toEqual({ schemaVersion: 1, tier: "container", verifiedAt: 9 })
    })

    it("releases a retired generation's runtimes and the session's on release", async () => {
      const deps = createDeps()
      let refs = 0
      deps.makeRef.mockImplementation(() => `sandbox-runtime:c-${++refs}`)
      const adapter = containerAdapter()
      jest.mocked(deps.getContainerAdapter!).mockReturnValue(adapter)
      const runtime = new SandboxSessionRuntime(deps)

      const first = await runtime.bindSession(input)
      const second = await runtime.bindSession({ ...input, workspaceRoot: "/workspaces/p/sub" })
      await Promise.resolve()
      expect(adapter.release).toHaveBeenCalledWith(first)
      expect(runtime.attest(first)).toBeNull()

      await runtime.releaseSession("hosted")
      expect(adapter.release).toHaveBeenCalledWith(second)
    })

    it("applies the configured egress ceiling even when the caller skips clamping", async () => {
      const deps = createDeps()
      const call = jest.fn()
      const adapter = createContainerExecAdapter({
        call,
        resolvePlacement: async () =>
          ({
            kind: "container",
            spec: { egress: { tier: "on" } },
          }) as never,
      })
      jest.mocked(deps.getContainerAdapter!).mockReturnValue(adapter)
      const runtime = new SandboxSessionRuntime(deps)
      const ref = await runtime.bindSession({ ...input, policy: { network: "off" } })
      await expect(
        runtime.executeSandbox(ref, {
          ...payload,
          request: { ...payload.request, network: "on" },
        })
      ).rejects.toMatchObject({ code: "policy-not-attested" })
      expect(call).not.toHaveBeenCalled()
    })

    it("preserves a read target outside the writable ceiling", async () => {
      const deps = createDeps()
      const adapter = containerAdapter()
      jest.mocked(deps.getContainerAdapter!).mockReturnValue(adapter)
      const runtime = new SandboxSessionRuntime(deps)
      const ref = await runtime.bindSession({
        ...input,
        policy: { writableRoots: ["/workspace/write"], readableRoots: ["/workspace/read"] },
      })
      const targetFiles = ["/workspace/read/note.txt"]
      await runtime.executeSandbox(ref, {
        ...payload,
        command: { ...payload.command, cwd: "/workspace/read" },
        request: { ...payload.request, writable: [], targetFiles },
      })
      expect(adapter.execute).toHaveBeenCalledWith(
        ref,
        expect.objectContaining({ request: expect.objectContaining({ targetFiles }) })
      )
    })

    it("refreshes changed or removed env and carries only the current binding into a worktree", async () => {
      const deps = createDeps()
      let refs = 0
      deps.makeRef.mockImplementation(() => `sandbox-runtime:c-${++refs}`)
      const adapter = containerAdapter()
      jest.mocked(deps.getContainerAdapter!).mockReturnValue(adapter)
      const runtime = new SandboxSessionRuntime(deps)
      const env = { KEEP: "one", DROP: "stale" }
      const first = await runtime.bindSession({ ...input, env })
      env.KEEP = "mutated"
      await runtime.executeSandbox(first, payload)
      expect(adapter.execute).toHaveBeenLastCalledWith(
        first,
        expect.objectContaining({
          command: expect.objectContaining({ env: { KEEP: "one", DROP: "stale" } }),
        })
      )
      const changed = await runtime.bindSession({ ...input, env: { KEEP: "two" } })
      expect(changed).not.toBe(first)
      const moved = await runtime.rebindWorkspaceRoot(changed, "/workspace")
      await runtime.executeSandbox(moved, payload)
      expect(adapter.execute).toHaveBeenLastCalledWith(
        moved,
        expect.objectContaining({
          command: expect.objectContaining({ env: { KEEP: "two" } }),
        })
      )
      const cleared = await runtime.bindSession({ ...input, workspaceRoot: "/workspace" })
      expect(cleared).not.toBe(moved)
      await runtime.executeSandbox(cleared, payload)
      expect(adapter.execute).toHaveBeenLastCalledWith(
        cleared,
        expect.objectContaining({
          command: expect.objectContaining({ env: {} }),
        })
      )
    })

    it("binds opaque project refs through a workspace move and sends only non-overridden refs to the Host", async () => {
      const deps = createDeps()
      let refs = 0
      deps.makeRef.mockImplementation(() => `sandbox-runtime:c-${++refs}`)
      const call = jest.fn(async () => ({
        exitCode: 0,
        stdout: "",
        stderr: "",
        durationMs: 1,
        timedOut: false,
      }))
      const adapter = createContainerExecAdapter({
        call: call as never,
        resolvePlacement: async () =>
          ({ kind: "container", spec: { egress: { tier: "off" } } }) as never,
      })
      jest.mocked(deps.getContainerAdapter!).mockReturnValue(adapter)
      const runtime = new SandboxSessionRuntime(deps)
      const first = await runtime.bindSession({
        ...input,
        projectSecretRefs: [{ variable: "API_KEY", keyringRef: "old" }],
      })
      const projectSecretRefs = [
        { variable: "API_KEY", keyringRef: "current" },
        { variable: "OVERRIDE", keyringRef: "unused" },
      ]
      const second = await runtime.bindSession({ ...input, projectSecretRefs })
      expect(second).not.toBe(first)
      projectSecretRefs[0].keyringRef = "mutated"
      const moved = await runtime.rebindWorkspaceRoot(second, "/workspace")
      await runtime.executeSandbox(moved, {
        ...payload,
        command: { ...payload.command, env: { OVERRIDE: "command" } },
      })
      expect(call).toHaveBeenCalledWith(
        "environment_task_shell_exec",
        expect.objectContaining({
          env: { OVERRIDE: "command" },
          secretRefs: [{ variable: "API_KEY", keyringRef: "current" }],
        })
      )
    })

    it("injects bound layered session env into sandbox_bash commands without overriding explicit command env (F13/F14)", async () => {
      const deps = createDeps()
      const runtime = new SandboxSessionRuntime(deps)
      const ref = await runtime.bindSession({
        sessionId: "layered-env-session",
        binding: { shellTier: "os", computerTarget: "local" },
        policy: null,
        confine: { readable: ["/workspace"], writable: ["/workspace"] },
        workspaceRoot: "/workspace",
        sandboxEnabled: true,
        computerUseEnabled: false,
        env: { PROJ_VAR: "p1", OVERRIDE_ME: "base" },
      })
      await runtime.executeSandbox(ref, {
        ...payload,
        command: { ...payload.command, cwd: "/workspace", env: { OVERRIDE_ME: "cmd" } },
      })
      expect(deps.executeOsSandbox).toHaveBeenCalledWith(
        expect.objectContaining({
          command: expect.objectContaining({
            env: { PROJ_VAR: "p1", OVERRIDE_ME: "cmd" },
          }),
        })
      )
    })

    it("refuses an unplaced container session at call time and audits the refusal", async () => {
      const deps = createDeps()
      const runtime = new SandboxSessionRuntime(deps)
      const ref = runtime.bindUnplacedSession(input, new Error("no project"))

      await expect(runtime.executeSandbox(ref, payload)).rejects.toMatchObject({
        code: "placement-unavailable",
      })
      expect(deps.executeOsSandbox).not.toHaveBeenCalled()
      expect(deps.recordAudit).toHaveBeenCalledWith(
        expect.objectContaining({
          decision: "deny",
          reason: expect.stringContaining("termination=placement_unavailable"),
        })
      )
      expect(runtime.attest(ref)).toBeNull()
    })
  })

  describe("rebindSendOptionsWorkspace", () => {
    afterEach(() => jest.restoreAllMocks())

    it("moves the placement with a rewritten cwd and keeps the options otherwise", async () => {
      const rebind = jest
        .spyOn(sandboxSessionRuntime, "rebindWorkspaceRoot")
        .mockResolvedValueOnce("sandbox-runtime:moved")
      const options = { sandboxRuntimeRef: "sandbox-runtime:old", cwd: "/alias", model: "m" }
      await expect(rebindSendOptionsWorkspace(options)).resolves.toEqual({
        ...options,
        sandboxRuntimeRef: "sandbox-runtime:moved",
      })
      expect(rebind).toHaveBeenCalledWith("sandbox-runtime:old", "/alias")
    })

    it("returns the same options when nothing is bound or the root did not move", async () => {
      const rebind = jest
        .spyOn(sandboxSessionRuntime, "rebindWorkspaceRoot")
        .mockImplementation(async (ref) => ref)
      const unbound = { cwd: "/alias" }
      expect(await rebindSendOptionsWorkspace(unbound)).toBe(unbound)
      expect(rebind).not.toHaveBeenCalled()
      const same = { sandboxRuntimeRef: "sandbox-runtime:same", cwd: "/w" }
      expect(await rebindSendOptionsWorkspace(same)).toBe(same)
    })
  })
})

it("denies unsandboxed shell after a mid-run mark", async () => {
  const deps = createDeps()
  const runtime = new SandboxSessionRuntime(deps)
  const ref = await runtime.bindSession({
    sessionId: "private",
    executionRunId: "host-run",
    binding: { shellTier: "os", computerTarget: "local" },
    policy: null,
    confine: null,
    sandboxEnabled: true,
    computerUseEnabled: false,
  })
  mockEgressTaint.mockResolvedValueOnce({
    verified: true,
    marks: [{ person: { kind: "local-person" }, source: "test", markedAt: 1 }],
  })
  await expect(runtime.executeSandbox(ref, payload)).rejects.toMatchObject({
    code: "personal-egress-denied",
  })
  expect(deps.executeOsSandbox).not.toHaveBeenCalled()
})

it("R8: caller run overrides a clear bind-time run and protects the fallback", async () => {
  const deps = createDeps()
  const runtime = new SandboxSessionRuntime(deps)
  const ref = await runtime.bindSession({
    sessionId: "clear-binding",
    executionRunId: "clear-run",
    binding: { shellTier: "os", computerTarget: "local" },
    policy: null,
    confine: null,
    sandboxEnabled: true,
    computerUseEnabled: false,
  })
  mockEgressTaint.mockImplementation(async (context) => ({
    verified: true,
    marks: JSON.stringify(context).includes("private-caller") ? [{}] : [],
  }))
  for (const target of [ref, HOST_FALLBACK_RUNTIME_REF])
    await expect(
      runtime.executeSandbox(target, payload, { executionRunId: "private-caller" })
    ).rejects.toMatchObject({ code: "personal-egress-denied" })
  await expect(runtime.executeSandbox(ref, payload)).rejects.toMatchObject({
    code: "personal-egress-denied",
  })
  expect(deps.executeOsSandbox).not.toHaveBeenCalled()
})

it("Q2 clean consecutive turns reuse the real binding fingerprint without releasing", async () => {
  const deps = createDeps()
  const runtime = new SandboxSessionRuntime(deps)
  const binding = {
    sessionId: "q2-clean",
    binding: { shellTier: "os" as const, computerTarget: "local" as const },
    policy: null,
    confine: null,
    sandboxEnabled: true,
    computerUseEnabled: false,
  }
  const first = await runtime.bindSession({ ...binding, executionRunId: "q2-a" })
  const second = await runtime.bindSession({ ...binding, executionRunId: "q2-b" })
  expect(second).toBe(first)
  expect(deps.makeRef).toHaveBeenCalledTimes(1)
  runtime.__resetForTesting()
})

describe("F7 sandbox active consuming runs", () => {
  it("P7 a tainted shared record stays denied for clean callers after run completion", async () => {
    const fixture = (await import("@/lib/db/test-fixture")).createDbTestFixture({ seeded: false })
    await fixture.initialize()
    const actual = jest.requireActual<typeof import("@/lib/execution/personal-sink")>(
      "@/lib/execution/personal-sink"
    )
    mockEgressTaint.mockImplementation(actual.readRunPersonalTaint as never)
    const { startToolExecutionRun, finishToolExecutionRun, LOCAL_PERSON_RUN } =
      await import("@/lib/execution/acting-authority")
    const { getDb } = await import("@/lib/db/schema")
    const deps = createDeps()
    let generation = 0
    deps.makeRef.mockImplementation(() => "f7-ref:" + ++generation)
    const runtime = new SandboxSessionRuntime(deps)
    try {
      const a = await startToolExecutionRun("f7-session", {
        localAuthorization:
          LOCAL_PERSON_RUN as import("@/lib/execution/acting-authority").LocalPersonRun,
      })
      const binding = {
        sessionId: "f7-session",
        executionRunId: a.id,
        binding: { shellTier: "os" as const, computerTarget: "local" as const },
        policy: null,
        confine: null,
        sandboxEnabled: true,
        computerUseEnabled: false,
      }
      const ref = await runtime.bindSession(binding)
      await getDb().executionRuns.update(a.id, {
        personalMarks: [{ person: { kind: "local-person" }, source: "F7", markedAt: 1 }],
      })
      await expect(
        runtime.executeSandbox(ref, payload, { executionRunId: "" })
      ).rejects.toMatchObject({ code: "personal-egress-denied" })
      await finishToolExecutionRun(a.id)
      const b = await startToolExecutionRun("f7-session", {
        localAuthorization:
          LOCAL_PERSON_RUN as import("@/lib/execution/acting-authority").LocalPersonRun,
      })
      const next = await runtime.bindSession({ ...binding, executionRunId: b.id })
      expect(next).toBe(ref)
      await expect(
        runtime.executeSandbox(next, payload, { executionRunId: b.id })
      ).rejects.toMatchObject({ code: "personal-egress-denied" })
      const rebuilt = await runtime.bindSession({
        ...binding,
        executionRunId: b.id,
        policy: { networkAccess: true } as never,
      })
      await expect(
        runtime.executeSandbox(rebuilt, payload, { executionRunId: b.id })
      ).rejects.toMatchObject({ code: "personal-egress-denied" })
      const fresh = await runtime.bindSession({
        ...binding,
        sessionId: "p7-fresh",
        executionRunId: b.id,
      })
      await expect(
        runtime.executeSandbox(fresh, payload, { executionRunId: b.id })
      ).resolves.toBeDefined()
      await runtime.releaseSession("f7-session")
      expect(
        (runtime as unknown as { consumingRuns: Map<string, Set<string>> }).consumingRuns.has(
          "f7-session"
        )
      ).toBe(false)
    } finally {
      runtime.__resetForTesting()
      mockEgressTaint.mockImplementation(async () => ({ verified: true, marks: [] }))
      await fixture.dispose()
    }
  })
})

it("R11 unknown refusal does not stick to a clean sandbox binding", async () => {
  const deps = createDeps()
  const runtime = new SandboxSessionRuntime(deps)
  const binding = {
    sessionId: "r11-clean-binding",
    binding: { shellTier: "os" as const, computerTarget: "local" as const },
    policy: null,
    confine: null,
    sandboxEnabled: true,
    computerUseEnabled: false,
  }
  const ref = await runtime.bindSession(binding)
  mockEgressTaint.mockImplementation(async (context) => ({
    verified: !JSON.stringify(context).includes("r11-missing"),
    marks: [],
  }))
  try {
    await expect(
      runtime.executeSandbox(ref, payload, { executionRunId: "r11-missing" })
    ).rejects.toMatchObject({ code: "personal-egress-denied" })
    await expect(
      runtime.executeSandbox(ref, payload, { executionRunId: "r11-clean" })
    ).resolves.toBeDefined()
    expect(deps.executeOsSandbox).toHaveBeenCalledTimes(1)
  } finally {
    runtime.__resetForTesting()
    mockEgressTaint.mockImplementation(async () => ({ verified: true, marks: [] }))
  }
})

test.each([
  ["running", false],
  ["stopped", true],
] as const)("refuses GUI binding for a %s Lume VM with gui=%s", async (state, gui) => {
  const deps = createDeps()
  const resource = {
    resourceId: "r",
    generation: 1,
    bootEpoch: "boot",
    connectionId: "connection-1",
    vmName: "owned",
    state,
    memoryMb: 8192,
    readiness: { vm: true, ssh: true, helper: true, gui },
    quarantine: false,
  }
  const api = {
    diagnose: jest.fn().mockResolvedValue({ enabled: true, resources: [resource] }),
    bind: jest.fn(),
  } as unknown as LumeClient
  deps.getLumeClient = jest.fn(() => api)
  deps.getConnection.mockResolvedValue({
    ...runningConnection(),
    provider: "lume",
    driver: "cua-driver",
    config: { provider: "lume", contractVersion: 1, ...resource },
  } as SandboxConnectionRow)
  const runtime = new SandboxSessionRuntime(deps)
  await expect(
    runtime.bindSession({
      sessionId: "s",
      binding: {
        shellTier: "cua-desktop",
        computerTarget: "bound",
        connectionId: resource.connectionId,
      },
      policy: null,
      confine: null,
      sandboxEnabled: false,
      computerUseEnabled: true,
      workspaceRoot: "/workspace",
    })
  ).rejects.toThrow()
  expect(api.bind).not.toHaveBeenCalled()
})
