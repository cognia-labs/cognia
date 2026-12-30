jest.mock("@/lib/tauri", () => ({ transport: { subscribe: jest.fn(() => jest.fn()) } }))
jest.mock("@/lib/plugin/auth/connection-manager", () => ({
  sweepTombstoned: jest.fn(async () => {}),
}))
jest.mock("@/lib/plugin/character-pack/warning-refresh-wiring", () => ({
  installPackWarningRefreshWiring: jest.fn(() => jest.fn()),
}))
jest.mock("@/lib/plugin/devtools/plugin-log-bridge", () => ({
  installPluginRuntimeLogBridge: jest.fn(() => jest.fn()),
}))
jest.mock("@/lib/plugin/cogset/bootstrap-default", () => ({
  ensureDefaultCogsetOnHost: jest.fn(async () => {}),
}))
jest.mock("@/lib/plugin/cogset/write-through", () => ({
  startDefaultCogsetWriteThrough: jest.fn(async () => ({ stop: jest.fn() })),
}))
jest.mock("@/lib/plugin/cogset/follower", () => ({
  startDefaultCogsetFollower: jest.fn(async () => ({ stop: jest.fn() })),
}))
jest.mock("@/lib/plugin/messaging/stream-hook-source", () => ({
  installStreamHookSource: jest.fn(() => jest.fn()),
}))
jest.mock("../registry", () => ({ registerHeadlessRuntime: jest.fn() }))
jest.mock("@/lib/plugin/messaging/external-agent-config-hook-source", () => ({
  installExternalAgentConfigHookSource: jest.fn(() => jest.fn()),
}))
jest.mock("@/lib/plugin/messaging/glance-visibility-hook-source", () => ({
  installGlanceVisibilityHookSource: jest.fn(() => jest.fn()),
}))
jest.mock("@/lib/plugin/messaging/workflow-registry-hook-source", () => ({
  installWorkflowRegistryHookSource: jest.fn(() => jest.fn()),
}))

jest.mock("@/lib/plugin/messaging/chat-lifecycle-hook-source", () => ({
  installChatLifecycleHookSource: jest.fn(() => jest.fn()),
}))

import { installPackWarningRefreshWiring } from "@/lib/plugin/character-pack/warning-refresh-wiring"
import { installPluginRuntimeLogBridge } from "@/lib/plugin/devtools/plugin-log-bridge"
import {
  disposeOsSandboxExec,
  getOsSandboxExec,
  setOsSandboxExec,
} from "@/lib/sandbox/os-exec-bridge"
import {
  disposeMicrovmAdapters,
  getMicrovmExec,
  setMicrovmExec,
} from "@/lib/sandbox/microvm-bridge"
import { transport } from "@/lib/tauri"
import { startDefaultCogsetFollower } from "@/lib/plugin/cogset/follower"
import { startDefaultCogsetWriteThrough } from "@/lib/plugin/cogset/write-through"
import { startPluginHookSources } from "@/lib/plugin/messaging/start-plugin-hook-sources"
import {
  isPluginRuntimeStarting,
  subscribePluginRuntimeReady,
} from "@/lib/plugin/lifecycle/runtime-state"
import "./plugin-runtime"
import { registerHeadlessRuntime } from "../registry"
import { sweepTombstoned } from "@/lib/plugin/auth/connection-manager"

// Captured at import: the jest config clears mock calls between tests.
const registeredRuntime = jest.mocked(registerHeadlessRuntime).mock.calls[0][0] as unknown as {
  start: (ctx: unknown) => Promise<() => Promise<void>>
}
import { installExternalAgentConfigHookSource } from "@/lib/plugin/messaging/external-agent-config-hook-source"
import { installGlanceVisibilityHookSource } from "@/lib/plugin/messaging/glance-visibility-hook-source"
import { installWorkflowRegistryHookSource } from "@/lib/plugin/messaging/workflow-registry-hook-source"

it("installs the same registry feeds for both hosts and releases each exactly once", () => {
  const stops = [jest.fn(), jest.fn(), jest.fn()]
  jest.mocked(installExternalAgentConfigHookSource).mockReturnValueOnce(stops[0])
  jest.mocked(installGlanceVisibilityHookSource).mockReturnValueOnce(stops[1])
  jest.mocked(installWorkflowRegistryHookSource).mockReturnValueOnce(stops[2])
  const stop = startPluginHookSources()
  stop()
  stop()
  stops.forEach((dispose) => expect(dispose).toHaveBeenCalledTimes(1))
})

it("rolls back already-installed feeds when a later feed cannot start", () => {
  const stopExternal = jest.fn()
  const stopGlance = jest.fn()
  jest.mocked(installExternalAgentConfigHookSource).mockReturnValueOnce(stopExternal)
  jest.mocked(installGlanceVisibilityHookSource).mockReturnValueOnce(stopGlance)
  jest.mocked(installWorkflowRegistryHookSource).mockImplementationOnce(() => {
    throw new Error("failed source")
  })
  expect(() => startPluginHookSources()).toThrow("failed source")
  expect(stopGlance).toHaveBeenCalledTimes(1)
  expect(stopExternal).toHaveBeenCalledTimes(1)
})

it("holds plugin work before adapter validation and from the first step of shutdown", async () => {
  const context = { log: jest.fn(), localAccountId: "acct" }
  const ready = jest.fn()
  const unsubscribe = subscribePluginRuntimeReady(ready)
  try {
    await expect(registeredRuntime.start(context)).rejects.toThrow("requires a Node plugin host")
    expect(isPluginRuntimeStarting()).toBe(true)
    expect(ready).not.toHaveBeenCalled()
    const stop = await registeredRuntime.start({
      ...context,
      pluginRuntime: { start: jest.fn(async () => {}), reconcile: jest.fn() },
    })
    expect(isPluginRuntimeStarting()).toBe(false)
    expect(ready).toHaveBeenCalledTimes(1)
    const stopping = stop()
    expect(isPluginRuntimeStarting()).toBe(true)
    await stopping
    expect(ready).toHaveBeenCalledTimes(1)
  } finally {
    unsubscribe()
  }
})

it("sweeps interrupted auth disconnects after start without blocking or failing it", async () => {
  const definition = registeredRuntime
  // A revoke that never answers must not hold the runtime, and a failing
  // sweep is logged, not thrown.
  jest.mocked(sweepTombstoned).mockImplementationOnce(() => new Promise<void>(() => {}))
  const log = jest.fn()
  const runtime = { start: jest.fn(async () => {}), reconcile: jest.fn() }
  const stop = await definition.start({ pluginRuntime: runtime, log, localAccountId: "acct" })
  expect(runtime.start).toHaveBeenCalledTimes(1)
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(sweepTombstoned).toHaveBeenCalledTimes(1)
  await stop()

  jest.mocked(sweepTombstoned).mockRejectedValueOnce(new Error("keyring locked"))
  const stopAgain = await definition.start({ pluginRuntime: runtime, log, localAccountId: "acct" })
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(log).toHaveBeenCalledWith("warn", "auth tombstone cleanup unavailable: keyring locked")
  await stopAgain()
})

describe("headless cogset ownership", () => {
  function lifecycle() {
    const log = jest.fn()
    const runtime = {
      start: jest.fn(async () => {}),
      reconcile: jest.fn(),
      stop: jest.fn(async () => {}),
    }
    const writer = jest.fn(async () => {})
    const follower = jest.fn(async () => {})
    jest
      .mocked(startDefaultCogsetWriteThrough)
      .mockResolvedValueOnce({ stop: writer, settled: async () => {} })
    return {
      runtime,
      writer,
      follower,
      log,
      start: () => registeredRuntime.start({ pluginRuntime: runtime, log, localAccountId: "acct" }),
    }
  }

  it("waits for observed changes and an in-flight activation before releasing the runtime", async () => {
    const { writer, follower, start, runtime } = lifecycle()
    const writes = Promise.withResolvers<void>()
    const activation = Promise.withResolvers<void>()
    writer.mockImplementationOnce(() => writes.promise)
    follower.mockImplementationOnce(() => activation.promise)
    jest
      .mocked(startDefaultCogsetFollower)
      .mockResolvedValueOnce({ stop: follower, evaluate: async () => {} })
    const stop = await start()
    const stopping = stop()
    try {
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(writer).toHaveBeenCalledTimes(1)
      expect(follower).toHaveBeenCalledTimes(1)
      expect(runtime.stop).not.toHaveBeenCalled()
      writes.resolve()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(runtime.stop).not.toHaveBeenCalled()
    } finally {
      writes.resolve()
      activation.resolve()
      await stopping
    }
    expect(runtime.stop).toHaveBeenCalledTimes(1)
  })

  it("releases a partially started writer before continuing without cogsets", async () => {
    const { writer, start, runtime, log } = lifecycle()
    jest.mocked(startDefaultCogsetFollower).mockRejectedValueOnce(new Error("follower refused"))
    const stop = await start()
    try {
      expect(writer).toHaveBeenCalledTimes(1)
      expect(log).toHaveBeenCalledWith("warn", "cogsets failed to start: follower refused")
      expect(runtime.stop).not.toHaveBeenCalled()
    } finally {
      await stop()
    }
    expect(writer).toHaveBeenCalledTimes(1)
  })

  it("attempts both releases and stops the runtime even if a cogset subscription refuses to detach", async () => {
    const { writer, follower, start, runtime, log } = lifecycle()
    follower.mockImplementationOnce(() => {
      throw new Error("follower cleanup")
    })
    jest
      .mocked(startDefaultCogsetFollower)
      .mockResolvedValueOnce({ stop: follower, evaluate: async () => {} })
    const stop = await start()
    await expect(stop()).rejects.toThrow("follower cleanup")
    expect(writer).toHaveBeenCalledTimes(1)
    expect(runtime.stop).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith("warn", expect.stringContaining("follower cleanup"))
    await stop()
    expect(follower).toHaveBeenCalledTimes(2)
    expect(writer).toHaveBeenCalledTimes(1)
    expect(runtime.stop).toHaveBeenCalledTimes(1)
  })

  it.each(["bootstrap", "discovery"])(
    "withdraws the attempted sandbox providers after %s fails and starts cleanly",
    async (phase) => {
      const os = { execute: jest.fn(), probe: jest.fn(), dispose: jest.fn() }
      const vm = { execute: jest.fn(), dispose: jest.fn() }
      const runtime = {
        start: jest
          .fn(async () => {})
          .mockImplementationOnce(async () => {
            setOsSandboxExec(os)
            setMicrovmExec(vm)
            if (phase === "discovery") setMicrovmExec(null)
            throw new Error(phase)
          }),
        stop: jest.fn(),
      }
      const context = { pluginRuntime: runtime, log: jest.fn(), localAccountId: "acct" }
      try {
        await expect(registeredRuntime.start(context)).rejects.toThrow(phase)
        expect(runtime.stop).not.toHaveBeenCalled()
        expect(isPluginRuntimeStarting()).toBe(true)
        expect(getOsSandboxExec()).toBeNull()
        expect(getMicrovmExec()).toBeNull()
        expect(os.dispose).toHaveBeenCalledTimes(1)
        expect(vm.dispose).toHaveBeenCalledTimes(1)
        const stop = await registeredRuntime.start(context)
        expect(isPluginRuntimeStarting()).toBe(false)
        await stop()
        expect(runtime.stop).toHaveBeenCalledTimes(1)
        expect(os.dispose).toHaveBeenCalledTimes(1)
        expect(vm.dispose).toHaveBeenCalledTimes(1)
      } finally {
        await Promise.all([disposeOsSandboxExec(), disposeMicrovmAdapters()])
      }
    }
  )

  it("keeps a failed runtime start separate from adapter shutdown", async () => {
    const external = jest.fn()
    jest.mocked(installExternalAgentConfigHookSource).mockReturnValueOnce(external)
    const runtime = {
      start: jest.fn().mockRejectedValue(new Error("start failed")),
      stop: jest.fn(),
    }
    await expect(
      registeredRuntime.start({ pluginRuntime: runtime, log: jest.fn(), localAccountId: "acct" })
    ).rejects.toThrow("start failed")
    expect(external).toHaveBeenCalledTimes(1)
    expect(runtime.stop).not.toHaveBeenCalled()
    expect(startDefaultCogsetWriteThrough).not.toHaveBeenCalled()
  })

  it("releases both owners when the next runtime subscription fails", async () => {
    const { writer, follower, start, runtime, log } = lifecycle()
    runtime.stop.mockRejectedValueOnce(new Error("stop refused"))
    const stopWarnings = jest.fn()
    const stopLogs = jest.fn()
    jest.mocked(installPackWarningRefreshWiring).mockReturnValueOnce(stopWarnings)
    jest.mocked(installPluginRuntimeLogBridge).mockReturnValueOnce(stopLogs)
    jest
      .mocked(startDefaultCogsetFollower)
      .mockResolvedValueOnce({ stop: follower, evaluate: async () => {} })
    jest.mocked(transport.subscribe).mockImplementationOnce(() => {
      throw new Error("transport unavailable")
    })
    await expect(start()).rejects.toThrow("transport unavailable")
    expect(runtime.stop).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith("warn", expect.stringContaining("stop refused"))
    expect(stopWarnings).toHaveBeenCalledTimes(1)
    expect(stopLogs).toHaveBeenCalledTimes(1)
    expect(writer).toHaveBeenCalledTimes(1)
    expect(follower).toHaveBeenCalledTimes(1)
  })
})
