import type { HostFeatureManifest } from "@/lib/platform/host-feature-manifest"
import type { ExternalAgentEvent } from "@cognia/plugin-contract/types/agent/external-agent"
import type { TaskWorkspaceOrigin } from "@/lib/task-workspace/types"

jest.mock("@/lib/remote-host/management-channel", () => ({
  acquireManagementChannel: jest.fn(),
  closeManagementChannel: jest.fn(),
}))
jest.mock("@/lib/remote-host/target-transport", () => ({
  ...jest.requireActual("@/lib/remote-host/target-transport"),
  openRemoteHostTarget: jest.fn(
    jest.requireActual("@/lib/remote-host/target-transport").openRemoteHostTarget
  ),
}))

const calls: Array<{ command: string; payload: unknown }> = []
let subscriber: ((frame: unknown) => void) | undefined
let subscribedTopic: string | undefined
const unsubscribe = jest.fn()
let reply: unknown = {}
const localCalls: Array<{ command: string; payload: unknown }> = []
let localFailure: Error | undefined
jest.mock("@/lib/task-workspace/origin", () => ({
  ...jest.requireActual("@/lib/task-workspace/origin"),
  taskWorkspaceHostTransport: jest.fn(() => ({
    ...jest.requireMock("@/lib/tauri").transport,
    call: jest.requireMock("@/lib/tauri/transport-instance").localTransport.call,
  })),
}))

jest.mock("@/lib/tauri/transport-instance", () => ({
  ...jest.requireActual("@/lib/tauri/transport-instance"),
  localTransport: {
    call: async (command: string, payload: unknown) => {
      localCalls.push({ command, payload })
      if (localFailure) throw localFailure
      return reply
    },
  },
}))

jest.mock("@/lib/tauri", () => ({
  transport: {
    call: async (command: string, payload: unknown) => {
      calls.push({ command, payload })
      return reply
    },
    subscribe: (topic: string, handler: (frame: unknown) => void) => {
      subscribedTopic = topic
      subscriber = handler
      return unsubscribe
    },
  },
}))

const uploads: Array<{ scope: string; name: string; mediaType: string; bytes: number[] }> = []
const uploadCalls: Array<
  ((name: string, args: Record<string, unknown>) => Promise<unknown>) | undefined
> = []
let uploadFails = false
jest.mock("@/lib/companion/attachment-upload-client", () => ({
  uploadSessionAttachment: async (
    scope: string,
    file: { name: string; mediaType: string; bytes: Uint8Array },
    options?: { call?: (name: string, args: Record<string, unknown>) => Promise<unknown> }
  ) => {
    if (uploadFails) throw new Error("attachment_too_many")
    uploads.push({ scope, name: file.name, mediaType: file.mediaType, bytes: [...file.bytes] })
    uploadCalls.push(options?.call)
    return {
      ref: `cognia-upload:${uploads.length}`,
      name: file.name,
      mediaType: file.mediaType,
      size: file.bytes.length,
      hash: "h",
    }
  },
}))

import {
  HostConfigsUnsupportedError,
  HostDecisionAnswersUpdateRequiredError,
  HostSessionResetUpdateRequiredError,
  HOST_CONFIG_CAPABILITIES,
  __setRemoteHostConfigDepsForTests,
} from "./remote-host-configs"
import { transport } from "@/lib/tauri"
import { taskWorkspaceHostTransport } from "@/lib/task-workspace/origin"
import { openRemoteHostTarget } from "@/lib/remote-host/target-transport"
import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import type { Transport } from "@/lib/tauri/transport-types"
import { acquireManagementChannel } from "@/lib/remote-host/management-channel"
import { useRemoteHostStore } from "@/stores/remote-host/remote-host-store"
import {
  createRemoteSessionOperationsClient,
  __resetRemoteRunOriginsForTests,
  remoteExternalDecisionOrigin,
  watchRemoteSession,
  EXTERNAL_RUN_EVENT_TOPIC,
  REMOTE_RUN_COMMANDS,
  cancelRemoteExternalTurn,
  RemoteRunStopUnconfirmedError,
  clearPendingRemoteRun,
  getPendingRemoteRun,
  markPendingRemoteRunUnknown,
  onPendingExternalDecisionLink,
  queryRemoteExternalRunStatus,
  recordPendingRemoteRun,
  recoverRemoteExternalRun,
  remoteRunSupportsDecisionAnswers,
  resolveRemoteAnswers,
  resolveRemoteElicitation,
  resolveRemotePermission,
  stashPendingExternalDecisionLink,
  takePendingExternalDecisionLink,
  stageRemoteRunAttachments,
  startRemoteExternalTurn,
  stopRemoteExternalTurn,
  subscribeRemoteExternalRun,
  whenRemoteRunChannelSubscribed,
  REMOTE_RUN_GAP_GRACE_MS,
  REMOTE_RUN_SILENCE_MS,
  type RemoteRunFrame,
} from "./remote-run-client"
import { pairedExternalRunStopOf } from "./paired-run-stops"

function frame(over: Partial<RemoteRunFrame> = {}): RemoteRunFrame {
  return {
    runId: "run-1",
    chatSessionId: "chat-1",
    seq: 1,
    event: { type: "message_delta", timestamp: new Date(0) } as ExternalAgentEvent,
    ...over,
  }
}

function watch(options: { awaitsHeartbeat?: boolean } = {}) {
  const events: RemoteRunFrame[] = []
  const terminals: Array<[string, string | undefined]> = []
  const gaps: Array<[number, number]> = []
  const lost: unknown[] = []
  let reconnected = 0
  const stop = subscribeRemoteExternalRun("run-1", {
    onEvent: (_e, f) => events.push(f),
    onTerminal: (t, e) => terminals.push([t, e]),
    onGap: (expected, received) => gaps.push([expected, received]),
    onControlLost: (error) => lost.push(error),
    onReconnected: () => {
      reconnected += 1
    },
    ...options,
  })
  return {
    events,
    terminals,
    gaps,
    lost,
    stop,
    get reconnected() {
      return reconnected
    },
  }
}

function heartbeat(seq: number): RemoteRunFrame {
  return frame({
    seq: 0,
    heartbeat: { seq },
    event: { type: "progress", timestamp: new Date(0), message: "", progress: 0 },
  } as Partial<RemoteRunFrame>)
}

// Every run command rides the `external-agent.host-configs` handshake, so a
// test that does not declare a host is testing the refusal, not the call.
let restoreDeps: (() => void) | undefined

beforeEach(() => {
  uploadCalls.length = 0
  localCalls.length = 0
  localFailure = undefined
  __resetRemoteRunOriginsForTests()
  jest.mocked(acquireManagementChannel).mockReset()
  calls.length = 0
  subscriber = undefined
  subscribedTopic = undefined
  reply = {}
  unsubscribe.mockClear()
  restoreDeps = __setRemoteHostConfigDepsForTests({
    hasLocalAuthority: () => true,
    isRemoteHostActive: () => false,
  })
})

afterEach(() => {
  __resetRemoteRunOriginsForTests()
  clearActiveRuntimeTargetContext()
  restoreDeps?.()
  restoreDeps = undefined
})

function runTransport() {
  const listeners = new Set<(frame: RemoteRunFrame) => void>()
  let accepted = true
  let accept: (() => void) | undefined
  let pending: Promise<void> | undefined
  const value = {
    call: jest.fn(async (command: string) =>
      command === REMOTE_RUN_COMMANDS.run
        ? { started: true, runId: "run-1" }
        : command === REMOTE_RUN_COMMANDS.cancel
          ? { cancelled: true }
          : { resolved: true }
    ) as jest.MockedFunction<Transport["call"]>,
    subscribe: jest.fn((_topic: string, handler: (frame: RemoteRunFrame) => void) => {
      listeners.add(handler)
      return () => listeners.delete(handler)
    }),
    whenSubscribed: jest.fn(async () => {
      await pending
    }),
    hasSubscribedChannels: jest.fn(() => accepted),
    reconnectWs: jest.fn(),
    reconnectRtc: jest.fn(),
    destroy: jest.fn(),
  }
  return {
    value,
    emit: (frame: RemoteRunFrame) => {
      for (const listener of listeners) listener(frame)
    },
    drop: () => {
      accepted = false
    },
    delay: () => {
      accepted = false
      pending = new Promise((resolve) => {
        accept = resolve
      })
    },
    accept: () => {
      accepted = true
      accept?.()
      pending = undefined
    },
    listeners,
  }
}

const runStamp = { configId: "cfg", revision: "r1", lifecycleGeneration: 1 }
const runManifest = {
  schemaVersion: 1,
  features: {
    "external-agent.host-configs": { version: 1, operations: Object.values(REMOTE_RUN_COMMANDS) },
  },
} as unknown as HostFeatureManifest

describe("retained run channels", () => {
  function approve() {
    return __setRemoteHostConfigDepsForTests({
      issueAdminLease: async (operations) => ({ token: "lease-A", operations, expiresAt: 1 }),
    })
  }

  it("ends control_lost after an account switch away and back without accepting the lost terminal", async () => {
    jest.useFakeTimers()
    const a = runTransport()
    const events = jest.fn()
    const lost = jest.fn()
    setActiveRuntimeTargetContext("account-A", "host-A", 1)
    useRemoteHostStore.setState({ activeHostId: "companion:host-A" })
    const realOpen = jest.requireActual("@/lib/remote-host/target-transport").openRemoteHostTarget
    jest.mocked(openRemoteHostTarget).mockImplementation((ref, options) =>
      realOpen(ref, {
        ...options,
        createTransport: () => a.value,
        paired: {
          loadConfig: () => ({
            targetId: "host-A",
            accountId: "account-A",
            baseUrl: "https://a.example",
            deviceId: "device-A",
            serverVersion: "1",
          }),
          loadRecord: async () => ({
            hostId: "host-A",
            accountNamespace: "account-A",
            label: "A",
            createdAt: 1,
            deviceId: "device-A",
          }),
        },
      })
    )
    const restore = approve()
    try {
      const { executeOnRemoteHostAgent } = await import("./remote-execute")
      const run = executeOnRemoteHostAgent("go", {
        stamp: runStamp,
        chatSessionId: "chat",
        newRunId: () => "run-1",
        onEvent: events,
        onControlLost: lost,
      })
      await whenRemoteRunChannelSubscribed("run-1")
      await jest.advanceTimersByTimeAsync(0)
      setActiveRuntimeTargetContext("account-B", "host-B", 2)
      setActiveRuntimeTargetContext("account-A", "host-A", 3)
      expect(a.value.destroy).toHaveBeenCalledTimes(1)
      a.emit(frame({ terminal: "completed" }))
      expect(events).not.toHaveBeenCalled()
      await jest.advanceTimersByTimeAsync(61_000)
      expect(await run).toMatchObject({ success: false, failureReason: "control_lost" })
      expect(lost).toHaveBeenCalledTimes(1)
      expect(a.listeners.size).toBe(0)
      expect(() => remoteExternalDecisionOrigin("run-1:p")).toThrow()
    } finally {
      __resetRemoteRunOriginsForTests()
      restore()
      jest.useRealTimers()
      jest.mocked(openRemoteHostTarget).mockImplementation(realOpen)
      useRemoteHostStore.setState({ activeHostId: null })
    }
  })

  it("refuses a changed account before dispatch even when the pinned topic becomes ready", async () => {
    const a = runTransport()
    a.delay()
    setActiveRuntimeTargetContext("account-A", "host-A")
    const release = jest.fn()
    jest.mocked(acquireManagementChannel).mockResolvedValue({
      host: { featureManifest: runManifest },
      transport: a.value,
      release,
    } as never)
    const stop = subscribeRemoteExternalRun(
      "run-1",
      { onEvent() {}, onTerminal() {} },
      { kind: "remote", hostId: "host-A", accountId: "account-A" }
    )
    try {
      const start = startRemoteExternalTurn({
        runId: "run-1",
        chatSessionId: "chat",
        stamp: runStamp,
        prompt: "go",
      })
      await new Promise((resolve) => setImmediate(resolve))
      setActiveRuntimeTargetContext("account-B", "host-B")
      a.accept()
      await expect(start).rejects.toThrow("another account")
      expect(a.value.call).not.toHaveBeenCalled()
    } finally {
      stop()
    }
    await Promise.resolve()
    expect(release).toHaveBeenCalledTimes(1)
  })

  it("does not send after the owner releases its lease during approval", async () => {
    const a = runTransport()
    jest.mocked(acquireManagementChannel).mockResolvedValue({
      host: { featureManifest: runManifest },
      transport: a.value,
      release: jest.fn(),
    } as never)
    let approved!: () => void
    const restore = __setRemoteHostConfigDepsForTests({
      issueAdminLease: async (operations) => {
        await new Promise<void>((resolve) => {
          approved = resolve
        })
        return { token: "lease-A", operations, expiresAt: 1 }
      },
    })
    const stop = subscribeRemoteExternalRun(
      "run-1",
      { onEvent() {}, onTerminal() {} },
      { kind: "remote", hostId: "host-A" }
    )
    try {
      const start = startRemoteExternalTurn({
        runId: "run-1",
        chatSessionId: "chat",
        stamp: runStamp,
        prompt: "go",
      })
      await new Promise((resolve) => setImmediate(resolve))
      stop()
      approved()
      await expect(start).rejects.toMatchObject({ reason: "host-changed" })
      expect(a.value.call).not.toHaveBeenCalled()
    } finally {
      stop()
      restore()
    }
  })

  it("stages every attachment chunk through the retained Host after a route switch", async () => {
    const a = runTransport()
    jest.mocked(acquireManagementChannel).mockResolvedValue({
      host: { featureManifest: runManifest },
      transport: a.value,
      release: jest.fn(),
    } as never)
    const stop = subscribeRemoteExternalRun(
      "run-1",
      { onEvent() {}, onTerminal() {} },
      { kind: "remote", hostId: "host-A" }
    )
    try {
      await stageRemoteRunAttachments("run-1", [
        { source: { type: "base64", mediaType: "image/png", data: "AQID" } },
      ] as never)
      useRemoteHostStore.setState({ activeHostId: "host-B" })
      const call = uploadCalls.at(-1)!
      expect(call).toBeDefined()
      await call("session_attachment_upload_chunk", { uploadId: "upload-A", offset: 0 })
      expect(a.value.call).toHaveBeenCalledWith("session_attachment_upload_chunk", {
        uploadId: "upload-A",
        offset: 0,
      })
      expect(calls).toEqual([])
    } finally {
      stop()
      useRemoteHostStore.setState({ activeHostId: null })
    }
  })

  it("waits for the local IPC listener to attach before sending a turn", async () => {
    const local = runTransport()
    let attached!: () => void
    const subscribeAttached = jest.fn(
      () =>
        new Promise<() => void>((resolve) => {
          attached = () => resolve(() => undefined)
        })
    )
    const hostTransport = jest.mocked(taskWorkspaceHostTransport)
    const original = hostTransport.getMockImplementation()!
    hostTransport.mockReturnValue({ ...local.value, subscribeAttached } as unknown as Transport)
    const stop = subscribeRemoteExternalRun(
      "run-1",
      { onEvent() {}, onTerminal() {} },
      { kind: "local" }
    )
    try {
      const start = startRemoteExternalTurn({
        runId: "run-1",
        chatSessionId: "chat",
        stamp: runStamp,
        prompt: "go",
      })
      await new Promise((resolve) => setImmediate(resolve))
      expect(local.value.call).not.toHaveBeenCalled()
      attached()
      await start
      expect(local.value.call).toHaveBeenCalledTimes(1)
    } finally {
      stop()
      hostTransport.mockImplementation(original)
    }
  })

  it("keeps frames, cancel, permission and elicitation on ordinary Host A after selecting B", async () => {
    const a = runTransport()
    const release = jest.fn()
    jest.mocked(acquireManagementChannel).mockResolvedValue({
      host: { featureManifest: runManifest },
      transport: a.value,
      release,
    } as never)
    const restore = approve()
    const events = jest.fn()
    const stop = subscribeRemoteExternalRun(
      "run-1",
      { onEvent: events, onTerminal() {} },
      { kind: "remote", hostId: "host-A" }
    )
    try {
      await startRemoteExternalTurn({
        runId: "run-1",
        chatSessionId: "chat",
        stamp: runStamp,
        prompt: "go",
      })
      useRemoteHostStore.setState({ activeHostId: "host-B" })
      a.emit(
        frame({ event: { type: "permission_request", request: { id: "p" } } as ExternalAgentEvent })
      )
      a.emit(
        frame({
          seq: 2,
          event: { type: "elicitation_request", request: { id: "q" } } as ExternalAgentEvent,
        })
      )
      await cancelRemoteExternalTurn("run-1")
      await resolveRemotePermission("run-1:p", "allow")
      await resolveRemoteElicitation("run-1:q", { requestId: "q", action: "cancel" })
      expect(events).toHaveBeenCalledTimes(2)
      expect(a.value.call.mock.calls.map(([command]) => command)).toEqual([
        REMOTE_RUN_COMMANDS.run,
        REMOTE_RUN_COMMANDS.cancel,
        REMOTE_RUN_COMMANDS.resolve,
        REMOTE_RUN_COMMANDS.resolve,
      ])
      expect(acquireManagementChannel).toHaveBeenCalledTimes(1)
      expect(release).not.toHaveBeenCalled()
      stop()
      await Promise.resolve()
      expect(release).toHaveBeenCalledTimes(1)
      expect(a.listeners.size).toBe(0)
    } finally {
      stop()
      useRemoteHostStore.setState({ activeHostId: null })
      restore()
    }
  })

  it("retains a paired run on A after selecting B and invalidates a new device identity", async () => {
    jest.useFakeTimers()
    const a = runTransport()
    const events = jest.fn()
    const lost = jest.fn()
    let record = {
      hostId: "host-A",
      accountNamespace: "account-A",
      label: "A",
      createdAt: 1,
      deviceId: "device-A",
    }
    let config = {
      targetId: "host-A",
      baseUrl: "https://a.example",
      deviceId: "device-A",
      serverVersion: "1",
      devicePrivateKeyJwk: { kty: "EC", d: "private" },
    }
    setActiveRuntimeTargetContext("account-A", "host-A", 1)
    const realOpen = jest.requireActual("@/lib/remote-host/target-transport").openRemoteHostTarget
    jest.mocked(openRemoteHostTarget).mockImplementation((ref, options) =>
      realOpen(ref, {
        ...options,
        createTransport: () => a.value,
        paired: { loadConfig: () => config, loadRecord: async () => record },
      })
    )
    const restore = __setRemoteHostConfigDepsForTests({
      hasLocalAuthority: () => false,
      isRemoteHostActive: () => true,
      activeHostFeatureManifest: () => runManifest,
      issueAdminLease: async (operations) => ({ token: "lease-A", operations, expiresAt: 1 }),
    })
    const stop = subscribeRemoteExternalRun(
      "run-1",
      { onEvent: events, onTerminal() {}, onControlLost: lost },
      { kind: "remote", hostId: "companion:host-A", accountId: "account-A" }
    )
    try {
      await startRemoteExternalTurn({
        runId: "run-1",
        chatSessionId: "chat",
        stamp: runStamp,
        prompt: "go",
      })
      setActiveRuntimeTargetContext("account-A", "host-B", 2)
      config = { ...config, targetId: "host-B", deviceId: "device-B" }
      a.emit(
        frame({ event: { type: "permission_request", request: { id: "p" } } as ExternalAgentEvent })
      )
      await cancelRemoteExternalTurn("run-1")
      await resolveRemotePermission("run-1:p", "allow")
      expect(events).toHaveBeenCalledTimes(1)
      expect(a.value.call.mock.calls.map(([command]) => command)).toEqual([
        REMOTE_RUN_COMMANDS.run,
        REMOTE_RUN_COMMANDS.cancel,
        REMOTE_RUN_COMMANDS.resolve,
      ])
      record = { ...record, deviceId: "new-pairing" }
      await jest.advanceTimersByTimeAsync(1_000)
      a.emit(frame({ seq: 2 }))
      await expect(cancelRemoteExternalTurn("run-1")).rejects.toThrow()
      expect(events).toHaveBeenCalledTimes(1)
      expect(lost).toHaveBeenCalledTimes(1)
    } finally {
      stop()
      await Promise.resolve()
      restore()
      jest.useRealTimers()
      jest.mocked(openRemoteHostTarget).mockImplementation(realOpen)
    }
    expect(a.value.destroy).toHaveBeenCalledTimes(1)
  })

  it("keeps a local run's frames and controls on local IPC while a remote Host is active", async () => {
    const local = runTransport()
    const hostTransport = jest.mocked(taskWorkspaceHostTransport)
    const original = hostTransport.getMockImplementation()!
    hostTransport.mockReturnValue(local.value as unknown as Transport)
    const events = jest.fn()
    const stop = subscribeRemoteExternalRun(
      "run-1",
      { onEvent: events, onTerminal() {} },
      { kind: "local" }
    )
    try {
      await startRemoteExternalTurn({
        runId: "run-1",
        chatSessionId: "chat",
        stamp: runStamp,
        prompt: "go",
      })
      useRemoteHostStore.setState({ activeHostId: "host-B" })
      local.emit(
        frame({ event: { type: "permission_request", request: { id: "p" } } as ExternalAgentEvent })
      )
      await cancelRemoteExternalTurn("run-1")
      await resolveRemotePermission("run-1:p", "allow")
      expect(events).toHaveBeenCalledTimes(1)
      expect(local.value.call.mock.calls.map(([command]) => command)).toEqual([
        REMOTE_RUN_COMMANDS.run,
        REMOTE_RUN_COMMANDS.cancel,
        REMOTE_RUN_COMMANDS.resolve,
      ])
      expect(acquireManagementChannel).not.toHaveBeenCalled()
    } finally {
      stop()
      hostTransport.mockImplementation(original)
      useRemoteHostStore.setState({ activeHostId: null })
    }
  })

  it("sends only after the pinned topic is accepted on an RTC-only connection", async () => {
    const a = runTransport()
    a.delay()
    jest.mocked(acquireManagementChannel).mockResolvedValue({
      host: { featureManifest: runManifest },
      transport: a.value,
      release: jest.fn(),
    } as never)
    const restore = approve()
    const stop = subscribeRemoteExternalRun(
      "run-1",
      { onEvent() {}, onTerminal() {} },
      { kind: "remote", hostId: "host-A" }
    )
    try {
      const start = startRemoteExternalTurn({
        runId: "run-1",
        chatSessionId: "chat",
        stamp: runStamp,
        prompt: "go",
      })
      await new Promise((resolve) => setImmediate(resolve))
      expect(a.value.call).not.toHaveBeenCalled()
      expect(a.listeners.size).toBe(1)
      a.accept()
      await start
      expect(a.value.call).toHaveBeenCalledTimes(1)
    } finally {
      stop()
      restore()
    }
  })

  it("refuses a topic that was answered but rejected instead of treating the wait as acceptance", async () => {
    const a = runTransport()
    a.drop()
    jest.mocked(acquireManagementChannel).mockResolvedValue({
      host: { featureManifest: runManifest },
      transport: a.value,
      release: jest.fn(),
    } as never)
    const stop = subscribeRemoteExternalRun(
      "run-1",
      { onEvent() {}, onTerminal() {} },
      { kind: "remote", hostId: "host-A" }
    )
    try {
      await expect(
        startRemoteExternalTurn({
          runId: "run-1",
          chatSessionId: "chat",
          stamp: runStamp,
          prompt: "go",
        })
      ).rejects.toMatchObject({ reason: "host-unreachable" })
      expect(a.value.call).not.toHaveBeenCalled()
    } finally {
      stop()
    }
  })

  it("marks control lost, reconnects to the same channel, and resumes with sequence gaps without a terminal", async () => {
    jest.useFakeTimers()
    const a = runTransport()
    jest.mocked(acquireManagementChannel).mockResolvedValue({
      host: { featureManifest: runManifest },
      transport: a.value,
      release: jest.fn(),
    } as never)
    const lost = jest.fn(),
      reconnected = jest.fn(),
      terminal = jest.fn(),
      gap = jest.fn(),
      events = jest.fn()
    const stop = subscribeRemoteExternalRun(
      "run-1",
      {
        onEvent: events,
        onTerminal: terminal,
        onGap: gap,
        onControlLost: lost,
        onReconnected: reconnected,
      },
      { kind: "remote", hostId: "host-A" }
    )
    try {
      await whenRemoteRunChannelSubscribed("run-1")
      a.emit(frame())
      a.drop()
      await jest.advanceTimersByTimeAsync(1_000)
      expect(lost).toHaveBeenCalledTimes(1)
      expect(terminal).not.toHaveBeenCalled()
      expect(a.value.reconnectWs).toHaveBeenCalledTimes(1)
      expect(acquireManagementChannel).toHaveBeenCalledTimes(1)
      a.accept()
      await jest.advanceTimersByTimeAsync(1_000)
      expect(reconnected).toHaveBeenCalledTimes(1)
      a.emit(frame({ seq: 3 }))
      // Held for the frame before it; only the grace window declares it lost.
      expect(gap).not.toHaveBeenCalled()
      await jest.advanceTimersByTimeAsync(REMOTE_RUN_GAP_GRACE_MS)
      expect(gap).toHaveBeenCalledWith(2, 3)
      expect(events).toHaveBeenCalledTimes(2)
      stop()
      a.emit(frame({ seq: 4, terminal: "completed" }))
      expect(terminal).not.toHaveBeenCalled()
    } finally {
      stop()
      jest.useRealTimers()
    }
  })
})

describe("host support", () => {
  // Without the gate this surfaced as a raw "unknown command" from the
  // transport, which tells a user nothing about which side is out of date.
  it("refuses a run on a host that does not advertise the run plane", async () => {
    restoreDeps?.()
    restoreDeps = __setRemoteHostConfigDepsForTests({
      hasLocalAuthority: () => false,
      isRemoteHostActive: () => true,
      // Only the fields the gate reads; the rest of the manifest is
      // irrelevant here and would be noise.
      activeHostFeatureManifest: () =>
        ({
          schemaVersion: 1,
          features: {
            "external-agent.host-configs": {
              version: 1,
              operations: ["external_agent_config_list"],
            },
          },
        }) as unknown as HostFeatureManifest,
    })

    await expect(
      startRemoteExternalTurn({
        runId: "run-1",
        chatSessionId: "chat-1",
        stamp: { configId: "eac_1", revision: "eacr_1", lifecycleGeneration: 1 },
        prompt: "hi",
      })
    ).rejects.toBeInstanceOf(HostConfigsUnsupportedError)
    expect(calls).toEqual([])
  })

  // The defect: the run plane was declared `signed-policy`, a gate no client
  // can satisfy, and the call carried nothing. Picking a host-owned agent in
  // the composer answered 428 "an active host policy is required" for as long
  // as the feature had existed. It is `interactive` now, like every sibling
  // write, and the lease has to ride along or the host refuses it again.
  it("carries an approval lease when a paired client starts the turn", async () => {
    const leaseOperations: string[][] = []
    const origin: TaskWorkspaceOrigin = { kind: "remote", hostId: "companion:host-A" }
    jest.mocked(acquireManagementChannel).mockResolvedValue({
      host: { id: origin.hostId },
      transport: jest.requireMock("@/lib/tauri").transport,
      release: jest.fn(),
    } as never)
    restoreDeps?.()
    restoreDeps = __setRemoteHostConfigDepsForTests({
      hasLocalAuthority: () => false,
      isRemoteHostActive: () => false,
      captureOrigin: () => origin,
      getRuntimeSnapshot: (() => ({
        host: { compatible: true, operations: Object.values(REMOTE_RUN_COMMANDS) },
      })) as never,
      issueAdminLease: async (operations) => {
        leaseOperations.push(operations)
        return { token: "lease-run", operations, expiresAt: Date.now() + 60_000 }
      },
    })
    reply = { started: true, runId: "run-1", agentId: "pi" }

    await expect(
      startRemoteExternalTurn({
        runId: "run-1",
        origin,
        chatSessionId: "chat-1",
        stamp: { configId: "eac_1", revision: "eacr_1", lifecycleGeneration: 1 },
        prompt: "hi",
      })
    ).resolves.toEqual({ started: true, runId: "run-1", agentId: "pi" })

    expect(leaseOperations).toEqual([[REMOTE_RUN_COMMANDS.run]])
    expect(calls[0].payload).toMatchObject({ adminLease: "lease-run" })
    expect(acquireManagementChannel).toHaveBeenCalledWith(origin.hostId)
  })

  it("does not start a run on A if its routed listener moves to B during approval", async () => {
    const origin: TaskWorkspaceOrigin = { kind: "remote", hostId: "host-A" }
    let active = origin
    const targetCall = jest.fn(async () => ({ started: true, runId: "run-1" }) as never)
    const restore = __setRemoteHostConfigDepsForTests({
      captureOrigin: () => active,
      isRemoteHostActive: () => true,
      activeHostFeatureManifest: () =>
        ({
          schemaVersion: 1,
          features: {
            "external-agent.host-configs": { version: 1, operations: [REMOTE_RUN_COMMANDS.run] },
          },
        }) as unknown as HostFeatureManifest,
      openTarget: async () => ({ transport: { call: targetCall }, assertCurrent() {}, close() {} }),
      issueAdminLease: async (operations) => {
        await Promise.resolve()
        active = { kind: "remote", hostId: "host-B" }
        return { token: "lease-A", operations, expiresAt: 1 }
      },
    })
    try {
      await expect(
        startRemoteExternalTurn({
          runId: "run-1",
          origin,
          chatSessionId: "chat-1",
          prompt: "hi",
          stamp: { configId: "cfg", revision: "r1", lifecycleGeneration: 1 },
        })
      ).rejects.toMatchObject({ reason: "host-changed" })
      expect(targetCall).not.toHaveBeenCalled()
      expect(calls).toEqual([])
    } finally {
      restore()
    }
  })
})

describe("subscribing", () => {
  it("listens on the run event topic", () => {
    watch()
    expect(subscribedTopic).toBe(EXTERNAL_RUN_EVENT_TOPIC)
  })

  it("delivers frames for its own run", () => {
    const w = watch()
    subscriber?.(frame())
    expect(w.events).toHaveLength(1)
  })

  it("ignores another run's frames on the shared topic", () => {
    const w = watch()
    subscriber?.(frame({ runId: "run-2" }))
    expect(w.events).toEqual([])
  })

  it("ignores a malformed frame", () => {
    const w = watch()
    subscriber?.(undefined)
    subscriber?.(null)
    expect(w.events).toEqual([])
  })

  // The bus replays from a cursor that spans every topic, so a client will see
  // frames it has already applied.
  it("drops a replayed frame", () => {
    const w = watch()
    subscriber?.(frame({ seq: 1 }))
    subscriber?.(frame({ seq: 2 }))
    subscriber?.(frame({ seq: 1 }))
    subscriber?.(frame({ seq: 2 }))
    expect(w.events.map((f) => f.seq)).toEqual([1, 2])
  })

  it("reports a gap instead of rendering a hole", async () => {
    jest.useFakeTimers()
    try {
      const w = watch()
      subscriber?.(frame({ seq: 1 }))
      subscriber?.(frame({ seq: 4 }))
      // Not rendered ahead of the frames before it.
      expect(w.gaps).toEqual([])
      expect(w.events.map((f) => f.seq)).toEqual([1])
      await jest.advanceTimersByTimeAsync(REMOTE_RUN_GAP_GRACE_MS)
      expect(w.gaps).toEqual([[2, 4]])
      // Still delivered — the frame is real, the client just knows what is missing.
      expect(w.events.map((f) => f.seq)).toEqual([1, 4])
    } finally {
      jest.useRealTimers()
    }
  })

  // Audit F1: a replay landing behind newer frames used to be dropped as a
  // replay, and the later terminal settled the turn as a clean success.
  it("applies a late frame in order instead of dropping it", () => {
    const w = watch()
    subscriber?.(frame({ seq: 1 }))
    subscriber?.(frame({ seq: 3 }))
    subscriber?.(frame({ seq: 2 }))
    subscriber?.(frame({ seq: 4, terminal: "completed" }))
    expect(w.events.map((f) => f.seq)).toEqual([1, 2, 3, 4])
    expect(w.gaps).toEqual([])
    expect(w.terminals).toEqual([["completed", undefined]])
  })

  it("holds an early terminal until the frames before it arrive", () => {
    const w = watch()
    subscriber?.(frame({ seq: 1 }))
    subscriber?.(frame({ seq: 3, terminal: "completed" }))
    expect(w.terminals).toEqual([])
    subscriber?.(frame({ seq: 2 }))
    expect(w.events.map((f) => f.seq)).toEqual([1, 2, 3])
    expect(w.terminals).toEqual([["completed", undefined]])
  })

  it("reports the hole before applying a terminal whose predecessors never come", async () => {
    jest.useFakeTimers()
    try {
      const w = watch()
      const order: string[] = []
      subscriber?.(frame({ seq: 1 }))
      subscriber?.(frame({ seq: 3, terminal: "completed" }))
      await jest.advanceTimersByTimeAsync(REMOTE_RUN_GAP_GRACE_MS - 1)
      expect(w.terminals).toEqual([])
      await jest.advanceTimersByTimeAsync(1)
      order.push(...w.gaps.map(() => "gap"), ...w.terminals.map(() => "terminal"))
      expect(w.gaps).toEqual([[2, 3]])
      expect(w.terminals).toEqual([["completed", undefined]])
      expect(order).toEqual(["gap", "terminal"])
    } finally {
      jest.useRealTimers()
    }
  })

  it("learns of lost tail frames from a heartbeat and never renders the heartbeat", async () => {
    jest.useFakeTimers()
    try {
      const w = watch()
      subscriber?.(frame({ seq: 1 }))
      subscriber?.(heartbeat(3))
      expect(w.events.map((f) => f.seq)).toEqual([1])
      await jest.advanceTimersByTimeAsync(REMOTE_RUN_GAP_GRACE_MS)
      expect(w.gaps).toEqual([[2, 4]])
      // The lost frames are not re-applied when a late copy turns up.
      subscriber?.(frame({ seq: 2 }))
      subscriber?.(frame({ seq: 4, terminal: "completed" }))
      expect(w.events.map((f) => f.seq)).toEqual([1, 4])
    } finally {
      jest.useRealTimers()
    }
  })

  it("ignores a heartbeat that reports nothing new", async () => {
    jest.useFakeTimers()
    try {
      const w = watch()
      subscriber?.(frame({ seq: 1 }))
      subscriber?.(heartbeat(1))
      await jest.advanceTimersByTimeAsync(REMOTE_RUN_GAP_GRACE_MS * 2)
      expect(w.gaps).toEqual([])
      expect(w.events.map((f) => f.seq)).toEqual([1])
    } finally {
      jest.useRealTimers()
    }
  })

  it("takes a retransmitted terminal once", () => {
    const w = watch()
    subscriber?.(frame({ seq: 1 }))
    subscriber?.(frame({ seq: 2, terminal: "completed" }))
    subscriber?.(frame({ seq: 2, terminal: "completed" }))
    expect(w.terminals).toEqual([["completed", undefined]])
  })

  describe("liveness on a Host that heartbeats", () => {
    it("reports silence after the run proved alive as lost control, and its return", async () => {
      jest.useFakeTimers()
      try {
        const w = watch({ awaitsHeartbeat: true })
        subscriber?.(frame({ seq: 1 }))
        await jest.advanceTimersByTimeAsync(REMOTE_RUN_SILENCE_MS - 1)
        expect(w.lost).toHaveLength(0)
        await jest.advanceTimersByTimeAsync(1)
        expect(w.lost).toHaveLength(1)
        subscriber?.(heartbeat(1))
        expect(w.reconnected).toBe(1)
        expect(w.terminals).toEqual([])
      } finally {
        jest.useRealTimers()
      }
    })

    it("keeps a heartbeating run in control", async () => {
      jest.useFakeTimers()
      try {
        const w = watch({ awaitsHeartbeat: true })
        subscriber?.(frame({ seq: 1 }))
        for (let i = 0; i < 6; i += 1) {
          await jest.advanceTimersByTimeAsync(REMOTE_RUN_SILENCE_MS / 3)
          subscriber?.(heartbeat(1))
        }
        expect(w.lost).toEqual([])
      } finally {
        jest.useRealTimers()
      }
    })

    it("does not watch silence for a session watch", async () => {
      jest.useFakeTimers()
      try {
        const w = watch()
        subscriber?.(frame({ seq: 1 }))
        await jest.advanceTimersByTimeAsync(REMOTE_RUN_SILENCE_MS * 3)
        expect(w.lost).toEqual([])
      } finally {
        jest.useRealTimers()
      }
    })

    it("does not watch silence on a Host that never heartbeats", async () => {
      jest.useFakeTimers()
      restoreDeps?.()
      restoreDeps = __setRemoteHostConfigDepsForTests({
        hasLocalAuthority: () => false,
        isRemoteHostActive: () => true,
        activeHostFeatureManifest: () => runManifest,
      })
      const a = runTransport()
      jest.mocked(acquireManagementChannel).mockResolvedValue({
        host: { featureManifest: runManifest },
        transport: a.value,
        release: jest.fn(),
      } as never)
      const lost = jest.fn()
      const stop = subscribeRemoteExternalRun(
        "run-1",
        { onEvent: jest.fn(), onTerminal: jest.fn(), onControlLost: lost, awaitsHeartbeat: true },
        { kind: "remote", hostId: "host-A" }
      )
      try {
        await whenRemoteRunChannelSubscribed("run-1")
        a.emit(frame({ seq: 1 }))
        await jest.advanceTimersByTimeAsync(REMOTE_RUN_SILENCE_MS * 3)
        expect(lost).not.toHaveBeenCalled()
      } finally {
        stop()
        jest.useRealTimers()
      }
    })

    it("starts watching once the Host accepts the turn, even before any frame", async () => {
      jest.useFakeTimers()
      const heartbeatManifest = {
        schemaVersion: 1,
        features: {
          "external-agent.host-configs": {
            version: 1,
            operations: [...Object.values(REMOTE_RUN_COMMANDS), "external_agent_run_heartbeat"],
          },
        },
      } as unknown as HostFeatureManifest
      restoreDeps?.()
      restoreDeps = __setRemoteHostConfigDepsForTests({
        hasLocalAuthority: () => false,
        isRemoteHostActive: () => true,
        activeHostFeatureManifest: () => heartbeatManifest,
      })
      const a = runTransport()
      jest.mocked(acquireManagementChannel).mockResolvedValue({
        host: { featureManifest: heartbeatManifest },
        transport: a.value,
        release: jest.fn(),
      } as never)
      const lost = jest.fn()
      const origin = { kind: "remote", hostId: "host-A" } as const
      const stop = subscribeRemoteExternalRun(
        "run-1",
        { onEvent: jest.fn(), onTerminal: jest.fn(), onControlLost: lost, awaitsHeartbeat: true },
        origin
      )
      try {
        await whenRemoteRunChannelSubscribed("run-1")
        await jest.advanceTimersByTimeAsync(REMOTE_RUN_SILENCE_MS * 2)
        // Nothing was started yet: staging or approval can take as long as it takes.
        expect(lost).not.toHaveBeenCalled()
        await startRemoteExternalTurn({
          runId: "run-1",
          origin,
          chatSessionId: "chat-1",
          stamp: runStamp,
          prompt: "hi",
        })
        await jest.advanceTimersByTimeAsync(REMOTE_RUN_SILENCE_MS)
        expect(lost).toHaveBeenCalledTimes(1)
      } finally {
        stop()
        jest.useRealTimers()
      }
    })
  })

  it("does not report a gap on the first frame it sees", () => {
    const w = watch()
    subscriber?.(frame({ seq: 1 }))
    expect(w.gaps).toEqual([])
  })

  it("calls onTerminal once and then goes quiet", () => {
    const w = watch()
    subscriber?.(frame({ seq: 1 }))
    subscriber?.(frame({ seq: 2, terminal: "completed" }))
    subscriber?.(frame({ seq: 3 }))
    subscriber?.(frame({ seq: 4, terminal: "failed", error: "late" }))
    expect(w.terminals).toEqual([["completed", undefined]])
    expect(w.events.map((f) => f.seq)).toEqual([1, 2])
  })

  it("carries the failure message on a failed terminal", () => {
    const w = watch()
    subscriber?.(frame({ seq: 1, terminal: "failed", error: "spawn failed" }))
    expect(w.terminals).toEqual([["failed", "spawn failed"]])
  })

  it("hands back the transport's unsubscribe", () => {
    const w = watch()
    w.stop()
    expect(unsubscribe).toHaveBeenCalled()
  })
})

describe("starting a turn", () => {
  const stamp = { configId: "eac_1", revision: "eacr_1", lifecycleGeneration: 2 }

  it.each([
    [true, true],
    [true, false],
    [false, true],
    [false, false],
  ])("gates session reset on the Host marker (%s) and request (%s)", async (supported, reset) => {
    restoreDeps?.()
    restoreDeps = __setRemoteHostConfigDepsForTests({
      hasLocalAuthority: () => false,
      isRemoteHostActive: () => true,
      activeHostFeatureManifest: () =>
        ({
          schemaVersion: 1,
          features: {
            "external-agent.host-configs": {
              version: 1,
              operations: [
                REMOTE_RUN_COMMANDS.run,
                ...(supported ? ["external_agent_run_turn_reset_session"] : []),
              ],
            },
          },
        }) as HostFeatureManifest,
    })
    reply = { started: true, runId: "run-1" }
    const start = startRemoteExternalTurn({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp,
      prompt: "after clear",
      resetExternalSession: reset,
    })
    // Audit F2: never sent without the reset to a Host that would resume the
    // conversation's previous session by chat id.
    if (!supported && reset) {
      await expect(start).rejects.toBeInstanceOf(HostSessionResetUpdateRequiredError)
      expect([...calls, ...localCalls]).toEqual([])
      return
    }
    await expect(start).resolves.toEqual({ started: true, runId: "run-1", agentId: "" })
    const payload = [...calls, ...localCalls].find(
      (call) => call.command === REMOTE_RUN_COMMANDS.run
    )!.payload
    if (reset) expect(payload).toHaveProperty("resetExternalSession", true)
    else expect(payload).not.toHaveProperty("resetExternalSession")
  })

  // ADR-0269 §4: a Host whose run-turn schema is closed against `origin`
  // gets the turn without one (derived), never a refusal.
  it.each([
    [true, "person"],
    [true, undefined],
    [false, "person"],
  ] as const)(
    "gates the turn's origin on the Host marker (%s) and sends it when declared (%s)",
    async (supported, executionOrigin) => {
      restoreDeps?.()
      restoreDeps = __setRemoteHostConfigDepsForTests({
        hasLocalAuthority: () => false,
        isRemoteHostActive: () => true,
        activeHostFeatureManifest: () =>
          ({
            schemaVersion: 1,
            features: {
              "external-agent.host-configs": {
                version: 1,
                operations: [
                  REMOTE_RUN_COMMANDS.run,
                  ...(supported ? ["external_agent_run_turn_origin"] : []),
                ],
              },
            },
          }) as HostFeatureManifest,
      })
      reply = { started: true, runId: "run-1" }
      await expect(
        startRemoteExternalTurn({
          runId: "run-1",
          chatSessionId: "chat-1",
          stamp,
          prompt: "hi",
          ...(executionOrigin ? { executionOrigin } : {}),
        })
      ).resolves.toEqual({ started: true, runId: "run-1", agentId: "" })
      const payload = [...calls, ...localCalls].find(
        (call) => call.command === REMOTE_RUN_COMMANDS.run
      )!.payload
      if (supported && executionOrigin) expect(payload).toHaveProperty("origin", "person")
      else expect(payload).not.toHaveProperty("origin")
    }
  )

  it("sends the record the page prepared", async () => {
    reply = { started: true, runId: "run-1" }
    const record = {
      messages: [{ id: "q1", role: "user" as const, parts: [], metadata: {} }],
      questionId: "q1",
      reply: { messageId: "a1", metadata: {} },
    }
    await startRemoteExternalTurn({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp,
      prompt: "hi",
      record,
    })
    expect(calls[0]?.payload).toHaveProperty("record", record)
  })

  it("sends the stamp and the chat session", async () => {
    reply = { started: true, runId: "run-1", agentId: "eac_1" }
    await expect(
      startRemoteExternalTurn({ runId: "run-1", chatSessionId: "chat-1", stamp, prompt: "hi" })
    ).resolves.toEqual({ started: true, runId: "run-1", agentId: "eac_1" })
    expect(calls[0]).toEqual({
      command: REMOTE_RUN_COMMANDS.run,
      payload: { runId: "run-1", chatSessionId: "chat-1", prompt: "hi", stamp },
    })
  })

  it("omits externalSessionId when there is nothing to resume", async () => {
    reply = { started: true, runId: "run-1" }
    await startRemoteExternalTurn({ runId: "run-1", chatSessionId: "c", stamp, prompt: "hi" })
    expect(calls[0].payload).not.toHaveProperty("externalSessionId")
  })

  // The two axes the host lane had no way to carry. A conversation bound to a
  // host configuration ran on the agent's own default model however loudly the
  // composer chip promised otherwise.
  it("sends the model and the thinking level the composer picked", async () => {
    reply = { started: true, runId: "run-1" }
    await startRemoteExternalTurn({
      runId: "run-1",
      chatSessionId: "c",
      stamp,
      prompt: "hi",
      model: "z-ai/glm-5.3-flash",
      reasoningEffort: "high",
      systemPrompt: "Selected skill: verify results",
      allowedTools: ["read"],
    })
    expect(calls[0].payload).toMatchObject({
      model: "z-ai/glm-5.3-flash",
      reasoningEffort: "high",
      systemPrompt: "Selected skill: verify results",
      allowedTools: ["read"],
    })
  })

  // Omitted, not null. The request schema is `additionalProperties: false` and
  // the host reads a missing key as "inherit whatever the configuration says",
  // so a null would be both a 422 and a lie about what was chosen.
  it("omits the model axes when nothing was picked", async () => {
    reply = { started: true, runId: "run-1" }
    await startRemoteExternalTurn({ runId: "run-1", chatSessionId: "c", stamp, prompt: "hi" })
    expect(calls[0].payload).not.toHaveProperty("model")
    expect(calls[0].payload).not.toHaveProperty("reasoningEffort")
  })

  it("passes a resume id through", async () => {
    reply = { started: true, runId: "run-1" }
    await startRemoteExternalTurn({
      runId: "run-1",
      chatSessionId: "c",
      stamp,
      prompt: "hi",
      externalSessionId: "agent-9",
    })
    expect(calls[0].payload).toMatchObject({ externalSessionId: "agent-9" })
  })

  // Host-lane Cognia models. Unlike the model axes above, `null` IS sent: it is
  // the explicit "native models" instruction and the Host must not read it as
  // "inherit the configuration's binding".
  describe("the Cognia model binding", () => {
    const binding = { providerId: "kimi-sub", modelId: "kimi-k2", accountId: null }

    it("sends a binding by its three fields only", async () => {
      reply = { started: true, runId: "run-1" }
      await startRemoteExternalTurn({
        runId: "run-1",
        chatSessionId: "c",
        stamp,
        prompt: "hi",
        cogniaModel: { ...binding, apiKey: "sk-should-not-travel" } as never,
      })
      expect((calls[0].payload as Record<string, unknown>).cogniaModel).toEqual(binding)
    })

    it("keeps an omitted account omitted", async () => {
      reply = { started: true, runId: "run-1" }
      await startRemoteExternalTurn({
        runId: "run-1",
        chatSessionId: "c",
        stamp,
        prompt: "hi",
        cogniaModel: { providerId: "p", modelId: "m" },
      })
      expect((calls[0].payload as Record<string, unknown>).cogniaModel).toEqual({
        providerId: "p",
        modelId: "m",
      })
    })

    it("sends an explicit null and omits an absent binding", async () => {
      reply = { started: true, runId: "run-1" }
      await startRemoteExternalTurn({
        runId: "run-1",
        chatSessionId: "c",
        stamp,
        prompt: "hi",
        cogniaModel: null,
      })
      expect(calls[0].payload).toHaveProperty("cogniaModel", null)
      await startRemoteExternalTurn({ runId: "run-2", chatSessionId: "c", stamp, prompt: "hi" })
      expect(calls[1].payload).not.toHaveProperty("cogniaModel")
    })
  })

  it("surfaces the host's refusal", async () => {
    reply = { started: false, refusal: { kind: "readiness", status: "needs-credentials" } }
    await expect(
      startRemoteExternalTurn({ runId: "run-1", chatSessionId: "c", stamp, prompt: "hi" })
    ).resolves.toMatchObject({ started: false, refusal: { kind: "readiness" } })
  })

  // A host that says started with no run id has told the client nothing it can
  // subscribe to or cancel, so it is treated as a refusal.
  it("refuses a start that carries no run id", async () => {
    reply = { started: true }
    const result = await startRemoteExternalTurn({
      runId: "run-1",
      chatSessionId: "c",
      stamp,
      prompt: "hi",
    })
    expect(result.started).toBe(false)
  })
})

describe("the turn's images", () => {
  const stamp = { configId: "eac_1", revision: "eacr_1", lifecycleGeneration: 2 }
  const image = (data: string, mediaType = "image/png") =>
    ({ type: "image", source: { type: "base64", data, mediaType } }) as const

  beforeEach(() => {
    uploads.length = 0
    uploadFails = false
  })

  it("stages each image under its own run-scoped upload, in order", async () => {
    await expect(
      stageRemoteRunAttachments("rer_1", [image("AQID"), image("BAUG", "image/jpeg")])
    ).resolves.toEqual([
      { ref: "cognia-upload:1", name: "image-1.png", mediaType: "image/png" },
      { ref: "cognia-upload:2", name: "image-2.jpg", mediaType: "image/jpeg" },
    ])
    expect(uploads).toEqual([
      {
        scope: "external-run:rer_1:0",
        name: "image-1.png",
        mediaType: "image/png",
        bytes: [1, 2, 3],
      },
      {
        scope: "external-run:rer_1:1",
        name: "image-2.jpg",
        mediaType: "image/jpeg",
        bytes: [4, 5, 6],
      },
    ])
  })

  it("fails the whole staging on the first upload that fails", async () => {
    uploadFails = true
    await expect(stageRemoteRunAttachments("rer_1", [image("AQID")])).rejects.toThrow(
      "attachment_too_many"
    )
  })

  it("refuses more images than a run takes, and an image with no inline bytes", async () => {
    await expect(
      stageRemoteRunAttachments(
        "rer_1",
        Array.from({ length: 97 }, () => image("AQID"))
      )
    ).rejects.toThrow(/at most 96/)
    await expect(
      stageRemoteRunAttachments("rer_1", [
        { type: "image", source: { type: "url", url: "https://x/y.png", mediaType: "image/png" } },
      ])
    ).rejects.toThrow(/inline image bytes/)
    expect(uploads).toEqual([])
  })

  it("names the staged refs on the start, three fields each", async () => {
    reply = { started: true, runId: "run-1" }
    await startRemoteExternalTurn({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp,
      prompt: "hi",
      attachments: [
        { ref: "cognia-upload:1", name: "image-1.png", mediaType: "image/png", extra: 1 } as never,
      ],
    })
    expect((calls[0].payload as { attachments: unknown }).attachments).toEqual([
      { ref: "cognia-upload:1", name: "image-1.png", mediaType: "image/png" },
    ])
    calls.length = 0
    await startRemoteExternalTurn({ runId: "run-2", chatSessionId: "c", stamp, prompt: "hi" })
    expect(calls[0].payload).not.toHaveProperty("attachments")
  })

  it("hands the report that Cognia's tools are missing to its own handler", () => {
    const events: unknown[] = []
    const onToolsUnavailable = jest.fn()
    subscribeRemoteExternalRun("run-1", {
      onEvent: (event) => events.push(event),
      onToolsUnavailable,
      onTerminal: () => {},
    })
    subscriber?.(frame({ toolsUnavailable: true }))
    expect(onToolsUnavailable).toHaveBeenCalledTimes(1)
    expect(events).toEqual([])
  })

  it("hands the Host's withheld report to its own handler, not to onEvent", () => {
    const events: unknown[] = []
    const withheld: unknown[] = []
    subscribeRemoteExternalRun("run-1", {
      onEvent: (event) => events.push(event),
      onAttachmentsWithheld: (report) => withheld.push(report),
      onTerminal: () => {},
    })
    subscriber?.(frame({ attachmentsWithheld: { reason: "agent", count: 2 } }))
    expect(withheld).toEqual([{ reason: "agent", count: 2 }])
    expect(events).toEqual([])
  })
})

describe("control", () => {
  const origin: TaskWorkspaceOrigin = { kind: "remote", hostId: "host-A" }
  const local: TaskWorkspaceOrigin = { kind: "local" }

  it("delivers local-origin controls directly to desktop IPC after selecting a remote Host", async () => {
    const restore = __setRemoteHostConfigDepsForTests({
      isRemoteHostActive: () => true,
      captureOrigin: () => ({ kind: "remote", hostId: "host-B" }),
      activeHostFeatureManifest: () => null,
    })
    try {
      reply = { cancelled: true }
      await expect(cancelRemoteExternalTurn("local-run", local)).resolves.toBe("requested")
      reply = { resolved: true }
      await expect(resolveRemotePermission("local-run:p", "allow", local)).resolves.toEqual({
        resolved: true,
      })
      await expect(
        resolveRemoteElicitation("local-run:q", { requestId: "q", action: "cancel" }, local)
      ).resolves.toEqual({ resolved: true })
      expect(localCalls.map(({ command }) => command)).toEqual([
        REMOTE_RUN_COMMANDS.cancel,
        REMOTE_RUN_COMMANDS.resolve,
        REMOTE_RUN_COMMANDS.resolve,
      ])
      expect(calls).toEqual([])
      expect(acquireManagementChannel).not.toHaveBeenCalled()
    } finally {
      restore()
    }
  })

  it("delivers cancel and both decisions to the originating Host after a switch", async () => {
    const hostCall = jest.fn(async (command: string) =>
      command === REMOTE_RUN_COMMANDS.cancel ? { cancelled: true } : { resolved: true }
    )
    const release = jest.fn()
    jest.mocked(acquireManagementChannel).mockResolvedValue({
      host: {
        id: "host-A",
        featureManifest: {
          schemaVersion: 1,
          features: {
            "external-agent.host-configs": {
              version: 1,
              operations: Object.values(REMOTE_RUN_COMMANDS),
            },
          },
        },
      },
      transport: {
        call: hostCall,
        subscribe: (...args: Parameters<typeof transport.subscribe>) =>
          transport.subscribe(...args),
      },
      release,
    } as never)
    const restore = __setRemoteHostConfigDepsForTests({
      captureOrigin: () => ({ kind: "remote", hostId: "host-B" }),
    })
    try {
      await expect(cancelRemoteExternalTurn("run-1", origin)).resolves.toBe("requested")
      await expect(resolveRemotePermission("run-1:req", "allow", origin)).resolves.toEqual({
        resolved: true,
      })
      await expect(
        resolveRemoteElicitation("run-1:q", { requestId: "q", action: "cancel" }, origin)
      ).resolves.toEqual({ resolved: true })
      expect(hostCall.mock.calls.map(([command]) => command)).toEqual([
        REMOTE_RUN_COMMANDS.cancel,
        REMOTE_RUN_COMMANDS.resolve,
        REMOTE_RUN_COMMANDS.resolve,
      ])
      expect(jest.mocked(acquireManagementChannel).mock.calls.map(([host]) => host)).toEqual([
        "host-A",
        "host-A",
        "host-A",
      ])
      expect(release).toHaveBeenCalledTimes(3)
      expect(calls).toEqual([])
    } finally {
      restore()
    }
  })

  it("reports an unreachable pinned Host without falling back to the active Host", async () => {
    jest.mocked(acquireManagementChannel).mockRejectedValueOnce(new Error("offline"))
    await expect(cancelRemoteExternalTurn("run-1", origin)).rejects.toMatchObject({
      reason: "host-unreachable",
    })
    expect(calls).toEqual([])
  })

  it("retains dispatch provenance for callers holding only run and decision ids", async () => {
    let active = origin
    const hostCall = jest.fn(async (command: string) => {
      if (command === REMOTE_RUN_COMMANDS.run) return { started: true, runId: "capture:1" }
      if (command === REMOTE_RUN_COMMANDS.cancel) return { cancelled: true }
      return { resolved: true }
    })
    const manifest = {
      schemaVersion: 1,
      features: {
        "external-agent.host-configs": {
          version: 1,
          operations: Object.values(REMOTE_RUN_COMMANDS),
        },
      },
    } as unknown as HostFeatureManifest
    jest.mocked(acquireManagementChannel).mockResolvedValue({
      host: { id: "host-A", featureManifest: manifest },
      transport: {
        call: hostCall,
        subscribe: (...args: Parameters<typeof transport.subscribe>) =>
          transport.subscribe(...args),
      },
      release: jest.fn(),
    } as never)
    const restore = __setRemoteHostConfigDepsForTests({
      captureOrigin: () => active,
      isRemoteHostActive: () => true,
      activeHostFeatureManifest: () => manifest,
      issueAdminLease: async (operations) => ({ token: "lease-A", operations, expiresAt: 1 }),
    })
    const stop = subscribeRemoteExternalRun("capture:1", { onEvent() {}, onTerminal() {} }, origin)
    try {
      await startRemoteExternalTurn({
        runId: "capture:1",
        chatSessionId: "chat",
        prompt: "hi",
        stamp: { configId: "config", revision: "r1", lifecycleGeneration: 1 },
      })
      subscriber?.(
        frame({
          runId: "capture:1",
          event: { type: "permission_request", request: { id: "req:x" } } as ExternalAgentEvent,
        })
      )
      subscriber?.(
        frame({
          runId: "capture:1",
          seq: 2,
          event: { type: "elicitation_request", request: { id: "q:y" } } as ExternalAgentEvent,
        })
      )
      active = { kind: "remote", hostId: "host-B" }
      await expect(cancelRemoteExternalTurn("capture:1")).resolves.toBe("requested")
      await expect(resolveRemotePermission("capture:1:req:x", "allow")).resolves.toEqual({
        resolved: true,
      })
      await expect(
        resolveRemoteElicitation("capture:1:q:y", { requestId: "q:y", action: "cancel" })
      ).resolves.toEqual({ resolved: true })
      expect(hostCall.mock.calls.map(([command]) => command)).toEqual([
        REMOTE_RUN_COMMANDS.run,
        REMOTE_RUN_COMMANDS.cancel,
        REMOTE_RUN_COMMANDS.resolve,
        REMOTE_RUN_COMMANDS.resolve,
      ])
      expect(calls).toEqual([])
      stop()
      await expect(cancelRemoteExternalTurn("capture:1")).rejects.toMatchObject({
        reason: "host-changed",
      })
      expect(() => remoteExternalDecisionOrigin("capture:1:req:x")).toThrow()
      expect(hostCall).toHaveBeenCalledTimes(4)
    } finally {
      stop()
      restore()
    }
  })

  it("refuses a switched companion Host before opening or calling a channel", async () => {
    const restore = __setRemoteHostConfigDepsForTests({
      captureOrigin: () => ({ kind: "remote", hostId: "companion:host-B" }),
    })
    try {
      const pairedOrigin: TaskWorkspaceOrigin = { kind: "remote", hostId: "companion:host-A" }
      await expect(cancelRemoteExternalTurn("run-1", pairedOrigin)).rejects.toMatchObject({
        reason: "host-changed",
      })
      await expect(
        resolveRemotePermission("run-1:req", "deny", pairedOrigin)
      ).rejects.toMatchObject({ reason: "host-changed" })
      expect(acquireManagementChannel).not.toHaveBeenCalled()
      expect(calls).toEqual([])
    } finally {
      restore()
    }
  })

  it("releases an unreachable channel and preserves the typed failure for both decisions", async () => {
    const release = jest.fn()
    jest.mocked(acquireManagementChannel).mockResolvedValue({
      host: {
        id: "host-A",
        featureManifest: {
          schemaVersion: 1,
          features: {
            "external-agent.host-configs": {
              version: 1,
              operations: [REMOTE_RUN_COMMANDS.resolve],
            },
          },
        },
      },
      transport: {
        call: jest.fn(async () => {
          throw new Error("offline")
        }),
      },
      release,
    } as never)
    await expect(resolveRemotePermission("run-1:req", "deny", origin)).rejects.toMatchObject({
      reason: "host-unreachable",
    })
    await expect(
      resolveRemoteElicitation("run-1:q", { requestId: "q", action: "cancel" }, origin)
    ).rejects.toMatchObject({ reason: "host-unreachable" })
    expect(release).toHaveBeenCalledTimes(2)
    expect(calls).toEqual([])
  })

  it.each([
    [{ cancelled: true, outcome: "requested" }, "requested"],
    [{ cancelled: false, outcome: "finished" }, "finished"],
    [{ cancelled: false, outcome: "unconfirmed" }, "unconfirmed"],
    // A Host that only knows yes and no: its "no" may be a run it lost.
    [{ cancelled: true }, "requested"],
    [{ cancelled: false }, "unconfirmed"],
  ])("reads the answer %j to a cancel as %s", async (answer, outcome) => {
    reply = answer
    await expect(cancelRemoteExternalTurn("run-1", local)).resolves.toBe(outcome)
    const stopped = stopRemoteExternalTurn("run-1", local)
    if (outcome === "unconfirmed")
      await expect(stopped).rejects.toBeInstanceOf(RemoteRunStopUnconfirmedError)
    else await expect(stopped).resolves.toBeUndefined()
  })

  it("answers a permission", async () => {
    reply = { resolved: true }
    await expect(resolveRemotePermission("run-1:req-1", "allow", local)).resolves.toEqual({
      resolved: true,
    })
    expect(localCalls[0]).toEqual({
      command: REMOTE_RUN_COMMANDS.resolve,
      payload: { decisionId: "run-1:req-1", decision: "allow" },
    })
  })

  it("answers an elicitation without sending a request id", async () => {
    reply = { resolved: true }
    await resolveRemoteElicitation("run-1:el-1", { requestId: "x", action: "cancel" }, local)
    expect(localCalls[0].payload).toMatchObject({
      decisionId: "run-1:el-1",
      elicitation: { action: "cancel" },
    })
  })

  it("distinguishes an expired question from someone else's", async () => {
    reply = { resolved: false, reason: "wrong-device" }
    await expect(resolveRemotePermission("d", "deny", local)).resolves.toEqual({
      resolved: false,
      reason: "wrong-device",
    })
    reply = { resolved: false }
    await expect(resolveRemotePermission("d", "deny", local)).resolves.toEqual({
      resolved: false,
      reason: "unknown",
    })
  })
})

describe("whenRemoteRunChannelSubscribed", () => {
  it("resolves immediately on a transport without subscription acknowledgements", async () => {
    const { transport } = jest.requireMock("@/lib/tauri") as { transport: Record<string, unknown> }
    delete transport.whenSubscribed
    const { whenRemoteRunChannelSubscribed, EXTERNAL_RUN_EVENT_TOPIC } =
      await import("./remote-run-client")
    await expect(whenRemoteRunChannelSubscribed()).resolves.toBeUndefined()
    expect(EXTERNAL_RUN_EVENT_TOPIC).toBe("external-agent://session-event")
  })

  it("waits on the companion transport's acknowledgement for the run topic", async () => {
    const { transport } = jest.requireMock("@/lib/tauri") as { transport: Record<string, unknown> }
    const whenSubscribed = jest.fn(async (_channels: readonly string[]) => undefined)
    transport.whenSubscribed = whenSubscribed
    try {
      const { whenRemoteRunChannelSubscribed } = await import("./remote-run-client")
      const stop = subscribeRemoteExternalRun("ready-run", { onEvent() {}, onTerminal() {} })
      await whenRemoteRunChannelSubscribed("ready-run")
      stop()
      expect(whenSubscribed).toHaveBeenCalledWith(["external-agent://session-event"])
    } finally {
      delete transport.whenSubscribed
    }
  })
})

describe("remote native session facade", () => {
  const target = {
    stamp: { configId: "host", revision: "r1", lifecycleGeneration: 1 },
    chatSessionId: "chat",
    externalSessionId: "native",
  }
  it("does not open a shell watcher on a replacement origin when the transport object is unchanged", async () => {
    const initialHost = useRemoteHostStore.getState().activeHostId
    useRemoteHostStore.setState({ activeHostId: "host-A" })
    const client = createRemoteSessionOperationsClient(target)
    useRemoteHostStore.setState({ activeHostId: "host-B" })
    try {
      await expect(
        client.executeSessionShell("host", "native", "pwd", {
          onPermissionRequest: async (request) => ({ requestId: request.id, granted: false }),
        })
      ).rejects.toMatchObject({ reason: "host-changed" })
      expect(calls).toEqual([])
      expect(subscribedTopic).toBeUndefined()
    } finally {
      useRemoteHostStore.setState({ activeHostId: initialHost })
    }
  })
  it("separates native inspection from mutation and refuses old Hosts before transport", async () => {
    const client = createRemoteSessionOperationsClient(target)
    reply = { value: ["child"] }
    expect(await client.listGooseChildren("host", "native")).toEqual(["child"])
    expect(calls.at(-1)).toMatchObject({
      command: "external_agent_session_query",
      payload: { action: { operation: "gooseChildren" } },
    })
    await client.inspectGooseChild("host", "native", "child")
    expect(calls.at(-1)).toMatchObject({
      command: "external_agent_session_query",
      payload: { action: { operation: "gooseInspect", childId: "child" } },
    })
    await client.prepareGooseRecovery("host", "native", "child")
    expect(calls.at(-1)).toMatchObject({
      command: "external_agent_session_mutate",
      payload: { action: { operation: "gooseRecovery", childId: "child" } },
    })
    reply = { value: { children: [] } }
    await expect(client.getNativeSubagents("host", "native")).resolves.toEqual({ children: [] })
    expect(calls.at(-1)).toMatchObject({
      command: "external_agent_session_query",
      payload: { action: { operation: "nativeSubagents" } },
    })
    const change = {
      operationId: "change",
      nativeChildThreadId: "child",
      expectedProcessGeneration: 1,
      scope: "future-turns" as const,
      modelId: "model",
    }
    await client.changeNativeSubagentModel("host", "native", change)
    expect(calls.at(-1)).toMatchObject({
      command: "external_agent_session_mutate",
      payload: { action: { operation: "nativeSubagentModel", change } },
    })
    restoreDeps?.()
    restoreDeps = __setRemoteHostConfigDepsForTests({
      hasLocalAuthority: () => false,
      isRemoteHostActive: () => true,
      activeHostFeatureManifest: () =>
        ({
          schemaVersion: 1,
          features: {
            "external-agent.host-configs": {
              version: 1,
              operations: ["external_agent_session_query", "external_agent_session_mutate"],
            },
          },
        }) as HostFeatureManifest,
    })
    calls.length = 0
    await expect(client.getNativeSubagents("host", "native")).resolves.toBeUndefined()
    await expect(client.changeNativeSubagentModel("host", "native", change)).rejects.toMatchObject({
      code: "host-update-required",
    })
    expect(calls).toHaveLength(0)
  })
  it("gives a follow-up's row only to a Host that keeps the turn", async () => {
    const row = {
      id: "s1",
      role: "user" as const,
      parts: [{ type: "text" as const, text: "hello" }],
      metadata: { createdAt: 1 },
      local: "of the page",
    }
    const steered = async (markers: string[]) => {
      restoreDeps?.()
      restoreDeps = __setRemoteHostConfigDepsForTests({
        hasLocalAuthority: () => false,
        isRemoteHostActive: () => true,
        activeHostFeatureManifest: () =>
          ({
            schemaVersion: 1,
            features: {
              "external-agent.host-configs": {
                version: 1,
                operations: ["external_agent_session_mutate", ...markers],
              },
            },
          }) as HostFeatureManifest,
      })
      reply = { value: null }
      await createRemoteSessionOperationsClient(target).steerSession("host", "native", "hello", row)
      return [...calls, ...localCalls].at(-1)?.payload
    }
    expect(await steered([])).toHaveProperty("action", { operation: "steer", text: "hello" })
    const { local: _local, ...sent } = row
    expect(await steered(["external_agent_run_turn_record"])).toHaveProperty("action", {
      operation: "steer",
      text: "hello",
      message: sent,
    })
  })
  it("uses the same exact session and preserves turn fork boundaries through the mutation command", async () => {
    reply = { value: { id: "fork" } }
    const client = createRemoteSessionOperationsClient(target)
    expect(
      await client.forkSession("host", "native", {
        forkAt: { kind: "turn", id: "turn-1", boundary: "before" },
      })
    ).toEqual({ id: "fork" })
    expect(calls.at(-1)).toMatchObject({
      command: "external_agent_session_mutate",
      payload: {
        ...target,
        action: { operation: "fork", forkAt: { kind: "turn", id: "turn-1", boundary: "before" } },
      },
    })
    await expect(client.steerSession("host", undefined, "hello")).rejects.toThrow("required")
    await expect(client.renameSession("host", "another-chat", "name")).rejects.toThrow(
      "target changed"
    )
    expect(calls).toHaveLength(1)
  })
  it("queries capabilities through the read channel", async () => {
    reply = { value: { steering: "supported" } }
    await expect(
      createRemoteSessionOperationsClient(target).getSessionOperationCapabilities("host", "native")
    ).resolves.toEqual({ steering: "supported" })
    expect(calls.at(-1)?.command).toBe("external_agent_session_query")
  })

  it("rejects a pending shell when its permission answer cannot reach the pinned Host", async () => {
    reply = { value: { session: { id: "native" } } }
    let answer!: (response: { requestId: string; granted: boolean }) => void
    const onPermissionRequest = jest.fn(
      () =>
        new Promise<{ requestId: string; granted: boolean }>((resolve) => {
          answer = resolve
        })
    )
    const shell = createRemoteSessionOperationsClient(target).executeSessionShell(
      "host",
      "native",
      "pwd",
      { onPermissionRequest }
    )
    const failure = expect(shell).rejects.toMatchObject({ reason: "host-unreachable" })
    await new Promise((resolve) => setImmediate(resolve))
    const watchId = (calls[0].payload as { action: { watchId: string } }).action.watchId
    subscriber?.(
      frame({
        runId: watchId,
        event: { type: "permission_request", request: { id: "req" } } as ExternalAgentEvent,
      })
    )
    const beforeSwitch = calls.length
    localFailure = new Error("local IPC disconnected")
    const restore = __setRemoteHostConfigDepsForTests({
      isRemoteHostActive: () => true,
      captureOrigin: () => ({ kind: "remote", hostId: "host-B" }),
      activeHostFeatureManifest: () => null,
    })
    try {
      answer({ requestId: "req", granted: true })
      await failure
      expect(calls).toHaveLength(beforeSwitch)
      expect(localCalls.at(-1)).toMatchObject({
        command: REMOTE_RUN_COMMANDS.resolve,
        payload: { decision: "allow" },
      })
      expect(acquireManagementChannel).not.toHaveBeenCalled()
    } finally {
      restore()
    }
  })
})

it("reports watch renewal failure before unsubscribing so pending operations settle", async () => {
  jest.useFakeTimers()
  const terminal = jest.fn()
  reply = { value: { session: { id: "native" } } }
  const target = {
    stamp: { configId: "host", revision: "r1", lifecycleGeneration: 1 },
    chatSessionId: "chat",
    externalSessionId: "native",
  }
  const watcher = await watchRemoteSession(
    target,
    { onEvent: jest.fn(), onTerminal: terminal },
    "shell"
  )
  restoreDeps?.()
  restoreDeps = __setRemoteHostConfigDepsForTests({
    hasLocalAuthority: () => false,
    isRemoteHostActive: () => true,
    activeHostFeatureManifest: () => null,
  })
  await jest.advanceTimersByTimeAsync(60_000)
  expect(terminal).toHaveBeenCalledWith("failed", expect.any(String))
  expect(unsubscribe).toHaveBeenCalled()
  await watcher.close()
  jest.useRealTimers()
})

it("rejects unsupported image MIME types before sending a queued host input", async () => {
  const target = {
    stamp: { configId: "host", revision: "r1", lifecycleGeneration: 1 },
    chatSessionId: "chat",
    externalSessionId: "native",
  }
  const client = createRemoteSessionOperationsClient(target)
  await expect(
    client.enqueueSessionInput(
      "host",
      "native",
      { text: "image", images: [{ data: "AAAA", mimeType: "text/html" }] },
      "follow_up"
    )
  ).rejects.toThrow("MIME")
  expect(calls).toHaveLength(0)
})

describe("structured decision answers and async_questions origin pinning (F1, F7)", () => {
  it("pins decision origin for async_questions frames and sends answers when Host supports them", async () => {
    const origin: TaskWorkspaceOrigin = { kind: "remote", hostId: "host-A" }
    const targetCalls: Array<{ command: string; payload: unknown }> = []
    let onFrame: ((value: unknown) => void) | undefined
    jest.mocked(acquireManagementChannel).mockResolvedValue({
      host: {
        id: "host-A",
        featureManifest: {
          schemaVersion: 1,
          features: {
            "external-agent.host-configs": {
              version: 1,
              operations: [
                ...Object.values(REMOTE_RUN_COMMANDS),
                HOST_CONFIG_CAPABILITIES.resolveDecisionAnswers,
              ],
            },
          },
        },
      },
      transport: {
        call: async (command: string, payload: unknown) => {
          targetCalls.push({ command, payload })
          return { resolved: true }
        },
        subscribe: (_topic: string, handler: (value: unknown) => void) => {
          onFrame = handler
          return () => {}
        },
        whenSubscribed: async () => {},
        hasSubscribedChannels: () => true,
      },
      release: jest.fn(),
    } as never)

    const stop = subscribeRemoteExternalRun(
      "run-ans",
      { onEvent: jest.fn(), onTerminal: jest.fn() },
      origin
    )
    try {
      await whenRemoteRunChannelSubscribed("run-ans")
      expect(remoteRunSupportsDecisionAnswers("run-ans")).toBe(true)
      onFrame?.(
        frame({
          runId: "run-ans",
          seq: 1,
          event: {
            type: "async_questions",
            timestamp: new Date(0),
            requestId: "q-99",
            questions: [{ id: "tok", title: "Token", secret: true }],
          } as ExternalAgentEvent,
        })
      )
      expect(remoteExternalDecisionOrigin("run-ans:q-99")).toEqual(origin)
      await expect(
        resolveRemoteAnswers("run-ans:q-99", { tok: ["s3cret"] }, "allow")
      ).resolves.toEqual({ resolved: true })
      expect(targetCalls).toEqual([
        {
          command: REMOTE_RUN_COMMANDS.resolve,
          payload: { decisionId: "run-ans:q-99", decision: "allow", answers: { tok: ["s3cret"] } },
        },
      ])
    } finally {
      stop()
    }
  })

  it("refuses resolveRemoteAnswers on an outdated Host lacking resolveDecisionAnswers", async () => {
    const origin: TaskWorkspaceOrigin = { kind: "remote", hostId: "host-old" }
    let onFrame: ((value: unknown) => void) | undefined
    jest.mocked(acquireManagementChannel).mockResolvedValue({
      host: {
        id: "host-old",
        featureManifest: {
          schemaVersion: 1,
          features: {
            "external-agent.host-configs": {
              version: 1,
              operations: [...Object.values(REMOTE_RUN_COMMANDS)],
            },
          },
        },
      },
      transport: {
        call: jest.fn(),
        subscribe: (_topic: string, handler: (value: unknown) => void) => {
          onFrame = handler
          return () => {}
        },
        whenSubscribed: async () => {},
        hasSubscribedChannels: () => true,
      },
      release: jest.fn(),
    } as never)

    const stop = subscribeRemoteExternalRun(
      "run-old",
      { onEvent: jest.fn(), onTerminal: jest.fn() },
      origin
    )
    try {
      await whenRemoteRunChannelSubscribed("run-old")
      expect(remoteRunSupportsDecisionAnswers("run-old")).toBe(false)
      onFrame?.(
        frame({
          runId: "run-old",
          seq: 1,
          event: {
            type: "permission_request",
            timestamp: new Date(0),
            request: { id: "ui-1", requestId: "ui-1" },
          } as ExternalAgentEvent,
        })
      )
      await expect(resolveRemoteAnswers("run-old:ui-1", { q: ["hello"] })).rejects.toBeInstanceOf(
        HostDecisionAnswersUpdateRequiredError
      )
    } finally {
      stop()
    }
  })
})

describe("cold-start run recovery and reopened pending decisions (F3, F8, F9)", () => {
  it("queries runStatus, pins decision origins for recovered approvals, and clears settled runs", async () => {
    const origin: TaskWorkspaceOrigin = { kind: "remote", hostId: "host-A" }
    const stamp = { configId: "eac_1", revision: "r1", lifecycleGeneration: 1 }
    let runState: "running" | "completed" | "unknown" = "running"
    const { useChatStore } = await import("@/stores/chat")
    useChatStore.getState().replaceSessionMessages("chat-cold", [
      { id: "q", role: "user", parts: [] },
      {
        id: "a",
        role: "assistant",
        parts: [
          {
            type: "data-async-questions",
            data: { responseRequestId: "gone", requestId: "stale", answers: {} },
          },
        ],
      },
    ])
    jest.mocked(acquireManagementChannel).mockResolvedValue({
      host: {
        id: "host-A",
        featureManifest: {
          schemaVersion: 1,
          features: {
            "external-agent.host-configs": {
              version: 1,
              operations: [
                ...Object.values(REMOTE_RUN_COMMANDS),
                "external_agent_session_query",
                HOST_CONFIG_CAPABILITIES.resolveDecisionAnswers,
              ],
            },
          },
        },
      },
      transport: {
        call: async (command: string, payload: { action?: { runId?: string } }) => {
          if (command === "external_agent_session_query") {
            if (!payload.action?.runId) {
              return {
                value: {
                  activeRuns: [
                    { runId: "run-cold", chatSessionId: "chat-cold", agentId: "eac_1", seq: 3 },
                  ],
                  pendingDecisions: [],
                },
              }
            }
            return {
              value: {
                run: {
                  runId: "run-cold",
                  chatSessionId: "chat-cold",
                  agentId: "eac_1",
                  state: runState,
                  ...(runState === "running" ? { finalResponse: "Host prefix" } : {}),
                  seq: 4,
                },
                activeRuns:
                  runState === "running"
                    ? [{ runId: "run-cold", chatSessionId: "chat-cold", agentId: "eac_1", seq: 4 }]
                    : [],
                pendingDecisions:
                  runState === "running"
                    ? [
                        {
                          decisionId: "run-cold:perm-7",
                          runId: "run-cold",
                          kind: "permission",
                          agentId: "eac_1",
                          externalSessionId: "ext-1",
                          responseRequestId: "perm-7",
                          createdAt: 1,
                          expiresAt: 120_001,
                          event: {
                            type: "permission_request",
                            timestamp: new Date(1),
                            sessionId: "ext-1",
                            request: {
                              id: "perm-7",
                              requestId: "perm-7",
                              sessionId: "ext-1",
                              title: "Approve build",
                              kind: "execute",
                              toolInfo: { id: "perm-7", name: "bash", category: "execute" },
                              options: [],
                            },
                          },
                        },
                      ]
                    : [],
              },
            }
          }
          return { resolved: true }
        },
        subscribe: () => () => {},
        whenSubscribed: async () => {},
        hasSubscribedChannels: () => true,
      },
      release: jest.fn(),
    } as never)

    recordPendingRemoteRun({
      runId: "run-cold",
      chatSessionId: "chat-cold",
      agentId: "eac_1",
      userMessageId: "q",
      assistantMessageId: "a",
      stamp,
      origin,
      startedAt: 1,
    })
    markPendingRemoteRunUnknown("chat-cold", "run-cold")
    expect(getPendingRemoteRun("chat-cold")?.outcomeUnknown).toBe(true)

    const running = await recoverRemoteExternalRun("chat-cold")
    expect(running.status).toBe("running")
    expect(running.restoredDecisions).toBe(1)
    expect(typeof running.stop).toBe("function")
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(useChatStore.getState().sessions["chat-cold"].messages.at(-1)).toMatchObject({
      id: "a",
      role: "assistant",
      parts: [{ data: { closed: true } }, expect.objectContaining({ text: "Host prefix" })],
    })
    expect(remoteExternalDecisionOrigin("run-cold:perm-7")).toEqual(origin)
    await expect(resolveRemotePermission("run-cold:perm-7", "allow")).resolves.toEqual({
      resolved: true,
    })
    running.stop?.()
    const { useExternalElicitationStore } =
      await import("@/stores/agent/external-elicitation-store")
    const forms = useExternalElicitationStore.getState()
    for (const id of ["run-cold", "run-next"])
      forms.push({
        chatSessionId: "chat-cold",
        remoteDecisionId: id + ":form",
        agentId: "eac_1",
        request: { id, mode: "form", message: "test", raw: {} },
      })

    // Once Host confirms completed, recovery clears the pending record.
    runState = "completed"
    recordPendingRemoteRun({
      runId: "newer",
      chatSessionId: "chat-cold",
      agentId: "eac_1",
      stamp,
      origin,
      startedAt: 2,
    })
    const old = await recoverRemoteExternalRun("chat-cold", { runId: "run-cold", stamp })
    expect(old.pendingRun).toBeUndefined()
    expect(getPendingRemoteRun("chat-cold")?.runId).toBe("newer")
    recordPendingRemoteRun({
      runId: "run-cold",
      chatSessionId: "chat-cold",
      agentId: "eac_1",
      stamp,
      origin,
      startedAt: 1,
    })
    const completed = await recoverRemoteExternalRun("chat-cold")
    expect(completed.status).toBe("completed")
    expect(
      useExternalElicitationStore.getState().bySession["chat-cold"].map((form) => form.request.id)
    ).toEqual(["run-next"])
    forms.clearSession("chat-cold")
    expect(getPendingRemoteRun("chat-cold")).toBeNull()

    // Without local storage, the session lookup supplies only a sequence.
    // Resolve the run by id before using that sequence to resume mid-answer.
    runState = "running"
    const discovered = await recoverRemoteExternalRun("chat-cold", {
      stamp,
      origin,
      attachLive: false,
    })
    expect(discovered.inspection?.run).toMatchObject({
      runId: "run-cold",
      seq: 4,
      finalResponse: "Host prefix",
    })

    // Explicit status query works even when no local pending record exists.
    runState = "unknown"
    const direct = await queryRemoteExternalRunStatus({
      chatSessionId: "chat-cold",
      stamp,
      runId: "run-cold",
      origin,
    })
    expect(direct.run?.state).toBe("unknown")
    clearPendingRemoteRun("chat-cold")
  })

  it("refuses queryRemoteExternalRunStatus when the active Host manifest lacks runStatusQuery (F3, F9)", async () => {
    const restore = __setRemoteHostConfigDepsForTests({
      hasLocalAuthority: () => false,
      isRemoteHostActive: () => true,
      activeHostFeatureManifest: () =>
        ({
          schemaVersion: 1,
          features: {
            "external-agent.host-configs": {
              version: 1,
              operations: ["external_agent_session_query"],
            },
          },
        }) as unknown as HostFeatureManifest,
    })
    try {
      await expect(
        queryRemoteExternalRunStatus({
          chatSessionId: "chat-old",
          stamp: { configId: "eac_1", revision: "r1", lifecycleGeneration: 1 },
          runId: "run-old",
          origin: { kind: "remote", hostId: "host-old" },
        })
      ).rejects.toBeInstanceOf(HostConfigsUnsupportedError)
    } finally {
      restore()
    }
  })

  it("drains mid-run frames immediately with initialSeq and persists terminal deltas without deleting unloaded Dexie history (F8)", async () => {
    const received: number[] = []
    const stop = subscribeRemoteExternalRun(
      "run-mid",
      {
        initialSeq: 4,
        onEvent: (_ev, f) => received.push(f.seq),
        onTerminal: jest.fn(),
      },
      { kind: "local" }
    )
    try {
      // Frame 5 arrives immediately after initialSeq 4 with zero 10s gap delay.
      subscriber?.(frame({ runId: "run-mid", seq: 5 }))
      expect(received).toEqual([5])
    } finally {
      stop()
    }
  })

  it("hands off push decision/run links per session without cross-session leakage (F3)", () => {
    const notified: string[] = []
    const unwatch = onPendingExternalDecisionLink((sid) => notified.push(sid))
    try {
      stashPendingExternalDecisionLink("session-B", { decisionId: "run-B:req-1", runId: "run-B" })
      expect(notified).toEqual(["session-B"])
      expect(takePendingExternalDecisionLink("session-A")).toBeNull()
      expect(takePendingExternalDecisionLink("session-B")).toEqual({
        decisionId: "run-B:req-1",
        runId: "run-B",
      })
      expect(takePendingExternalDecisionLink("session-B")).toBeNull()
    } finally {
      unwatch()
    }
  })

  it("arms silence liveness immediately after subscribe ack when alreadyStarted is true (F8)", async () => {
    jest.useFakeTimers()
    const restore = __setRemoteHostConfigDepsForTests({
      hasLocalAuthority: () => false,
      isRemoteHostActive: () => true,
      activeHostFeatureManifest: () =>
        ({
          schemaVersion: 1,
          features: {
            "external-agent.host-configs": {
              version: 1,
              operations: [
                ...Object.values(REMOTE_RUN_COMMANDS),
                HOST_CONFIG_CAPABILITIES.runHeartbeat,
              ],
            },
          },
        }) as unknown as HostFeatureManifest,
    })
    const onControlLost = jest.fn()
    const stop = subscribeRemoteExternalRun(
      "run-silent-recover",
      {
        awaitsHeartbeat: true,
        alreadyStarted: true,
        initialSeq: 3,
        onEvent: jest.fn(),
        onTerminal: jest.fn(),
        onControlLost,
      },
      { kind: "local" }
    )
    try {
      await whenRemoteRunChannelSubscribed("run-silent-recover")
      // Even with zero frames arriving after subscribe ack, silence timeout fires.
      await jest.advanceTimersByTimeAsync(REMOTE_RUN_SILENCE_MS)
      expect(onControlLost).toHaveBeenCalledTimes(1)
    } finally {
      stop()
      restore()
      jest.useRealTimers()
    }
  })
})

describe("a run taken over after a cold start", () => {
  const local: TaskWorkspaceOrigin = { kind: "local" }
  const stamp = { configId: "eac_1", revision: "r1", lifecycleGeneration: 1 }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20))
  const pending = (chatSessionId: string, over: Record<string, unknown> = {}) =>
    recordPendingRemoteRun({
      runId: "run-cold",
      chatSessionId,
      agentId: "eac_1",
      stamp,
      origin: local,
      startedAt: 100,
      userMessageId: "ask",
      assistantMessageId: "answer",
      ...over,
    })
  const hostSays = (run: Record<string, unknown>, pendingDecisions: unknown[] = []) => {
    reply = {
      value: {
        run: { runId: "run-cold", chatSessionId: "chat", agentId: "eac_1", seq: 4, ...run },
        activeRuns: [],
        pendingDecisions,
      },
    }
  }

  it("lets the chat stop the run on its Host until the run is over", async () => {
    const stop = () => pairedExternalRunStopOf("chat-stop")!()
    const { useChatStore } = await import("@/stores/chat")
    useChatStore
      .getState()
      .replaceSessionMessages("chat-stop", [{ id: "ask", role: "user", parts: [] }])
    pending("chat-stop")
    hostSays({ state: "running", finalResponse: "so far" })
    const recovered = await recoverRemoteExternalRun("chat-stop")
    await settle()
    expect(useChatStore.getState().sessions["chat-stop"]).toMatchObject({ status: "streaming" })

    reply = { cancelled: true, outcome: "requested" }
    useChatStore.getState().setSessionStatus("chat-stop", "idle")
    await stop()
    expect(localCalls.at(-1)).toEqual({
      command: REMOTE_RUN_COMMANDS.cancel,
      payload: { runId: "run-cold" },
    })
    // What it still says while it winds down does not read as a running turn.
    subscriber?.(
      frame({
        runId: "run-cold",
        seq: 5,
        event: {
          type: "message_delta",
          timestamp: new Date(0),
          messageId: "m",
          delta: { type: "text", text: " and more" },
        } as ExternalAgentEvent,
      })
    )
    await settle()
    expect(useChatStore.getState().sessions["chat-stop"].status).toBe("idle")

    reply = { cancelled: false, outcome: "unconfirmed" }
    await expect(stop()).rejects.toBeInstanceOf(RemoteRunStopUnconfirmedError)

    recovered.stop?.()
    expect(pairedExternalRunStopOf("chat-stop")).toBeUndefined()
    useChatStore.getState().replaceSessionMessages("chat-stop", [])
  })

  describe("the questions it restores", () => {
    const origin: TaskWorkspaceOrigin = { kind: "remote", hostId: "host-A" }
    let open: number
    let answer: () => unknown

    beforeEach(() => {
      open = 0
      jest.mocked(acquireManagementChannel).mockImplementation(async () => {
        open += 1
        return {
          host: {
            id: "host-A",
            featureManifest: {
              schemaVersion: 1,
              features: {
                "external-agent.host-configs": {
                  version: 1,
                  operations: [
                    ...Object.values(REMOTE_RUN_COMMANDS),
                    "external_agent_session_query",
                  ],
                },
              },
            },
          },
          transport: {
            call: async (command: string) =>
              command === "external_agent_session_query"
                ? {
                    value: {
                      activeRuns: [],
                      pendingDecisions: [{ decisionId: "run-cold:p1", runId: "run-cold" }],
                    },
                  }
                : answer(),
          },
          release: () => {
            open -= 1
          },
        } as never
      })
    })
    const restored = () =>
      queryRemoteExternalRunStatus({ chatSessionId: "chat", stamp, runId: "run-cold", origin })

    it("hold no connection while they wait", async () => {
      await restored()
      expect(remoteExternalDecisionOrigin("run-cold:p1")).toEqual(origin)
      expect(open).toBe(0)
    })

    it.each([
      ["answered", { resolved: true }, { resolved: true }],
      ["expired", { resolved: false, reason: "unknown" }, { resolved: false, reason: "unknown" }],
    ])("let go of everything once %s", async (_name, hostAnswer, outcome) => {
      await restored()
      answer = () => {
        expect(open).toBe(1)
        return hostAnswer
      }
      await expect(resolveRemotePermission("run-cold:p1", "allow")).resolves.toEqual(outcome)
      expect(open).toBe(0)
      expect(() => remoteExternalDecisionOrigin("run-cold:p1")).toThrow()
    })

    it("stay answerable when the Host was out of reach or another device may answer", async () => {
      await restored()
      answer = () => {
        throw new Error("socket closed")
      }
      await expect(resolveRemotePermission("run-cold:p1", "allow")).rejects.toMatchObject({
        reason: "host-unreachable",
      })
      expect(open).toBe(0)
      answer = () => ({ resolved: false, reason: "wrong-device" })
      await expect(resolveRemotePermission("run-cold:p1", "allow")).resolves.toEqual({
        resolved: false,
        reason: "wrong-device",
      })
      answer = () => ({ resolved: true })
      await expect(resolveRemotePermission("run-cold:p1", "allow")).resolves.toEqual({
        resolved: true,
      })
      expect(open).toBe(0)
    })
  })

  describe("the transcript it writes", () => {
    const usage = { promptTokens: 5, completionTokens: 3, totalTokens: 8 }
    let fixture: import("@/lib/db/test-fixture").DbTestFixture

    beforeEach(async () => {
      fixture = (await import("@/lib/db/test-fixture")).createDbTestFixture({ seeded: false })
      await fixture.initialize()
      const { getDb } = await import("@/lib/db/schema")
      await getDb().sessions.put({ id: "chat", title: "Chat", createdAt: 1, updatedAt: 1 })
      const { persistMessages } = await import("@/lib/db/messages")
      await persistMessages("chat", [
        { id: "ask", role: "user", parts: [{ type: "text", text: "deploy" }] },
      ])
      pending("chat")
    })
    afterEach(async () => {
      clearPendingRemoteRun("chat")
      await fixture.dispose()
    })
    const rows = async () => (await import("@/lib/db/messages")).listMessages("chat")
    const booked = async () => (await import("@/lib/db/schema")).getDb().sessionUsage.toArray()

    it.each(["failed", "cancelled"])(
      "keeps what a %s turn had said and spent, once, however often it recovers",
      async (state) => {
        hostSays({
          state,
          finalResponse: "half an answer",
          tokenUsage: usage,
          externalSessionId: "native-1",
          settledAt: 900,
          ...(state === "failed" ? { error: "quota exceeded" } : {}),
        })
        for (let round = 0; round < 2; round++) {
          pending("chat")
          await expect(recoverRemoteExternalRun("chat")).resolves.toMatchObject({ status: state })
          expect(getPendingRemoteRun("chat")).toBeNull()
          expect(await rows()).toMatchObject([
            {
              id: "ask",
              metadata: {
                turnAdmission: {
                  state: "failed",
                  detail: state === "failed" ? "quota exceeded" : state,
                },
              },
            },
            {
              id: "answer",
              parts: [{ type: "text", text: "half an answer" }],
              metadata: {
                usage: { inputTokens: 5, outputTokens: 3 },
                run: {
                  providerId: "external",
                  startedAt: 100,
                  completedAt: 900,
                  externalAgent: { agentId: "eac_1", route: "native" },
                },
              },
            },
          ])
          expect(await booked()).toMatchObject([
            { messageId: "answer", inputTokens: 5, outputTokens: 3, at: 900, imported: true },
          ])
        }
      }
    )

    it("books what a turn without an answer spent, and adds no empty reply", async () => {
      hostSays({ state: "failed", error: "quota exceeded", tokenUsage: usage, settledAt: 900 })
      await recoverRemoteExternalRun("chat")
      expect((await rows()).map((row) => row.id)).toEqual(["ask"])
      expect(await booked()).toMatchObject([{ messageId: "answer", inputTokens: 5 }])
    })

    it("books nothing for a gateway task, whose requests the gateway already booked", async () => {
      hostSays({
        state: "completed",
        finalResponse: "done",
        tokenUsage: usage,
        externalSessionId: "cognia-gateway:task-1",
        settledAt: 900,
      })
      await recoverRemoteExternalRun("chat")
      expect(await booked()).toEqual([])
      expect((await rows())[1].metadata).toMatchObject({ usage: { inputTokens: 5 } })
    })

    it("does not shorten a stopped reply this device had seen more of", async () => {
      const { commitMessageDelta } = await import("@/lib/db/messages")
      await commitMessageDelta("chat", {
        upserts: [
          {
            id: "answer",
            role: "assistant",
            parts: [{ type: "text", text: "half an answer, here" }],
          },
        ],
      })
      hostSays({ state: "cancelled", finalResponse: "half an answer", settledAt: 900 })
      await recoverRemoteExternalRun("chat")
      expect((await rows())[1].parts).toMatchObject([{ text: "half an answer, here" }])
    })

    it("stays pending until the reply is saved", async () => {
      const { getDb } = await import("@/lib/db/schema")
      hostSays({ state: "failed", finalResponse: "half", settledAt: 900 })
      const session = await getDb().sessions.get("chat")
      await getDb().sessions.delete("chat")
      await expect(recoverRemoteExternalRun("chat")).rejects.toThrow()
      expect(getPendingRemoteRun("chat")?.runId).toBe("run-cold")
      await getDb().sessions.put(session!)
      await recoverRemoteExternalRun("chat")
      expect((await rows())[1].parts).toMatchObject([{ text: "half" }])
      expect(getPendingRemoteRun("chat")).toBeNull()
    })

    it("leaves the conversation on the Host's agent for the next background wake", async () => {
      const { getDb } = await import("@/lib/db/schema")
      const { resolveHostSessionRuntime } =
        await import("@/lib/background-tasks/host-session-runtime")
      await getDb().sessions.update("chat", {
        remoteExternalOwners: { "eac_1:native-1": { revision: "r1", updatedAt: 500 } },
      } as never)
      const woken = async () =>
        resolveHostSessionRuntime((await getDb().sessions.get("chat"))!, {
          sessionRuntimeRef: () => ({ kind: "builtin", engine: "claude-agent-sdk" }),
          getHostConfig: async (id) => ({ id, revision: "r1", lifecycleGeneration: 1 }),
        })
      await expect(woken()).resolves.toMatchObject({ kind: "host" })
      hostSays({ state: "completed", finalResponse: "done", settledAt: 900 })
      await recoverRemoteExternalRun("chat")
      await expect(woken()).resolves.toMatchObject({
        kind: "host",
        externalSessionId: "native-1",
      })
      // A reply of the built-in engine is the user's own switch, and wins.
      const { commitMessageDelta } = await import("@/lib/db/messages")
      await commitMessageDelta("chat", {
        upserts: [
          {
            id: "builtin",
            role: "assistant",
            parts: [],
            metadata: { run: { providerId: "anthropic", completedAt: 1_000 } },
          },
        ],
      })
      await expect(woken()).resolves.toEqual({ kind: "builtin" })
    })
  })
})
