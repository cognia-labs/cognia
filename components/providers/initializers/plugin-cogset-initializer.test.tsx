/**
 * @jest-environment jsdom
 */

const ensureDefaultCogsetOnHost = jest.fn(async () => true)
const writeThroughStop = jest.fn()
const followerStop = jest.fn()
const startDefaultCogsetWriteThrough = jest.fn(async () => ({ stop: writeThroughStop }))
const startDefaultCogsetFollower = jest.fn(async () => ({ stop: followerStop }))
let runtimeReady = true
let mirrored = false
let accountId: string | null = "acct-1"

jest.mock("@/lib/plugin/cogset/bootstrap-default", () => ({
  ensureDefaultCogsetOnHost: () => ensureDefaultCogsetOnHost(),
}))
jest.mock("@/lib/plugin/cogset/write-through", () => ({
  startDefaultCogsetWriteThrough: () => startDefaultCogsetWriteThrough(),
}))
jest.mock("@/lib/plugin/cogset/follower", () => ({
  startDefaultCogsetFollower: () => startDefaultCogsetFollower(),
}))
jest.mock("@/lib/boot/capabilities", () => ({
  isBootCapabilityReady: () => runtimeReady,
  subscribeBootCapabilities: () => () => {},
  getBootCapabilitySnapshot: () => 0,
}))
jest.mock("@/lib/plugin/core/mirrored-client", () => ({ isMirroredPluginClient: () => mirrored }))
jest.mock("@/stores/account/account-store", () => ({
  useAccountStore: Object.assign(
    (select: (state: { unlockedAccountId: string | null }) => unknown) =>
      select({ unlockedAccountId: accountId }),
    { getState: () => ({ unlockedAccountId: accountId }) }
  ),
}))
jest.mock("@cognia/logging", () => ({ loggers: { plugin: { warn: jest.fn() } } }))

import { act, render, waitFor } from "@testing-library/react"
import {
  runRuntimeTargetTransition,
  stopRuntimeTargetSubscriptions,
} from "@/lib/runtime/runtime-target-lifecycle"

import { PluginCogsetInitializer } from "./plugin-cogset-initializer"

beforeEach(() => {
  jest.clearAllMocks()
  writeThroughStop.mockReset()
  followerStop.mockReset()
  runtimeReady = true
  mirrored = false
  accountId = "acct-1"
})

describe("PluginCogsetInitializer", () => {
  it("bootstraps Default, then starts the write-through and the follower, and stops them", async () => {
    const view = render(<PluginCogsetInitializer />)
    await waitFor(() => expect(startDefaultCogsetFollower).toHaveBeenCalled())
    expect(ensureDefaultCogsetOnHost.mock.invocationCallOrder[0]).toBeLessThan(
      startDefaultCogsetWriteThrough.mock.invocationCallOrder[0]
    )
    view.unmount()
    expect(writeThroughStop).toHaveBeenCalled()
    expect(followerStop).toHaveBeenCalled()
  })

  it("does not bootstrap after being removed while the modules load", async () => {
    const view = render(<PluginCogsetInitializer />)
    view.unmount()
    await act(async () => stopRuntimeTargetSubscriptions())
    expect(ensureDefaultCogsetOnHost).not.toHaveBeenCalled()
  })

  it.each(["writer", "follower"])("releases a %s that returns after unmount", async (which) => {
    const late = Promise.withResolvers<{ stop: typeof writeThroughStop }>()
    const start = which === "writer" ? startDefaultCogsetWriteThrough : startDefaultCogsetFollower
    start.mockReturnValueOnce(late.promise)
    const view = render(<PluginCogsetInitializer />)
    await waitFor(() => expect(start).toHaveBeenCalledTimes(1))
    view.unmount()
    await act(async () => {
      late.resolve({ stop: which === "writer" ? writeThroughStop : followerStop })
      await stopRuntimeTargetSubscriptions()
    })
    expect(writeThroughStop).toHaveBeenCalledTimes(1)
    expect(followerStop).toHaveBeenCalledTimes(which === "writer" ? 0 : 1)
    if (which === "writer") expect(startDefaultCogsetFollower).not.toHaveBeenCalled()
  })

  it("holds the old target until an unfinished startup resolves and stops its late writer", async () => {
    const late = Promise.withResolvers<{ stop: typeof writeThroughStop }>()
    startDefaultCogsetWriteThrough.mockReturnValueOnce(late.promise)
    const view = render(<PluginCogsetInitializer />)
    await waitFor(() => expect(startDefaultCogsetWriteThrough).toHaveBeenCalledTimes(1))
    const order: string[] = []
    writeThroughStop.mockImplementationOnce(() => {
      order.push("stop")
    })
    await act(async () => {
      const switchTarget = runRuntimeTargetTransition(async () => {
        await stopRuntimeTargetSubscriptions()
        order.push("switch")
        mirrored = true
      })
      await new Promise((resolve) => setTimeout(resolve, 0))
      late.resolve({ stop: writeThroughStop })
      await switchTarget
    })
    expect(order).toEqual(["stop", "switch"])
    expect(startDefaultCogsetFollower).not.toHaveBeenCalled()
    view.unmount()
  })

  it("rolls back the writer when follower startup fails", async () => {
    startDefaultCogsetFollower.mockRejectedValueOnce(new Error("subscription failed"))
    const view = render(<PluginCogsetInitializer />)
    await waitFor(() => expect(startDefaultCogsetFollower).toHaveBeenCalledTimes(1))
    expect(writeThroughStop).toHaveBeenCalledTimes(1)
    view.unmount()
    expect(writeThroughStop).toHaveBeenCalledTimes(1)
  })

  it("drains the old owner before a mirror switch and restarts on return with unchanged boot readiness", async () => {
    const writing = Promise.withResolvers<void>()
    const running = Promise.withResolvers<void>()
    writeThroughStop.mockReturnValueOnce(writing.promise)
    followerStop.mockReturnValueOnce(running.promise)
    const view = render(<PluginCogsetInitializer />)
    await waitFor(() => expect(startDefaultCogsetFollower).toHaveBeenCalledTimes(1))
    const switched = jest.fn()
    try {
      await act(async () => {
        const leaving = runRuntimeTargetTransition(async () => {
          await stopRuntimeTargetSubscriptions()
          switched()
          mirrored = true
        })
        await Promise.resolve()
        await Promise.resolve()
        expect(switched).not.toHaveBeenCalled()
        writing.resolve()
        await Promise.resolve()
        expect(switched).not.toHaveBeenCalled()
        running.resolve()
        await leaving
      })
      expect(switched).toHaveBeenCalledTimes(1)
      expect(writeThroughStop).toHaveBeenCalledTimes(1)
      expect(followerStop).toHaveBeenCalledTimes(1)
      expect(ensureDefaultCogsetOnHost).toHaveBeenCalledTimes(1)
      await act(async () =>
        runRuntimeTargetTransition(async () => {
          mirrored = false
        })
      )
      await waitFor(() => expect(startDefaultCogsetFollower).toHaveBeenCalledTimes(2))
    } finally {
      writing.resolve()
      running.resolve()
      view.unmount()
    }
  })

  it("keeps cleanup registered after unmount while the last write is draining", async () => {
    const pending = Promise.withResolvers<void>()
    writeThroughStop.mockReturnValueOnce(pending.promise)
    const view = render(<PluginCogsetInitializer />)
    await waitFor(() => expect(startDefaultCogsetFollower).toHaveBeenCalledTimes(1))
    view.unmount()
    const released = jest.fn()
    const drain = stopRuntimeTargetSubscriptions().then(released)
    await new Promise((resolve) => setTimeout(resolve, 0))
    const premature = released.mock.calls.length
    pending.resolve()
    await drain
    expect(premature).toBe(0)
    expect(writeThroughStop).toHaveBeenCalledTimes(1)
  })

  it.each([
    ["the plugin runtime is not ready", () => (runtimeReady = false)],
    ["no account is unlocked", () => (accountId = null)],
    ["this client mirrors a host", () => (mirrored = true)],
  ])("does nothing while %s", async (_label, arrange) => {
    arrange()
    render(<PluginCogsetInitializer />)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(ensureDefaultCogsetOnHost).not.toHaveBeenCalled()
  })

  it("logs instead of throwing when cogsets cannot start", async () => {
    const { loggers } = jest.requireMock("@cognia/logging")
    ensureDefaultCogsetOnHost.mockRejectedValueOnce(new Error("db locked"))
    render(<PluginCogsetInitializer />)
    await waitFor(() =>
      expect(loggers.plugin.warn).toHaveBeenCalledWith("cogsets failed to start", {
        error: "db locked",
      })
    )
    expect(startDefaultCogsetFollower).not.toHaveBeenCalled()
  })
})
