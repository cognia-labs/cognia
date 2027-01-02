/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { render, waitFor, cleanup } from "@testing-library/react"
import { requestEveryBootCapability } from "@/lib/boot/capabilities"
import { ExposeTestGlobals } from "./expose-test-globals"
import { activateAccountDatabase, getDb, __resetDbForTesting } from "@/lib/db/schema"
import { __resetSearchIndexerForTesting } from "@/lib/chat/search/indexer"
import {
  __resetBrowserVaultForTesting,
  deleteBrowserVault,
  provisionBrowserVault,
} from "@/lib/runtime/browser-vault"
import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import { __setRuntimeTargetRegistrarForTests } from "@/lib/tauri/transport-companion"
import { useAccountStore } from "@/stores/account/account-store"

jest.mock("@/lib/signaling/crypto", () => ({
  ...jest.requireActual("@/lib/signaling/crypto"),
  importSigningPrivateKey: jest.fn(async () => ({})),
}))

const originalEnv = process.env.NEXT_PUBLIC_E2E

const cleanWindowKeys: Array<keyof Window> = [
  "__cogniaResetDb",
  "__cogniaSeedWorkflow",
  "__cogniaDeleteWorkflow",
  "__cogniaReadMessages",
  "__cogniaReadSessions",
  "__cogniaReadExecutionRuns",
  "__cogniaE2EOutbound",
  "__cogniaE2ETelegram",
  "__cogniaE2EIssues",
  "__cogniaE2EAutomation",
  "__cogniaE2ERegionPicker",
  "__cogniaE2ERestartLocalTransport",
  "__consentListenerGate",
  "__cogniaEnqueueOutbound",
  "__cogniaReadMobileOutbound",
  "__cogniaSeedCharacter",
  "__cogniaSeedPlan",
  "__cogniaSeedTeam",
  "__cogniaSeedSquad",
  "__cogniaSeedSquadRun",
  "__cogniaSeedSkill",
  "__cogniaSeedConnectorDraft",
  "__cogniaSeedConversation",
  "__cogniaSeedSidebarHistory",
  "__cogniaSeedStagedConversation",
  "__cogniaStreamReply",
  "__cogniaAdvanceStage",
  "__cogniaSeedRun",
  "__cogniaSetMockBaseUrls",
  "__cogniaMockBaseUrls",
  "__cogniaSaveCompanionConfig",
  "__cogniaClearCompanionConfig",
  "__cogniaE2ECompanion",
  "__cogniaSetSettings",
  "__cogniaE2EWebRtc",
  "__cogniaE2EWebRtcEvents",
  "__cogniaE2EWebRtcReady",
  "__cogniaE2ECpuSlowdown",
  "__cogniaTestGlobalsReady",
  "__cogniaTestGlobalsFailure",
  "__cogniaAccountUnlocked",
] as Array<keyof Window>

beforeEach(() => {
  for (const k of cleanWindowKeys) {
    delete (window as unknown as Record<string, unknown>)[k as string]
  }
  delete window.__cogniaPluginRuntimeReady
  useAccountStore.setState({ loaded: true, loading: false, unlockedAccountId: null })
  window.localStorage.clear()
  // The app asks for the plugin runtime once the first screen has shown.
  requestEveryBootCapability()
})

afterEach(async () => {
  cleanup()
  __resetSearchIndexerForTesting()
  // Every test provisions a new vault key. Retaining rows encrypted with the
  // previous key makes the next fixture fail authentication during reads.
  await getDb().delete()
  __resetDbForTesting()
  __setRuntimeTargetRegistrarForTests(null)
  clearActiveRuntimeTargetContext()
  await deleteBrowserVault("acct_e2e_vault").catch(() => undefined)
  __resetBrowserVaultForTesting()
  delete window.__cogniaPluginRuntimeReady
  process.env.NEXT_PUBLIC_E2E = originalEnv
})

describe("ExposeTestGlobals", () => {
  it("renders nothing", () => {
    process.env.NEXT_PUBLIC_E2E = "0"
    const { container } = render(<ExposeTestGlobals />)
    expect(container.childNodes.length).toBe(0)
  })

  it("does not expose globals when NEXT_PUBLIC_E2E !== '1'", async () => {
    process.env.NEXT_PUBLIC_E2E = "0"
    render(<ExposeTestGlobals />)
    await Promise.resolve()
    expect(window.__cogniaResetDb).toBeUndefined()
    expect(window.__cogniaReadSessions).toBeUndefined()
    expect(window.__cogniaSeedSidebarHistory).toBeUndefined()
    expect(window.__cogniaReadExecutionRuns).toBeUndefined()
    expect(window.__cogniaE2EOutbound).toBeUndefined()
    expect(window.__cogniaE2ETelegram).toBeUndefined()
    expect(window.__cogniaE2EIssues).toBeUndefined()
    expect(window.__cogniaE2EAutomation).toBeUndefined()
    expect(window.__cogniaE2ERegionPicker).toBeUndefined()
    expect(window.__cogniaE2ERestartLocalTransport).toBeUndefined()
    expect(window.__cogniaSeedWorkflow).toBeUndefined()
    expect(window.__cogniaDeleteWorkflow).toBeUndefined()
    expect(window.__cogniaSeedCharacter).toBeUndefined()
    expect(window.__cogniaSeedTeam).toBeUndefined()
    expect(window.__cogniaSeedSkill).toBeUndefined()
    expect(window.__cogniaSeedConnectorDraft).toBeUndefined()
    expect(window.__cogniaSeedRun).toBeUndefined()
    expect(window.__cogniaSetMockBaseUrls).toBeUndefined()
    expect(window.__cogniaSaveCompanionConfig).toBeUndefined()
    expect(window.__cogniaSetSettings).toBeUndefined()
    expect(window.__cogniaTestGlobalsReady).toBeUndefined()
  })

  it("wires every helper when NEXT_PUBLIC_E2E === '1'", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    render(<ExposeTestGlobals />)
    await waitFor(() => {
      expect(window.__cogniaTestGlobalsReady).toBe(true)
    })
    expect(typeof window.__cogniaResetDb).toBe("function")
    expect(typeof window.__cogniaSeedWorkflow).toBe("function")
    expect(typeof window.__cogniaDeleteWorkflow).toBe("function")
    expect(typeof window.__cogniaReadMessages).toBe("function")
    expect(typeof window.__cogniaReadSessions).toBe("function")
    expect(typeof window.__cogniaReadExecutionRuns).toBe("function")
    expect(typeof window.__cogniaE2EAutomation?.settingsGet).toBe("function")
    expect(typeof window.__cogniaE2EAutomation?.performAction).toBe("function")
    expect(typeof window.__cogniaE2ERegionPicker?.deliver).toBe("function")
    expect(typeof window.__cogniaE2ERegionPicker?.capabilities).toBe("function")
    expect(typeof window.__cogniaE2ERegionPicker?.setPreferences).toBe("function")
    expect(typeof window.__cogniaE2ERestartLocalTransport).toBe("function")
    expect(typeof window.__cogniaE2EOutbound?.seed).toBe("function")
    expect(typeof window.__cogniaE2EOutbound?.read).toBe("function")
    expect(typeof window.__cogniaE2ETelegram).toBe("function")
    expect(typeof window.__cogniaE2EIssues?.installFakeRunEngine).toBe("function")
    expect(typeof window.__cogniaE2EIssues?.finishActiveRun).toBe("function")
    expect(typeof window.__cogniaSeedCharacter).toBe("function")
    expect(typeof window.__cogniaSeedTeam).toBe("function")
    expect(typeof window.__cogniaSeedSkill).toBe("function")
    expect(typeof window.__cogniaSeedPlan).toBe("function")
    expect(typeof window.__cogniaSeedConnectorDraft).toBe("function")
    expect(typeof window.__cogniaSeedConversation).toBe("function")
    expect(typeof window.__cogniaSeedSidebarHistory).toBe("function")
    expect(typeof window.__cogniaSeedStagedConversation).toBe("function")
    expect(typeof window.__cogniaAdvanceStage).toBe("function")
    expect(typeof window.__cogniaStreamReply).toBe("function")
    expect(typeof window.__cogniaSeedRun).toBe("function")
    expect(typeof window.__cogniaSetMockBaseUrls).toBe("function")
    expect(typeof window.__cogniaSaveCompanionConfig).toBe("function")
    expect(typeof window.__cogniaClearCompanionConfig).toBe("function")
    expect(typeof window.__cogniaE2ECompanion?.call).toBe("function")
    expect(typeof window.__cogniaE2ECompanion?.request).toBe("function")
    expect(typeof window.__cogniaE2ECompanion?.subscribe).toBe("function")
    expect(typeof window.__cogniaE2ECompanion?.pair).toBe("function")
    expect(typeof window.__cogniaE2ECompanion?.targets).toBe("function")
    expect(typeof window.__cogniaE2ECompanion?.switchTarget).toBe("function")
    expect(typeof window.__cogniaE2ECompanion?.runtime).toBe("function")
    expect(window.__cogniaE2ECompanion?.activeTier()).toBeNull()
    expect(typeof window.__cogniaSetSettings).toBe("function")
    // ADR-0021 real-pair harness seam.
    expect(typeof window.__cogniaE2EWebRtc?.connect).toBe("function")
    expect(typeof window.__cogniaE2EWebRtc?.reconnectNow).toBe("function")
    expect(window.__cogniaE2EWebRtcEvents).toEqual({})
  })

  it("waits for the Host to accept the WebRTC event channel and drops unconfirmed listeners", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    const { TransportRtc } = await import("@/lib/tauri/transport-rtc")
    const connect = jest.spyOn(TransportRtc.prototype, "connect").mockResolvedValue()
    const detach = jest.fn()
    const subscribe = jest.spyOn(TransportRtc.prototype, "subscribe").mockReturnValue(detach)
    let acknowledge!: () => void
    const waiting = new Promise<void>((resolve) => {
      acknowledge = resolve
    })
    const when = jest.spyOn(TransportRtc.prototype, "whenSubscribed").mockReturnValue(waiting)
    const accepted = jest
      .spyOn(TransportRtc.prototype, "hasSubscribedChannels")
      .mockReturnValueOnce(true)
      .mockReturnValue(false)
    try {
      render(<ExposeTestGlobals />)
      await waitFor(() => expect(window.__cogniaE2EWebRtcReady).toBe(true))
      const bridge = window.__cogniaE2EWebRtc!
      await bridge.connect({
        signalingUrl: "ws://127.0.0.1:1",
        rendezvousId: "test",
        deviceId: "phone",
        signalingRoomDescriptor: {
          roomId: "test",
          roomNonce: "test",
          notAfter: Date.now() + 60000,
          desktopSigningKey: "fixture",
          mobileSigningKey: "fixture",
        },
        signalingPrivateKeyJwk: {},
      })
      const event = "claude://message"
      const finished = jest.fn()
      const pending = Promise.resolve(bridge.subscribe(event)).then(finished)
      await Promise.resolve()
      expect(finished).not.toHaveBeenCalled()
      expect(when).toHaveBeenCalledWith([event])
      acknowledge()
      await pending
      expect(accepted).toHaveBeenCalledWith([event])
      expect(finished).toHaveBeenCalledTimes(1)
      expect(detach).not.toHaveBeenCalled()
      await expect(bridge.subscribe("unavailable")).rejects.toThrow("not accepted")
      expect(detach).toHaveBeenCalledTimes(1)
    } finally {
      acknowledge()
      for (const spy of [connect, subscribe, when, accepted]) spy.mockRestore()
    }
  })

  it("deletes only the requested workflow and its run history", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    render(<ExposeTestGlobals />)
    await waitFor(() => expect(window.__cogniaTestGlobalsReady).toBe(true))
    const owned = await window.__cogniaSeedRawWorkflow!({ name: "Owned native fixture" })
    const other = await window.__cogniaSeedRawWorkflow!({ name: "Other workflow" })
    await window.__cogniaSeedRun!(owned, "failed")
    await window.__cogniaSeedRun!(other, "succeeded")
    const otherRuns = await window.__cogniaReadRuns!(other)
    await window.__cogniaDeleteWorkflow!(owned)
    expect(await getDb().workflows.get(owned)).toBeUndefined()
    expect(await window.__cogniaReadRuns!(owned)).toEqual([])
    expect(await getDb().workflows.get(other)).toBeDefined()
    expect(await window.__cogniaReadRuns!(other)).toEqual(otherRuns)
  })

  it("seeds a run with the steps it finished, in order", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    render(<ExposeTestGlobals />)
    await waitFor(() => expect(window.__cogniaTestGlobalsReady).toBe(true))
    const workflowId = await window.__cogniaSeedRawWorkflow!({ name: "Finished steps" })
    await window.__cogniaSeedRun!(workflowId)
    await window.__cogniaSeedRun!(workflowId, "running", ["n_a", "n_b"])
    const runs = await window.__cogniaReadRuns!(workflowId)
    const stepsOf = (status: string) =>
      runs.find((run) => run.status === status)?.events.map((event) => [event.type, event.stepId])
    expect(stepsOf("succeeded")).toEqual([])
    expect(stepsOf("running")).toEqual([
      ["step_completed", "n_a"],
      ["step_completed", "n_b"],
    ])
  })

  it("seeds a run the run pages can open: it carries the workflow it ran", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    render(<ExposeTestGlobals />)
    await waitFor(() => expect(window.__cogniaTestGlobalsReady).toBe(true))
    const workflowId = await window.__cogniaSeedWorkflow!("ai-prompt", { baseURL: "http://mock" })
    const run = await getDb().workflowRuns.get(await window.__cogniaSeedRun!(workflowId))
    expect(run).toMatchObject({
      triggerKind: "trigger.manual",
      workflowSnapshot: { id: workflowId, name: "E2E AI Prompt" },
    })
    expect(run?.workflowSnapshot.nodes[1].data.params).toMatchObject({ baseURL: "http://mock" })
    await expect(window.__cogniaSeedRun!("wf_missing")).rejects.toThrow(/wf_missing/)
  })

  it("restarts only a local desktop transport and preserves an active remote", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    render(<ExposeTestGlobals />)
    await waitFor(() => expect(window.__cogniaE2ERestartLocalTransport).toBeDefined())
    const instance = await import("@/lib/tauri/transport-instance")
    const routing = await import("@/lib/tauri/transport-routing")
    const originalTransport = instance.transport
    const nativeDescriptor = Object.getOwnPropertyDescriptor(window, "__TAURI_INTERNALS__")
    try {
      Reflect.deleteProperty(window, "__TAURI_INTERNALS__")
      await expect(window.__cogniaE2ERestartLocalTransport!()).resolves.toBe(false)
      expect(instance.transport).toBe(originalTransport)
      Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: undefined })
      await expect(window.__cogniaE2ERestartLocalTransport!()).resolves.toBe(false)
      expect(instance.transport).toBe(originalTransport)
      Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} })
      await expect(window.__cogniaE2ERestartLocalTransport!()).resolves.toBe(true)
      const rebound = instance.transport
      expect(rebound).toBeInstanceOf(routing.RoutingTransport)
      expect(rebound).not.toBe(originalTransport)
      const remote = new routing.RoutingTransport(instance.localTransport)
      routing.setActiveRemoteTransport(remote)
      await expect(window.__cogniaE2ERestartLocalTransport!()).resolves.toBe(false)
      expect(instance.transport).toBe(rebound)
      expect(routing.getActiveRemoteTransport()).toBe(remote)
    } finally {
      routing.setActiveRemoteTransport(null)
      instance.setTransport(originalTransport)
      if (nativeDescriptor) Object.defineProperty(window, "__TAURI_INTERNALS__", nativeDescriptor)
      else Reflect.deleteProperty(window, "__TAURI_INTERNALS__")
    }
  })

  it("delays only the consent listener while leaving readonly native invoke untouched", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    render(<ExposeTestGlobals />)
    await waitFor(() => expect(window.__cogniaE2ERestartLocalTransport).toBeDefined())
    const instance = await import("@/lib/tauri/transport-instance")
    const { listen } = await import("@tauri-apps/api/event")
    const nativeListen = jest.mocked(listen)
    const originalTransport = instance.transport
    const nativeDescriptor = Object.getOwnPropertyDescriptor(window, "__TAURI_INTERNALS__")
    const invoke = jest.fn()
    const internals = Object.defineProperty({}, "invoke", { value: invoke, writable: false })
    let off = () => {}
    try {
      Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: internals })
      nativeListen.mockClear().mockResolvedValue(jest.fn())
      await expect(
        window.__cogniaE2ERestartLocalTransport!({ delayConsentListener: true })
      ).resolves.toBe(true)
      off = instance.transport.subscribe("automation:consent-request", jest.fn())
      expect(window.__consentListenerGate?.held).toBe(true)
      expect(nativeListen).not.toHaveBeenCalled()
      let ready = false
      const waiting = instance.transport.whenSubscribed!(["automation:consent-request"]).then(
        () => {
          ready = true
        }
      )
      await Promise.resolve()
      expect(ready).toBe(false)
      window.__consentListenerGate!.release()
      await waiting
      expect(nativeListen).toHaveBeenCalledWith(
        "automation:consent-request",
        expect.any(Function),
        undefined
      )
      expect(Object.getOwnPropertyDescriptor(internals, "invoke")).toMatchObject({
        value: invoke,
        writable: false,
      })
    } finally {
      window.__consentListenerGate?.release()
      off()
      instance.setTransport(originalTransport)
      if (nativeDescriptor) Object.defineProperty(window, "__TAURI_INTERNALS__", nativeDescriptor)
      else Reflect.deleteProperty(window, "__TAURI_INTERNALS__")
    }
  })

  it("refuses overlapping transport restarts", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    render(<ExposeTestGlobals />)
    await waitFor(() => expect(window.__cogniaE2ERestartLocalTransport).toBeDefined())
    const instance = await import("@/lib/tauri/transport-instance")
    const originalTransport = instance.transport
    const nativeDescriptor = Object.getOwnPropertyDescriptor(window, "__TAURI_INTERNALS__")
    try {
      Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} })
      const restart = window.__cogniaE2ERestartLocalTransport!
      const first = restart({ delayConsentListener: true })
      await expect(restart({ delayConsentListener: true })).resolves.toBe(false)
      await expect(first).resolves.toBe(true)
    } finally {
      instance.setTransport(originalTransport)
      if (nativeDescriptor) Object.defineProperty(window, "__TAURI_INTERNALS__", nativeDescriptor)
      else Reflect.deleteProperty(window, "__TAURI_INTERNALS__")
    }
  })

  it("does not clear a newer gate when an unmounted restart resumes", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    const { unmount } = render(<ExposeTestGlobals />)
    await waitFor(() => expect(window.__cogniaE2ERestartLocalTransport).toBeDefined())
    const nativeDescriptor = Object.getOwnPropertyDescriptor(window, "__TAURI_INTERNALS__")
    const newerGate = { held: true, release: jest.fn() }
    try {
      Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} })
      const pending = window.__cogniaE2ERestartLocalTransport!({ delayConsentListener: true })
      unmount()
      window.__consentListenerGate = newerGate
      await expect(pending).resolves.toBe(false)
      expect(window.__consentListenerGate).toBe(newerGate)
      expect(newerGate.release).not.toHaveBeenCalled()
    } finally {
      if (nativeDescriptor) Object.defineProperty(window, "__TAURI_INTERNALS__", nativeDescriptor)
      else Reflect.deleteProperty(window, "__TAURI_INTERNALS__")
      delete window.__consentListenerGate
    }
  })

  it("does not reinstall the transport after unmounting during its imports", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    const { unmount } = render(<ExposeTestGlobals />)
    unmount()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(window.__cogniaE2EWebRtc).toBeUndefined()
    expect(window.__cogniaE2EWebRtcReady).toBe(false)
  })

  it("does not restore the history bridge if unmounted midway through registration", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    let removed = false
    const { unmount } = render(<ExposeTestGlobals />)
    Object.defineProperty(window, "__cogniaSeedCharacter", {
      configurable: true,
      set: () =>
        queueMicrotask(() => {
          unmount()
          removed = true
        }),
    })
    await waitFor(() => expect(removed).toBe(true))
    expect(window.__cogniaSeedSidebarHistory).toBeUndefined()
    expect(window.__cogniaE2EIssues).toBeUndefined()
    expect(window.__cogniaTestGlobalsReady).toBe(false)
  })

  it("stops observing the account when the bridge unmounts", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    const { unmount } = render(<ExposeTestGlobals />)
    await waitFor(() => expect(window.__cogniaTestGlobalsReady).toBe(true))
    unmount()
    useAccountStore.setState({ unlockedAccountId: "next-account" })
    expect(window.__cogniaAccountUnlocked).toBeUndefined()
  })

  it.each([
    ["account", undefined, 15_000],
    ["plugin-runtime", undefined, 20_000],
    ["account", 4, 15_000],
    ["plugin-runtime", 4, 80_000],
    ["plugin-runtime", 8, 20_000],
  ] as const)(
    "reports a stalled %s with CPU slowdown %s after %i ms and stops polling",
    async (stage, rate, deadline) => {
      process.env.NEXT_PUBLIC_E2E = "1"
      if (rate !== undefined) window.__cogniaE2ECpuSlowdown = rate
      if (stage === "account") useAccountStore.setState({ loaded: false, loading: true })
      else window.__cogniaPluginRuntimeReady = false
      jest.useFakeTimers()
      const { unmount } = render(<ExposeTestGlobals />)
      try {
        await jest.advanceTimersByTimeAsync(0)
        jest.setSystemTime(Date.now() + deadline - 50)
        await jest.advanceTimersByTimeAsync(25)
        expect(window.__cogniaTestGlobalsFailure).toBeUndefined()
        await jest.advanceTimersByTimeAsync(25)
        expect(window.__cogniaTestGlobalsFailure).toBe(stage)
        expect(window.__cogniaTestGlobalsReady).not.toBe(true)
        expect(window.__cogniaResetDb).toBeUndefined()
        expect(jest.getTimerCount()).toBe(0)
        unmount()
        expect(window.__cogniaTestGlobalsFailure).toBeUndefined()
      } finally {
        unmount()
        jest.useRealTimers()
      }
    }
  )

  it("exposes run fixtures after a slow plugin upgrade under 4x CPU throttling", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    window.__cogniaE2ECpuSlowdown = 4
    window.__cogniaPluginRuntimeReady = false
    jest.useFakeTimers()
    const { unmount } = render(<ExposeTestGlobals />)
    try {
      await jest.advanceTimersByTimeAsync(0)
      jest.setSystemTime(Date.now() + 79_950)
      await jest.advanceTimersByTimeAsync(25)
      expect(window.__cogniaTestGlobalsFailure).toBeUndefined()
      expect(window.__cogniaSeedRun).toBeUndefined()
      window.__cogniaPluginRuntimeReady = true
      await jest.advanceTimersByTimeAsync(25)
      expect(window.__cogniaTestGlobalsReady).toBe(true)
      expect(window.__cogniaSeedRun).toEqual(expect.any(Function))
    } finally {
      unmount()
      jest.useRealTimers()
    }
  })

  it("waits through a plugin owner change but surfaces an initializer failure on the next check", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    const boot = await import("@/lib/boot/capabilities")
    const original = boot.getBootProfile()
    boot.__resetBootCapabilitiesForTesting("eager")
    boot.requestEveryBootCapability()
    useAccountStore.setState({ unlockedAccountId: "loaded-account" })
    window.__cogniaPluginRuntimeReady = false
    jest.useFakeTimers()
    const { unmount } = render(<ExposeTestGlobals />)
    try {
      await jest.advanceTimersByTimeAsync(25)
      boot.markBootCapabilityReady("plugin-runtime")
      boot.invalidateBootCapability("plugin-runtime")
      await jest.advanceTimersByTimeAsync(25)
      expect(window.__cogniaTestGlobalsFailure).toBeUndefined()
      expect(window.__cogniaTestGlobalsReady).not.toBe(true)
      boot.markBootCapabilityFailed("plugin-runtime", new Error("fixture initialization failed"))
      await jest.advanceTimersByTimeAsync(25)
      expect(window.__cogniaTestGlobalsFailure).toBe("plugin-runtime")
      expect(window.__cogniaTestGlobalsReady).not.toBe(true)
      expect(window.__cogniaResetDb).toBeUndefined()
    } finally {
      unmount()
      jest.useRealTimers()
      boot.__resetBootCapabilitiesForTesting(original)
    }
  })

  it.each(["eager", "main"] as const)(
    "reports plugin failure even when the %s request did not overlap bridge setup",
    async (profile) => {
      process.env.NEXT_PUBLIC_E2E = "1"
      const boot = await import("@/lib/boot/capabilities")
      const original = boot.getBootProfile()
      const location = window.location.href
      boot.__resetBootCapabilitiesForTesting(profile)
      useAccountStore.setState({ unlockedAccountId: "loaded-account" })
      const fail = () => {
        window.__cogniaPluginRuntimeReady = false
        boot.markBootCapabilityFailed("plugin-runtime", new Error("fixture initialization failed"))
      }
      if (profile === "eager") fail()
      else window.history.replaceState(null, "", "/plugins")
      jest.useFakeTimers()
      const { unmount } = render(<ExposeTestGlobals />)
      try {
        if (profile === "main") {
          await jest.advanceTimersByTimeAsync(25)
          expect(window.__cogniaTestGlobalsFailure).toBeUndefined()
          expect(window.__cogniaTestGlobalsReady).not.toBe(true)
          const request = boot.ensureBootCapability("plugin-runtime")
          fail()
          await expect(request).rejects.toThrow("fixture initialization failed")
        }
        await jest.advanceTimersByTimeAsync(25)
        expect(window.__cogniaTestGlobalsFailure).toBe("plugin-runtime")
        expect(window.__cogniaTestGlobalsReady).not.toBe(true)
        expect(window.__cogniaResetDb).toBeUndefined()
        expect(jest.getTimerCount()).toBe(0)
      } finally {
        unmount()
        jest.useRealTimers()
        window.history.replaceState(null, "", location)
        boot.__resetBootCapabilitiesForTesting(original)
      }
    }
  )

  it("fails when the requested plugin runtime never starts for an unlocked account", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    useAccountStore.setState({ unlockedAccountId: "loaded-account" })
    jest.useFakeTimers()
    const { unmount } = render(<ExposeTestGlobals />)
    try {
      await jest.advanceTimersByTimeAsync(21_000)
      expect(window.__cogniaTestGlobalsFailure).toBe("plugin-runtime")
      expect(window.__cogniaTestGlobalsReady).not.toBe(true)
      expect(window.__cogniaResetDb).toBeUndefined()
    } finally {
      unmount()
      jest.useRealTimers()
    }
  })

  it("exposes the development home bridge when only core chat is requested", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    const { __resetBootCapabilitiesForTesting, getBootProfile, markBootCapabilityReady } =
      await import("@/lib/boot/capabilities")
    const original = getBootProfile()
    __resetBootCapabilitiesForTesting("main")
    markBootCapabilityReady("core-chat")
    useAccountStore.setState({ unlockedAccountId: "loaded-account" })
    const { unmount } = render(<ExposeTestGlobals />)
    try {
      await waitFor(() => expect(window.__cogniaTestGlobalsReady).toBe(true))
      expect(window.__cogniaPluginRuntimeReady).toBeUndefined()
      expect(window.__cogniaAccountUnlocked).toBe(true)
      expect(window.__cogniaTestGlobalsFailure).toBeUndefined()
    } finally {
      unmount()
      __resetBootCapabilitiesForTesting(original)
    }
  })

  it("waits for an in-progress plugin schema upgrade before opening the fixture bridge", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    window.__cogniaPluginRuntimeReady = false

    render(<ExposeTestGlobals />)

    await waitFor(() => {
      expect(window.__cogniaE2EWebRtcReady).toBe(true)
    })
    expect(window.__cogniaTestGlobalsReady).not.toBe(true)

    window.__cogniaPluginRuntimeReady = true
    await waitFor(() => {
      expect(window.__cogniaTestGlobalsReady).toBe(true)
    })
  })

  it("__cogniaResetDb re-points at the bare account db, not the double-suffixed physical name", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    await provisionBrowserVault("acct_e2e_vault", "correct horse battery staple")
    // Simulate a boot that already activated the ENCRYPTED account db — its
    // physical name carries `-encrypted-v1`, which the reset must strip before
    // re-activating. Passing it verbatim produced `…-encrypted-v1-encrypted-v1`
    // and the re-seed threw "Account content cipher is locked" (E2E flake).
    activateAccountDatabase("acct_e2e_vault")
    render(<ExposeTestGlobals />)
    await waitFor(() => {
      expect(window.__cogniaTestGlobalsReady).toBe(true)
    })

    await window.__cogniaResetDb!()

    expect(getDb().name).toBe("cognia-account-acct_e2e_vault-encrypted-v1")
    // Settings writes go through the account content cipher — this is the
    // call that used to throw when the doubled name was activated instead.
    await window.__cogniaSetSettings!({ mobileRuntimeMode: "standalone" })
  })

  it("enqueues mobile work with the active target scope and preserves failures", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    await provisionBrowserVault("acct_e2e_vault", "correct horse battery staple")
    activateAccountDatabase("acct_e2e_vault")
    setActiveRuntimeTargetContext("acct_e2e_vault", "standalone-local")
    render(<ExposeTestGlobals />)
    await waitFor(() => expect(window.__cogniaTestGlobalsReady).toBe(true))

    const id = await window.__cogniaEnqueueOutbound!({
      command: "app_settings_update",
      payload: { theme: "dark" },
    })
    await expect(getDb().mobileOutboundQueue.get(id)).resolves.toMatchObject({
      accountId: "acct_e2e_vault",
      targetId: "standalone-local",
      command: "app_settings_update",
      payload: { theme: "dark" },
      status: "pending",
    })
    await expect(window.__cogniaReadMobileOutbound!()).resolves.toEqual([
      expect.objectContaining({ id, payload: { theme: "dark" }, targetId: "standalone-local" }),
    ])
    clearActiveRuntimeTargetContext()
    await expect(
      window.__cogniaEnqueueOutbound!({ command: "app_settings_update" })
    ).rejects.toThrow("Outbound queue requires an active account and runtime target.")
  })

  it("reads outbound recovery fixtures through the active target cipher", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    await provisionBrowserVault("acct_e2e_vault", "correct horse battery staple")
    activateAccountDatabase("acct_e2e_vault", "outbound-fixture-host")
    render(<ExposeTestGlobals />)
    await waitFor(() => expect(window.__cogniaTestGlobalsReady).toBe(true))
    const job = {
      id: "outbound-fixture",
      adapterId: "fixture-adapter",
      conversationKey: "telegram:fixture-adapter:fixture-chat",
      request: {
        conversationRef: {
          platform: "telegram" as const,
          adapterId: "fixture-adapter",
          chatId: "fixture-chat",
        },
        segments: [{ type: "text" as const, text: "Synthetic queued message" }],
        metadata: { idempotencyKey: "outbound-fixture-key" },
      },
      status: "deadlettered" as const,
      attempts: 5,
      lastErrorCode: "network",
      createdAt: Date.now(),
      nextAttemptAt: Date.now(),
      idempotencyKey: "outbound-fixture-key",
      source: "manual" as const,
    }
    await window.__cogniaE2EOutbound!.seed([job])
    const { appendAudit } = await import("@/lib/connectors/audit")
    await appendAudit({
      adapterId: job.adapterId,
      kind: "outbound.replayed",
      at: Date.now(),
      fields: { jobId: job.id },
    })
    await expect(window.__cogniaE2EOutbound!.read()).resolves.toMatchObject({
      jobs: [job],
      audit: [expect.objectContaining({ kind: "outbound.replayed", fields: { jobId: job.id } })],
    })
    activateAccountDatabase("acct_e2e_vault", "other-fixture-host")
    await expect(window.__cogniaE2EOutbound!.read()).resolves.toEqual({ jobs: [], audit: [] })
  })

  it("reads persisted session execution context through the active account cipher", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    await provisionBrowserVault("acct_e2e_vault", "correct horse battery staple")
    activateAccountDatabase("acct_e2e_vault")
    render(<ExposeTestGlobals />)
    await waitFor(() => expect(window.__cogniaTestGlobalsReady).toBe(true))
    const { createSession } = await import("@/lib/db/sessions")
    const executionContext = {
      location: "local" as const,
      projectId: "project_e2e",
      projectRoot: "/tmp/cognia-workflow-e2e",
      taskWorkspace: { taskId: "task_e2e", workspaceKey: "workspace_e2e" },
    }
    const session = await createSession({
      title: "Persisted execution",
      model: "claude-sonnet-5",
      projectId: "project_e2e",
      executionContext,
    })
    await expect(window.__cogniaReadSessions!()).resolves.toEqual(
      expect.arrayContaining([
        {
          database: "cognia-account-acct_e2e_vault-encrypted-v1",
          id: session.id,
          projectId: "project_e2e",
          executionContext,
        },
      ])
    )
  })

  it("reads all execution runs or one session with ordered decrypted events", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    await provisionBrowserVault("acct_e2e_vault", "correct horse battery staple")
    activateAccountDatabase("acct_e2e_vault")
    render(<ExposeTestGlobals />)
    await waitFor(() => expect(window.__cogniaTestGlobalsReady).toBe(true))
    const { createExecutionRun, runEventJournal, semanticRunEvent } =
      await import("@/lib/db/execution-runs")
    for (const sessionId of ["session-one", "session-two"]) {
      await createExecutionRun({
        id: `run-${sessionId}`,
        kind: "agent-turn",
        sourceId: `run-${sessionId}`,
        sessionId,
        title: "Encrypted chat run",
        status: "queued",
        currentRevision: 0,
        startedAt: 1,
        updatedAt: 1,
      })
      await runEventJournal.append(
        `run-${sessionId}`,
        semanticRunEvent("run.started", { surface: "chat" }, { ts: 2 })
      )
      await runEventJournal.append(
        `run-${sessionId}`,
        semanticRunEvent("run.completed", { summary: "Decrypted summary" }, { ts: 3 })
      )
    }
    const runs = await window.__cogniaReadExecutionRuns!("session-one")
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ id: "run-session-one", status: "completed" })
    expect(runs[0].events.map((event) => event.type)).toEqual(["run.started", "run.completed"])
    expect(runs[0].events[1].payload).toMatchObject({ summary: "Decrypted summary" })
    expect(await window.__cogniaReadExecutionRuns!()).toHaveLength(2)
    expect(await window.__cogniaReadExecutionRuns!("missing")).toEqual([])
  })

  it("__cogniaReadMessages returns the text an encrypted account database stores", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    await provisionBrowserVault("acct_e2e_vault", "correct horse battery staple")
    activateAccountDatabase("acct_e2e_vault")
    render(<ExposeTestGlobals />)
    await waitFor(() => {
      expect(window.__cogniaTestGlobalsReady).toBe(true)
    })
    const [{ createSession }, { persistMessages }] = await Promise.all([
      import("@/lib/db/sessions"),
      import("@/lib/db/messages"),
    ])
    // A model skips the default-preset auto-apply, which is not under test.
    const session = await createSession({ title: "Durable turn", model: "claude-sonnet-5" })
    await persistMessages(session.id, [
      { id: "u1", role: "user", parts: [{ type: "text", text: "ping" }] },
      {
        id: "a1",
        role: "assistant",
        parts: [
          { type: "reasoning", text: "not the reply" },
          { type: "text", text: "po" },
          { type: "text", text: "ng" },
        ],
      },
    ])

    // What a raw IndexedDB reader sees: the envelope, not the message.
    const raw = await new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
      const open = indexedDB.open(getDb().name)
      open.onerror = () => reject(open.error)
      open.onsuccess = () => {
        const request = open.result.transaction("messages").objectStore("messages").getAll()
        request.onsuccess = () => {
          open.result.close()
          resolve(request.result)
        }
        request.onerror = () => reject(request.error)
      }
    })
    expect(raw.length).toBeGreaterThan(0)
    expect(raw.every((row) => row.parts === undefined)).toBe(true)

    await expect(window.__cogniaReadMessages!()).resolves.toEqual(
      expect.arrayContaining([
        {
          database: "cognia-account-acct_e2e_vault-encrypted-v1",
          sessionId: session.id,
          role: "user",
          text: "ping",
        },
        {
          database: "cognia-account-acct_e2e_vault-encrypted-v1",
          sessionId: session.id,
          role: "assistant",
          text: "pong",
        },
      ])
    )
  })

  it("persists a full sidebar batch in the same encrypted project in oldest-first order", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    await provisionBrowserVault("acct_e2e_vault", "temporary sidebar fixture")
    activateAccountDatabase("acct_e2e_vault")
    const { unmount } = render(<ExposeTestGlobals />)
    await waitFor(() => expect(window.__cogniaTestGlobalsReady).toBe(true))
    const db = getDb()
    const { persistActiveProjectId } = await import("@/lib/db/projects")
    const projectId = "sidebar-workspace"
    await persistActiveProjectId(projectId)
    const batch = jest.spyOn(db.sessions, "bulkAdd")
    const rows = [
      { title: "Oldest", folderId: "first-folder" },
      { title: "Loose" },
      { title: "Newest", folderId: "last-folder" },
    ]
    try {
      expect(await window.__cogniaSeedSidebarHistory!([])).toEqual([])
      const ids = await window.__cogniaSeedSidebarHistory!(rows)
      expect(new Set(ids).size).toBe(rows.length)
      expect(batch).toHaveBeenCalledTimes(1)
      const saved = await db.sessions.bulkGet(ids)
      expect(saved.map((row) => ({ title: row?.title, folderId: row?.folderId }))).toEqual(rows)
      expect(saved.map((row) => row?.projectId)).toEqual(rows.map(() => projectId))
      expect(saved[0]!.updatedAt).toBeLessThan(saved[1]!.updatedAt)
      expect(saved[1]!.updatedAt).toBeLessThan(saved[2]!.updatedAt)
      expect(await db.messages.count()).toBe(0)
    } finally {
      batch.mockRestore()
      unmount()
    }
    expect(window.__cogniaSeedSidebarHistory).toBeUndefined()
  })

  it("does not seed a history after the target changes while loading the session repository", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    await provisionBrowserVault("acct_e2e_vault", "temporary sidebar fixture")
    activateAccountDatabase("acct_e2e_vault")
    render(<ExposeTestGlobals />)
    await waitFor(() => expect(window.__cogniaTestGlobalsReady).toBe(true))
    const rows = [{ title: "First" }, { title: "Second" }]
    const pending = window.__cogniaSeedSidebarHistory!(rows)
    activateAccountDatabase("acct_e2e_vault", "web-standalone")
    await expect(pending).rejects.toMatchObject({ name: "DatabaseScopeChangedError" })
    expect(await getDb().sessions.count()).toBe(0)
  })

  it("files an empty sidebar conversation at creation without reading a transcript", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    await provisionBrowserVault("acct_e2e_vault", "correct horse battery staple")
    activateAccountDatabase("acct_e2e_vault")
    render(<ExposeTestGlobals />)
    await waitFor(() => expect(window.__cogniaTestGlobalsReady).toBe(true))
    const db = getDb()
    const updates = jest.fn()
    const reads = jest.spyOn(db.messages, "where")
    db.sessions.hook("updating", updates)
    try {
      const { sessionId, messageIds } = await window.__cogniaSeedConversation!({
        title: "History 0",
        folderId: "section-a",
        turns: 0,
      })
      expect(messageIds).toEqual([])
      expect(await db.sessions.get(sessionId)).toMatchObject({
        title: "History 0",
        folderId: "section-a",
      })
      expect(updates).not.toHaveBeenCalled()
      expect(reads).not.toHaveBeenCalled()
    } finally {
      db.sessions.hook("updating").unsubscribe(updates)
      reads.mockRestore()
    }
    const table = await window.__cogniaSeedConversation!({ turns: 0, media: { tableRows: 3 } })
    expect(table.messageIds).toHaveLength(2)
    const rows = await db.messages.where("sessionId").equals(table.sessionId).toArray()
    expect(rows.map((row) => row.id).sort()).toEqual([...table.messageIds].sort())
  })

  it("creates a group chat with the requested members in the unlocked account", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    await provisionBrowserVault("acct_e2e_vault", "correct horse battery staple")
    activateAccountDatabase("acct_e2e_vault")
    render(<ExposeTestGlobals />)
    await waitFor(() => expect(window.__cogniaTestGlobalsReady).toBe(true))

    const characterId = await window.__cogniaSeedCharacter!({ name: "Reviewer" })
    const draft = { name: "Review team", members: [{ characterId }] }
    const id = await window.__cogniaSeedTeam!(draft)
    expect(await getDb().teams.get(id)).toMatchObject(draft)
    const { sessionId } = await window.__cogniaSeedConversation!({ turns: 1, teamId: id })
    expect(await getDb().sessions.get(sessionId)).toMatchObject({ kind: "team", teamId: id })
    await expect(window.__cogniaSeedTeam!({ ...draft, members: [] })).rejects.toThrow(
      "A team needs at least one member"
    )
  })

  it("seeds durable Squad runs with frozen launch authority from the team's security config", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    await provisionBrowserVault("acct_e2e_vault", "correct horse battery staple")
    activateAccountDatabase("acct_e2e_vault")
    const [{ useAgentTeamStore }, { AGENT_TEAM_SECURITY_CONFIG_KEYS }] = await Promise.all([
      import("@/stores/squads/agent-team-store/store"),
      import("@cognia/plugin-contract/types/agent/agent-team-runtime"),
    ])
    const team = useAgentTeamStore.getState().createTeam({
      name: "Seed authority",
      task: "Review evidence",
      config: { allowedTools: ["Read"], disallowedTools: ["Bash"], requirePlanApproval: true },
    })
    render(<ExposeTestGlobals />)
    await waitFor(() => expect(window.__cogniaTestGlobalsReady).toBe(true))
    const { runId } = await window.__cogniaSeedSquadRun!({
      teamId: team.id,
      objective: team.task,
      status: "paused",
    })
    const run = await getDb().agentTeamRuns.get(runId)
    expect(run?.executionConstraints).toMatchObject({
      version: 1,
      origin: "interactive",
      triggeredFrom: { source: "ui" },
      requirePlanApprovalFloor: true,
      permissionCeiling: {
        permissionMode: "default",
        allowedTools: ["Read"],
        disallowedTools: ["Bash"],
      },
      teamConfig: { allowedTools: ["Read"], disallowedTools: ["Bash"], requirePlanApproval: true },
    })
    expect(Object.keys(run!.executionConstraints!.teamConfig!)).toEqual(
      AGENT_TEAM_SECURITY_CONFIG_KEYS.filter((key) => team.config[key] !== undefined)
    )
    useAgentTeamStore.getState().updateTeam(team.id, {
      config: { ...team.config, allowedTools: ["Read", "Bash"], requirePlanApproval: false },
    })
    expect((await getDb().agentTeamRuns.get(runId))?.executionConstraints).toEqual(
      run?.executionConstraints
    )
  })

  it("__cogniaE2EWebRtc.getState returns 'idle' before connect and reconnectNow returns 'no-instance'", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    render(<ExposeTestGlobals />)
    await waitFor(() => {
      expect(window.__cogniaTestGlobalsReady).toBe(true)
    })
    // No handshake started yet — the seam reports a benign default rather than
    // throwing, so the driver can poll state before connect().
    expect(window.__cogniaE2EWebRtc!.getState()).toBe("idle")
    expect(window.__cogniaE2EWebRtc!.reconnectNow()).toBe("no-instance")
  })

  it("seeds a sendable connector draft with canonical segments and preview", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    render(<ExposeTestGlobals />)
    await waitFor(() => {
      expect(window.__cogniaTestGlobalsReady).toBe(true)
    })

    const id = await window.__cogniaSeedConnectorDraft!({
      adapterId: "adapter-e2e",
      conversationKey: "lark:adapter-e2e:chat-e2e",
      content: "Pending reply",
    })
    const row = await getDb().connectorDrafts.get(id)

    expect(row).toMatchObject({
      id,
      conversationKey: "lark:adapter-e2e:chat-e2e",
      segments: [{ type: "text", text: "Pending reply" }],
      status: "pending",
      outboundPreview: {
        conversationRef: {
          platform: "lark",
          adapterId: "adapter-e2e",
          chatId: "chat-e2e",
        },
        segments: [{ type: "text", text: "Pending reply" }],
        metadata: { idempotencyKey: expect.any(String) },
      },
    })
  })

  it("plays a staged conversation into storage, the live store, plans and artifacts", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    await provisionBrowserVault("acct_e2e_vault", "correct horse battery staple")
    activateAccountDatabase("acct_e2e_vault")
    // The seam waits for an unlocked account and plugin runtime readiness before
    // opening the fixture bridge.
    const { useAccountStore } = await import("@/stores/account/account-store")
    useAccountStore.setState({ unlockedAccountId: "acct_e2e_vault" })
    window.__cogniaPluginRuntimeReady = true
    render(<ExposeTestGlobals />)
    await waitFor(() => {
      expect(window.__cogniaTestGlobalsReady).toBe(true)
    })

    const { sessionId, stageCount } = await window.__cogniaSeedStagedConversation!({
      title: "Release 2.4.0",
      stages: [
        {
          kind: "append",
          message: { id: "u1", role: "user", parts: [{ type: "text", text: "Fix it" }] },
        },
        { kind: "append", message: { id: "a1", role: "assistant", parts: [] } },
        { kind: "stream", messageId: "a1", text: "On it.", chunkSize: 2, intervalMs: 0 },
        {
          kind: "addPart",
          messageId: "a1",
          part: {
            type: "tool-Bash",
            toolCallId: "t1",
            state: "input-available",
            input: { command: "pnpm test" },
          },
        },
        {
          kind: "patchPart",
          messageId: "a1",
          toolCallId: "t1",
          patch: { state: "output-error", errorText: "1 failed" },
        },
        { kind: "plan", title: "Ship 2.4.0", stepTitles: ["Fix", "Push"] },
        {
          kind: "artifact",
          messageId: "a1",
          title: "launch-notes.md",
          content: "# 2.4.0",
          artifactType: "document",
          language: "markdown",
        },
        {
          kind: "approval",
          toolCallId: "t1",
          toolName: "Bash",
          input: { command: "pnpm test" },
          title: "Run the check",
        },
      ],
    })
    expect(stageCount).toBe(8)

    let last = { index: -1, done: false }
    while (!last.done) last = await window.__cogniaAdvanceStage!(sessionId)
    expect(last.index).toBe(7)

    // Read back in transcript order, which is what a reload of the session shows.
    const { listMessages } = await import("@/lib/db/messages")
    expect((await getDb().sessions.get(sessionId))?.programmaticCreator).toBe("dev-fixture")
    const stored = await listMessages(sessionId)
    expect(stored.map((m) => m.id)).toEqual(["u1", "a1"])
    const storedParts = stored[1].parts as Array<Record<string, unknown>>
    expect(storedParts.map((p) => p.type)).toEqual(["text", "tool-Bash", "artifact"])
    expect(storedParts[0]).toMatchObject({ text: "On it." })

    const { useChatStore } = await import("@/stores/chat/chat-store")
    const state = useChatStore.getState()
    const live = state.sessions[sessionId]?.messages ?? []
    const liveParts = (live[1]?.parts ?? []) as Array<Record<string, unknown>>
    expect(liveParts.find((p) => p.toolCallId === "t1")).toMatchObject({ state: "output-error" })
    expect(state.sessions[sessionId]?.pendingApprovals).toEqual([
      expect.objectContaining({
        sessionId,
        requestId: "demo-approval-t1",
        toolUseID: "t1",
        toolName: "Bash",
        title: "Run the check",
      }),
    ])
    const artifactPart = liveParts.find((p) => p.type === "artifact")
    expect(artifactPart).toMatchObject({ title: "launch-notes.md", kind: "document" })

    const { useArtifactStore } = await import("@/stores/artifact/artifact-store")
    const artifact = useArtifactStore.getState().artifacts[artifactPart!.artifactId as string]
    expect(artifact).toMatchObject({ sessionId, title: "launch-notes.md", content: "# 2.4.0" })

    const { listPlansBySession } = await import("@/lib/db/plans")
    const plans = await listPlansBySession(sessionId)
    expect(plans).toHaveLength(1)
    expect(plans[0]).toMatchObject({
      title: "Ship 2.4.0",
      status: "awaiting_approval",
      source: "exit_plan_mode",
    })

    await expect(window.__cogniaAdvanceStage!("missing")).rejects.toThrow(
      "No staged conversation for session missing"
    )
    useAccountStore.setState({ unlockedAccountId: null })
  })

  it("refuses to seed a staged conversation when no account unlocks within 20s", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    const { useAccountStore } = await import("@/stores/account/account-store")
    useAccountStore.setState({ unlockedAccountId: null })
    render(<ExposeTestGlobals />)
    await waitFor(() => {
      expect(window.__cogniaTestGlobalsReady).toBe(true)
    })
    jest.useFakeTimers()
    try {
      const seeded = window.__cogniaSeedStagedConversation!({
        title: "Locked",
        stages: [
          {
            kind: "append",
            message: { id: "u1", role: "user", parts: [{ type: "text", text: "Hello" }] },
          },
        ],
      })
      const outcome = expect(seeded).rejects.toThrow(
        "Staged conversation: the account did not unlock within 20s"
      )
      await jest.advanceTimersByTimeAsync(20_100)
      await outcome
    } finally {
      jest.useRealTimers()
    }
  })

  it("__cogniaStreamReply streams a turn with its tools into an open conversation", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    const { useChatStore } = await import("@/stores/chat/chat-store")
    const question = { id: "q", role: "user", parts: [{ type: "text", text: "hi" }] }
    useChatStore.getState().replaceMessagesForSession("stream-s", [question] as never)
    render(<ExposeTestGlobals />)
    await waitFor(() => expect(window.__cogniaTestGlobalsReady).toBe(true))
    try {
      const result = await window.__cogniaStreamReply!({
        sessionId: "stream-s",
        chars: 300,
        tokensPerSecond: 2_000,
        toolCalls: 1,
      })
      expect(result.landed).toEqual(result.replies)
      expect(result.replies.map((reply) => reply.text).join("").length).toBeGreaterThan(300)
      const slice = useChatStore.getState().sessions["stream-s"]!
      expect(slice.status).toBe("idle")
      expect(slice.messages.map((message) => message.id)).toEqual([
        "q",
        expect.stringMatching(/^question-/),
        ...result.replies.map((reply) => reply.id),
      ])
      expect(result.replies.every((reply) => reply.id.startsWith("stream-reply-"))).toBe(true)
      expect(slice.messages[2]!.parts.at(-1)).toMatchObject({
        type: "tool-Bash",
        state: "output-available",
      })
    } finally {
      useChatStore.getState().clear()
    }
  })

  it("removes every global on unmount", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    const { unmount } = render(<ExposeTestGlobals />)
    await waitFor(() => {
      expect(window.__cogniaTestGlobalsReady).toBe(true)
    })
    unmount()
    for (const k of cleanWindowKeys) {
      if (k === "__cogniaTestGlobalsReady" || k === "__cogniaE2EWebRtcReady") {
        expect((window as unknown as Record<string, unknown>)[k]).toBe(false)
      } else {
        expect((window as unknown as Record<string, unknown>)[k as string]).toBeUndefined()
      }
    }
  })

  it("__cogniaSaveCompanionConfig persists only public target data outside the Browser Vault", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    await provisionBrowserVault("acct_e2e_vault", "correct horse battery staple")
    setActiveRuntimeTargetContext("acct_e2e_vault", "standalone-local")
    __setRuntimeTargetRegistrarForTests(async (config) => {
      setActiveRuntimeTargetContext("acct_e2e_vault", config.targetId!)
    })
    render(<ExposeTestGlobals />)
    await waitFor(() => {
      expect(window.__cogniaTestGlobalsReady).toBe(true)
    })
    await window.__cogniaSaveCompanionConfig!({
      baseUrl: "https://192.168.1.42:7891",
      devicePrivateKeyJwk: { kty: "EC", crv: "P-256", d: "device-private" },
      deviceKeyThumbprint: "device-thumbprint",
      deviceId: "device_abc",
      serverVersion: "1.2.3",
    })
    const stored = window.localStorage.getItem("cognia.companion.hosts.v2")
    expect(stored).not.toBeNull()
    expect(stored).toContain("https://192.168.1.42:7891")
    expect(stored).not.toContain("device-private")

    await window.__cogniaClearCompanionConfig!()
    expect(window.localStorage.getItem("cognia.companion.hosts.v2") ?? "").not.toContain(
      "https://192.168.1.42:7891"
    )
  })

  it("__cogniaSetMockBaseUrls round-trips through localStorage", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    render(<ExposeTestGlobals />)
    await waitFor(() => {
      expect(window.__cogniaTestGlobalsReady).toBe(true)
    })
    await window.__cogniaSetMockBaseUrls!({
      anthropic: "http://127.0.0.1:7892",
      github: "http://127.0.0.1:7893",
    })
    expect(window.__cogniaMockBaseUrls).toEqual({
      anthropic: "http://127.0.0.1:7892",
      github: "http://127.0.0.1:7893",
    })
    const raw = window.localStorage.getItem("cognia.e2e.mockBaseUrls.v1")
    expect(raw).not.toBeNull()
    expect(JSON.parse(raw!).github).toBe("http://127.0.0.1:7893")

    // Merge semantics: a second call patches existing keys, doesn't replace.
    await window.__cogniaSetMockBaseUrls!({ lark: "http://127.0.0.1:7894" })
    expect(window.__cogniaMockBaseUrls).toEqual({
      anthropic: "http://127.0.0.1:7892",
      github: "http://127.0.0.1:7893",
      lark: "http://127.0.0.1:7894",
    })
  })
})
