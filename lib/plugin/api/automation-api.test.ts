/**
 * Tests for the desktop Automation Plugin API (`ctx.automation`).
 *
 * Verifies: (1) every method is gated behind its specific `automation:*`
 * permission, (2) granted calls forward to the `lib/automation/client`
 * `desktop.*` surface, and (3) every call is stamped with
 * `{ surface: "plugin", pluginId }` so the Rust per-surface gate fires.
 */

import { createAutomationAPI } from "./automation-api"
import { backgroundWindow } from "@/lib/automation/client"
import {
  getComputerUsePipSnapshot,
  beginComputerUsePipRun,
  publishComputerUseActivity,
  publishComputerUsePipFrame,
  getComputerUsePipPresentationIds,
} from "@/lib/automation/computer-use-pip"
import { getPermissionGuard, resetPermissionGuard } from "@/lib/plugin/security"
import { PermissionError } from "@/lib/plugin/security/permission-guard"
import { clickScreenText, findScreenText } from "@/lib/automation/ocr-click"
jest.mock("@/lib/automation/ocr-click", () => ({
  findScreenText: jest.fn(async () => ({ matches: [] })),
  clickScreenText: jest.fn(async () => ({ ok: true })),
}))

const sessionPinsMock = jest.fn()
jest.mock("@/lib/chat/desktop-element-pins", () => ({
  sessionDesktopElementPins: (...args: unknown[]) => sessionPinsMock(...args),
}))

/** What the conversation says about its window. */
let conversation: object = {}
jest.mock("@/lib/db/sessions", () => ({ getSession: async () => conversation }))

const desktop = {
  capabilities: jest.fn(async () => ({ screenshot: true })),
  getFocus: jest.fn(async () => ({ name: "btn" })),
  readTree: jest.fn(async () => [{ name: "root" }]),
  cursorPosition: jest.fn(async () => ({ x: 1, y: 2 })),
  pickAtPoint: jest.fn(async () => ({ name: "picked" })),
  screenshot: jest.fn(async () => ({ width: 10, height: 10, dataB64: "" })),
  listApps: jest.fn(async () => [{ displayName: "Notes" }]),
  getAppState: jest.fn(async () => ({ sessionId: "desktop-1", lineageId: "l1", revision: 1 })),
  queryElements: jest.fn(async () => []),
  expandElement: jest.fn(async () => ({ elements: [] })),
  performAction: jest.fn(async () => ({ success: true })),
  zoom: jest.fn(async () => ({
    sessionId: "desktop-1",
    lineageId: "l1",
    revision: 1,
    region: { x: 0, y: 0, width: 10, height: 10 },
    screenshot: { bytes: "WlZa", width: 10, height: 10, capturedAt: 1, format: "png" },
  })),
}
jest.mock("@/lib/automation/client", () => ({
  backgroundWindow: { reserved: jest.fn(() => false) },
  desktop: new Proxy(
    {},
    {
      get:
        (_t, prop: string) =>
        (...args: unknown[]) =>
          (desktop as Record<string, (...a: unknown[]) => unknown>)[prop](...args),
    }
  ),
}))

const PLUGIN = "auto-plugin"
const PLUGIN_CTX = { surface: "plugin", pluginId: PLUGIN }

describe("createAutomationAPI", () => {
  let guard: ReturnType<typeof getPermissionGuard>

  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(backgroundWindow.reserved).mockReset().mockReturnValue(false)
    resetPermissionGuard()
    guard = getPermissionGuard({ confirmDangerousByDefault: false })
  })

  it("gates each method behind its specific automation permission", () => {
    guard.registerPlugin(PLUGIN, [])
    const api = createAutomationAPI(PLUGIN)
    expect(() => api.screenshot()).toThrow(PermissionError)
    expect(() => api.captureDisplay()).toThrow(PermissionError)
    expect(() => api.listApps()).toThrow(PermissionError)
    expect(() => api.getFocus()).toThrow(PermissionError)
    expect(() => api.performAction({} as never)).toThrow(PermissionError)
    expect(() => api.clickText({} as never)).toThrow(PermissionError)
  })

  it("does not let an unrelated permission unlock another group", () => {
    guard.registerPlugin(PLUGIN, ["automation:read"])
    const api = createAutomationAPI(PLUGIN)
    // read is granted...
    expect(() => api.getFocus()).not.toThrow()
    // ...but acting and capturing are still denied
    expect(() => api.performAction({} as never)).toThrow(PermissionError)
    expect(() => api.screenshot()).toThrow(PermissionError)
  })

  describe("granted (all automation permissions)", () => {
    beforeEach(() =>
      guard.registerPlugin(PLUGIN, [
        "automation:screenshot",
        "automation:read",
        "automation:click",
        "automation:type",
        "automation:pointer",
        "automation:window",
      ])
    )

    it("rejects window-only fields instead of dropping them on an application Host", async () => {
      const api = createAutomationAPI(PLUGIN)
      const only = { windowRef: "private" }
      const origin = { sessionId: "unbound" }
      const locator = { kind: "displayName", displayName: "Editor" } as const
      for (const extra of [
        only,
        { strictBackgroundWindow: 1 },
        { strictBackgroundWindowSlots: 4 },
        { strictBackgroundWindowFind: 1 },
        { findText: "secret" },
        { slot: 3 },
        { candidateId: "candidate" },
        { includeScreenshot: false },
      ]) {
        await expect(api.getAppState("app", locator, extra as never, origin)).rejects.toThrow(
          "WINDOW_HOST_ONLY"
        )
      }
      await expect(
        api.performAction(
          { target: { kind: "element", handle: { ...only, sessionId: "app" } } } as never,
          origin
        )
      ).rejects.toThrow("WINDOW_HOST_ONLY")
      await expect(api.queryElements(only as never, {}, 10, origin)).rejects.toThrow(
        "WINDOW_HOST_ONLY"
      )
      await expect(api.expandElement(only as never, null, 1, origin)).rejects.toThrow(
        "WINDOW_HOST_ONLY"
      )
      await expect(api.zoom(only as never, {} as never, origin)).rejects.toThrow("WINDOW_HOST_ONLY")
      for (const operation of [
        desktop.getAppState,
        desktop.performAction,
        desktop.queryElements,
        desktop.expandElement,
        desktop.zoom,
      ])
        expect(operation).not.toHaveBeenCalled()
    })

    it("rejects foreground input and capture while a chat reserves a slot, including after expiry", async () => {
      jest
        .mocked(backgroundWindow.reserved)
        .mockImplementation(({ sessionId }) => sessionId === "strict")
      const runtime = {
        desktop,
        captureDisplay: jest.fn(),
        getComputerUseSettings: jest.fn(),
        chosenWindow: async () => undefined,
        focusedSessionId: () => "strict",
        sandbox: {
          hostFallbackRuntimeRef: "local",
          activeRefForSession: jest.fn(),
          decorateComputerUseContext: async (_ref: string, context: object) => context,
        },
      }
      const api = createAutomationAPI(PLUGIN, runtime as never)
      const origin = { sessionId: "strict" }
      await expect(api.listApps(origin)).rejects.toThrow("WINDOW_HOST_ONLY")
      await expect(api.performAction({ kind: "click" } as never, origin)).rejects.toThrow(
        "WINDOW_HOST_ONLY"
      )
      await expect(api.screenshot()).rejects.toThrow("WINDOW_HOST_ONLY")
      await expect(api.captureDisplay()).rejects.toThrow("WINDOW_HOST_ONLY")
      for (const operation of [
        desktop.listApps,
        desktop.performAction,
        desktop.screenshot,
        runtime.captureDisplay,
      ])
        expect(operation).not.toHaveBeenCalled()
      await api.listApps({ sessionId: "other" })
      expect(desktop.listApps).toHaveBeenCalledTimes(1)
    })

    it("forwards read calls tagged with the plugin surface", async () => {
      const api = createAutomationAPI(PLUGIN)
      expect(await api.capabilities()).toMatchObject({ screenshot: true })
      await api.getFocus()
      expect(desktop.getFocus).toHaveBeenCalledWith(PLUGIN_CTX)
      await api.readTree()
      expect(desktop.readTree).toHaveBeenCalledWith(null, {}, PLUGIN_CTX)
      await api.cursorPosition()
      expect(desktop.cursorPosition).toHaveBeenCalledWith(PLUGIN_CTX)
      await api.pickAtPoint({ x: 7, y: 8 })
      expect(desktop.pickAtPoint).toHaveBeenCalledWith({ x: 7, y: 8 }, PLUGIN_CTX)
    })

    it("captures the screen with the plugin surface stamped", async () => {
      const api = createAutomationAPI(PLUGIN)
      await api.screenshot({ region: { x: 0, y: 0, width: 5, height: 5 } } as never)
      expect(desktop.screenshot).toHaveBeenCalledWith(
        { region: { x: 0, y: 0, width: 5, height: 5 } },
        PLUGIN_CTX
      )
    })

    it("owns display capture and revision-bound Computer Use provenance", async () => {
      const captureDisplay = jest.fn(async () => new File(["png"], "screen.png"))
      const getComputerUseSettings = jest.fn(() => ({ requireConsent: true }))
      const decorateComputerUseContext = jest.fn(async (_ref, context) => ({
        ...context,
        sandboxConnectionId: "remote-1",
        characterId: "bound-character",
      }))
      const runtime = {
        desktop,
        captureDisplay,
        getComputerUseSettings,
        chosenWindow: async () => undefined,
        focusedSessionId: jest.fn(() => undefined),
        sandbox: {
          hostFallbackRuntimeRef: "host-fallback",
          activeRefForSession: jest.fn(() => "runtime-1"),
          decorateComputerUseContext,
        },
      }
      const api = createAutomationAPI(PLUGIN, runtime as never)

      await expect(api.captureDisplay()).resolves.toMatchObject({ name: "screen.png" })
      expect(captureDisplay).toHaveBeenCalledTimes(1)

      const origin = { sessionId: "chat-1", messageId: "message-1" }
      await api.listApps(origin)
      const expectedContext = {
        surface: "computerUse",
        pluginId: PLUGIN,
        sessionKey: "chat-1",
        turnKey: "message-1",
        forceTier: "perCall",
        sandboxConnectionId: "remote-1",
        characterId: "bound-character",
      }
      expect(desktop.listApps).toHaveBeenCalledWith(expectedContext, undefined)
      expect(decorateComputerUseContext).toHaveBeenCalledWith(
        "runtime-1",
        expect.objectContaining({ surface: "computerUse", pluginId: PLUGIN })
      )

      await api.getAppState("desktop-1", { kind: "displayName", displayName: "Notes" }, {}, origin)
      expect(desktop.getAppState).toHaveBeenCalledWith(
        "desktop-1",
        { kind: "displayName", displayName: "Notes" },
        {},
        expectedContext,
        undefined
      )
      await api.queryElements(
        { sessionId: "desktop-1", lineageId: "l1", revision: 1 },
        { nameContains: "Save" },
        10,
        origin
      )
      expect(desktop.queryElements).toHaveBeenCalledWith(
        { sessionId: "desktop-1", lineageId: "l1", revision: 1 },
        { nameContains: "Save" },
        10,
        expectedContext,
        undefined
      )
      await api.expandElement({ sessionId: "desktop-1" } as never, null, 25, origin)
      expect(desktop.expandElement).toHaveBeenCalledWith(
        { sessionId: "desktop-1" },
        null,
        25,
        expectedContext,
        undefined
      )
      await api.performAction({ kind: "click" } as never, origin)
      expect(desktop.performAction).toHaveBeenCalledWith(
        { kind: "click" },
        expectedContext,
        undefined
      )
      const { signal } = new AbortController()
      await api.performAction({ kind: "click" } as never, { ...origin, signal })
      expect(desktop.performAction).toHaveBeenLastCalledWith(
        { kind: "click" },
        expectedContext,
        signal
      )
    })

    it("lets the caller stop any one call, not only an action", async () => {
      const { signal } = new AbortController()
      const origin = { sessionId: "chat-1", signal }
      const api = createAutomationAPI(PLUGIN)
      const state = { sessionId: "app", lineageId: "l1", revision: 1 }
      const last = (call: jest.Mock) => (call.mock.calls.at(-1) as unknown[]).at(-1)

      await api.listApps(origin)
      expect(last(desktop.listApps)).toBe(signal)
      await api.getAppState("app", { kind: "displayName", displayName: "Notes" }, {}, origin)
      expect(last(desktop.getAppState)).toBe(signal)
      await api.queryElements(state, {}, 10, origin)
      expect(last(desktop.queryElements)).toBe(signal)
      await api.expandElement({ sessionId: "app" } as never, null, 25, origin)
      expect(last(desktop.expandElement)).toBe(signal)
      desktop.zoom.mockResolvedValueOnce({ screenshot: null } as never)
      await api.zoom(state, { x: 0, y: 0, width: 1, height: 1 }, origin)
      expect(last(desktop.zoom)).toBe(signal)

      const text = { query: "Next", state: state as never }
      await api.findText(text, origin)
      expect(jest.mocked(findScreenText).mock.calls.at(-1)![0]).toMatchObject({ signal })
      await api.clickText(text, origin)
      expect(jest.mocked(clickScreenText).mock.calls.at(-1)![0]).toMatchObject({ signal })
      const own = new AbortController().signal
      await api.clickText({ ...text, signal: own }, origin)
      expect(jest.mocked(clickScreenText).mock.calls.at(-1)![0]!.signal).toBe(own)
      // The Host gets the signal, and not as a part of what it judges the call by.
      for (const call of [desktop.listApps, desktop.getAppState]) {
        expect((call.mock.calls.at(-1) as unknown[]).at(-2)).not.toHaveProperty("signal")
      }
    })

    it("cancels between resolving the desktop binding and dispatch", async () => {
      const controller = new AbortController()
      const api = createAutomationAPI(PLUGIN, {
        desktop,
        chosenWindow: async () => undefined,
        focusedSessionId: () => "chat",
        getComputerUseSettings: () => undefined,
        sandbox: {
          activeRefForSession: () => "remote",
          decorateComputerUseContext: async (_ref: string, context: unknown) => {
            controller.abort()
            return context
          },
        },
      } as never)
      await expect(
        api.performAction({ kind: "click" } as never, {
          sessionId: "chat",
          signal: controller.signal,
        })
      ).rejects.toMatchObject({ name: "AbortError" })
      await expect(
        api.listApps({ sessionId: "chat", signal: controller.signal })
      ).rejects.toMatchObject({ name: "AbortError" })
      expect(desktop.performAction).not.toHaveBeenCalled()
      expect(desktop.listApps).not.toHaveBeenCalled()
    })

    it("places the call on the send's own runtime ref, not the session's current binding", async () => {
      const activeRefForSession = jest.fn(() => "rebound-later")
      const decorateComputerUseContext = jest.fn(async (_ref, context) => context)
      const runtime = {
        desktop,
        captureDisplay: jest.fn(),
        getComputerUseSettings: jest.fn(() => undefined),
        chosenWindow: async () => undefined,
        focusedSessionId: jest.fn(() => undefined),
        sandbox: {
          hostFallbackRuntimeRef: "host-fallback",
          activeRefForSession,
          decorateComputerUseContext,
        },
      }
      const api = createAutomationAPI(PLUGIN, runtime as never)

      await api.listApps({ sessionId: "chat-1", sandboxRuntimeRef: "send-ref" })

      expect(decorateComputerUseContext).toHaveBeenCalledWith("send-ref", expect.anything())
      expect(activeRefForSession).not.toHaveBeenCalled()
    })

    it("asks for the virtual display only for a screen-off character's own local calls", async () => {
      const sandbox: { id?: string } = {}
      const runtime = {
        desktop,
        captureDisplay: jest.fn(),
        getComputerUseSettings: jest.fn((sessionId?: string) =>
          sessionId === "night" ? { screenOffMode: true } : undefined
        ),
        chosenWindow: async () => undefined,
        focusedSessionId: jest.fn(() => "night"),
        pinnedElements: jest.fn(async () => []),
        sandbox: {
          hostFallbackRuntimeRef: "host-fallback",
          activeRefForSession: jest.fn(() => undefined),
          decorateComputerUseContext: jest.fn(async (_ref, context) => ({
            ...context,
            sandboxConnectionId: sandbox.id,
          })),
        },
      }
      const api = createAutomationAPI(PLUGIN, runtime as never)
      const asked = async (origin?: { sessionId: string }) => {
        await api.listApps(origin)
        return (desktop.listApps as jest.Mock).mock.lastCall![0].screenOffMode
      }

      expect(await asked({ sessionId: "night" })).toBe(true)
      expect(await asked({ sessionId: "day" })).toBeUndefined()
      // The conversation in front does not lend its screen to another caller.
      expect(await asked()).toBeUndefined()
      sandbox.id = "sandbox"
      expect(await asked({ sessionId: "night" })).toBeUndefined()
    })

    it("still upgrades consent from the focused session when the caller has no sessionId", async () => {
      const getComputerUseSettings = jest.fn(() => ({ requireConsent: true }))
      const activeRefForSession = jest.fn(() => undefined)
      const runtime = {
        desktop,
        captureDisplay: jest.fn(),
        getComputerUseSettings,
        chosenWindow: async () => undefined,
        focusedSessionId: jest.fn(() => "focused-chat"),
        sandbox: {
          hostFallbackRuntimeRef: "host-fallback",
          activeRefForSession,
          decorateComputerUseContext: jest.fn(async (_ref, context) => context),
        },
      }
      const api = createAutomationAPI(PLUGIN, runtime as never)

      // A workflow node / plan step / bridge call carries no session of its own.
      await api.listApps()

      expect(getComputerUseSettings).toHaveBeenCalledWith("focused-chat")
      expect(desktop.listApps).toHaveBeenCalledWith(
        expect.objectContaining({ sessionKey: "focused-chat", forceTier: "perCall" }),
        undefined
      )
      // Placement must NOT borrow the focused session's binding.
      expect(activeRefForSession).toHaveBeenCalledWith(undefined)
      expect(runtime.sandbox.decorateComputerUseContext).toHaveBeenCalledWith(
        "host-fallback",
        expect.anything()
      )
    })
  })
})

describe("picture-in-picture live view", () => {
  it("keeps the captured fallback chat when focus changes during context assembly", async () => {
    let reads = 0
    const api = createAutomationAPI(PLUGIN, {
      desktop,
      chosenWindow: async () => undefined,
      focusedSessionId: () => (reads++ === 0 ? "focus-a" : "focus-b"),
      getComputerUseSettings: () => undefined,
      captureDisplay: jest.fn(),
      sandbox: {
        hostFallbackRuntimeRef: "host",
        activeRefForSession: () => undefined,
        decorateComputerUseContext: async (_ref: string, context: object) => context,
      },
    } as never)
    desktop.getAppState.mockResolvedValueOnce({
      screenshot: { bytes: "A", width: 80, height: 60 },
    } as never)
    await api.getAppState("app", { kind: "displayName", displayName: "Editor" })
    expect(desktop.getAppState).toHaveBeenLastCalledWith(
      "app",
      expect.any(Object),
      expect.any(Object),
      expect.objectContaining({ sessionKey: "focus-a" }),
      undefined
    )
    expect(getComputerUsePipSnapshot("focus-a").frame?.src).toContain("A")
    expect(getComputerUsePipPresentationIds("focus-b")).toEqual([])
  })
  it("preserves two app sessions in one chat through get-state, action and zoom", async () => {
    const api = createAutomationAPI(PLUGIN)
    const origin = { sessionId: "multi-chat" }
    desktop.getAppState.mockResolvedValueOnce({
      screenshot: { bytes: "A", width: 800, height: 600, capturedAt: 1 },
    } as never)
    desktop.getAppState.mockResolvedValueOnce({
      screenshot: { bytes: "B", width: 800, height: 600, capturedAt: 2 },
    } as never)
    await api.getAppState("app-a", { kind: "displayName", displayName: "Editor" }, {}, origin)
    await api.getAppState("app-b", { kind: "displayName", displayName: "Browser" }, {}, origin)
    const ids = getComputerUsePipPresentationIds("multi-chat")
    expect(ids).toHaveLength(2)
    expect(getComputerUsePipSnapshot("multi-chat", ids[0])).toMatchObject({
      label: "Editor",
      frame: { src: "data:image/png;base64,A" },
    })
    await api.zoom(
      { sessionId: "app-b", lineageId: "l", revision: 1 },
      { x: 0, y: 0, width: 10, height: 10 },
      origin
    )
    expect(getComputerUsePipPresentationIds("multi-chat")).toEqual(ids)
    expect(getComputerUsePipSnapshot("multi-chat", ids[0]).frame?.src).toContain("A")
    expect(getComputerUsePipSnapshot("multi-chat", ids[1]).action).toBe("zoom")
    await api.findText({ state: { sessionId: "app-a" } } as never, origin)
    await api.clickText({ state: { sessionId: "app-b" } } as never, origin)
    expect(getComputerUsePipPresentationIds("multi-chat")).toEqual(ids)
    expect(getComputerUsePipSnapshot("multi-chat", ids[0]).action).toBe("find_text")
    expect(getComputerUsePipSnapshot("multi-chat", ids[1]).action).toBe("click_text")
  })
  it("routes element and pixel actions for the same app across two authoritative desktops", async () => {
    const api = createAutomationAPI(PLUGIN, {
      desktop,
      chosenWindow: async () => undefined,
      focusedSessionId: () => undefined,
      getComputerUseSettings: () => undefined,
      captureDisplay: jest.fn(),
      sandbox: {
        hostFallbackRuntimeRef: "host",
        activeRefForSession: () => undefined,
        decorateComputerUseContext: async (ref: string, context: object) => ({
          ...context,
          sandboxConnectionId: ref === "runtime-a" ? "desktop-a" : "desktop-b",
        }),
      },
    } as never)
    const a = { sessionId: "multi-desktop", sandboxRuntimeRef: "runtime-a" },
      b = { sessionId: "multi-desktop", sandboxRuntimeRef: "runtime-b" }
    await api.getAppState("browser", { kind: "displayName", displayName: "Browser" }, {}, a)
    await api.getAppState("browser", { kind: "displayName", displayName: "Browser" }, {}, b)
    const ids = getComputerUsePipPresentationIds("multi-desktop")
    expect(ids).toHaveLength(2)
    const idA = ids.find(
      (id) => getComputerUsePipSnapshot("multi-desktop", id).targetConnectionId === "desktop-a"
    )
    const idB = ids.find(
      (id) => getComputerUsePipSnapshot("multi-desktop", id).targetConnectionId === "desktop-b"
    )
    expect(idA).toBeDefined()
    expect(idB).toBeDefined()
    expect(idA).not.toBe(idB)
    await api.performAction(
      { target: { kind: "element", handle: { sessionId: "browser" } } } as never,
      a
    )
    expect(getComputerUsePipSnapshot("multi-desktop", idA).action).toBe("perform_action")
    expect(getComputerUsePipSnapshot("multi-desktop", idB).action).toBe("get_app_state")
    await api.performAction(
      { target: { kind: "pixel", target: { sessionId: "browser" } } } as never,
      b
    )
    expect(getComputerUsePipSnapshot("multi-desktop", idB).action).toBe("perform_action")
    expect(getComputerUsePipPresentationIds("multi-desktop")).toEqual(ids)
  })
  // The PiP surface had no producer on this path: its only publishers lived in
  // the OCR fallback module, so during a real computer-use turn the component
  // mounted, saw no activity, and never appeared.
  const guardFor = (
    permissions: Parameters<ReturnType<typeof getPermissionGuard>["registerPlugin"]>[1]
  ) => {
    resetPermissionGuard()
    const g = getPermissionGuard({ confirmDangerousByDefault: false })
    g.registerPlugin(PLUGIN, permissions)
    return g
  }

  beforeEach(() => {
    jest.clearAllMocks()
    guardFor([
      "automation:screenshot",
      "automation:read",
      "automation:click",
      "automation:type",
      "automation:pointer",
      "automation:window",
    ])
  })

  it("publishes activity and a frame for get_app_state", async () => {
    desktop.getAppState.mockResolvedValueOnce({
      sessionId: "desktop-1",
      lineageId: "l1",
      revision: 3,
      screenshot: { bytes: "QUJD", width: 800, height: 600, capturedAt: 5, format: "png" },
    } as never)
    const api = createAutomationAPI(PLUGIN)
    await api.getAppState("s", { kind: "bundleId", bundleId: "com.apple.Notes" } as never, {}, {
      sessionId: "chat-1",
    } as never)

    const snapshot = getComputerUsePipSnapshot("chat-1")
    expect(snapshot.action).toBe("get_app_state")
    expect(snapshot.phase).toBe("complete")
    expect(snapshot.frame?.src).toContain("QUJD")
  })

  it("does not let a producer from a previous run replace a newer JPEG preview", async () => {
    let finish!: (value: never) => void
    desktop.getAppState.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    beginComputerUsePipRun("late-chat", 1)
    const pending = createAutomationAPI(PLUGIN).getAppState("app", {} as never, {}, {
      sessionId: "late-chat",
    } as never)
    await new Promise((resolve) => setImmediate(resolve))
    beginComputerUsePipRun("late-chat", 2)
    const activity = publishComputerUseActivity("late-chat", "get_app_state")
    publishComputerUsePipFrame(
      "late-chat",
      { output: "NEW", width: 800, height: 600, format: "jpeg", capturedAt: 10 },
      activity
    )
    finish({
      screenshot: { bytes: "OLD", width: 800, height: 600, capturedAt: 500, format: "png" },
    } as never)
    await pending
    expect(getComputerUsePipSnapshot("late-chat")).toMatchObject({
      runId: 2,
      phase: "running",
      frame: { src: "data:image/jpeg;base64,NEW" },
    })
  })

  it("reports a refused action without altering its returned result", async () => {
    const result = { status: "refused", policyDecision: { allowed: false, reason: "Denied" } }
    desktop.performAction.mockResolvedValueOnce(result as never)
    expect(
      await createAutomationAPI(PLUGIN).performAction(
        {} as never,
        { sessionId: "refused-chat" } as never
      )
    ).toBe(result)
    expect(getComputerUsePipSnapshot("refused-chat")).toMatchObject({
      phase: "error",
      error: "Denied",
      targetConnectionId: null,
    })
  })

  it("does not report input the desktop took as a failure", async () => {
    const sent = (disposition: string) =>
      ({ status: "unknown", delivery: { disposition }, evidence: [{ message: "seen" }] }) as never
    const phase = async (disposition: string) => {
      desktop.performAction.mockResolvedValueOnce(sent(disposition))
      await createAutomationAPI(PLUGIN).performAction(
        {} as never,
        { sessionId: "sent-chat" } as never
      )
      return getComputerUsePipSnapshot("sent-chat")
    }
    expect(await phase("deliveredUnverified")).toMatchObject({ phase: "complete" })
    expect(await phase("deliveryUncertain")).toMatchObject({ phase: "error", error: "seen" })
  })

  it("keeps a delayed context resolver owned by the run that invoked it", async () => {
    let finishContext!: (value: unknown) => void
    const api = createAutomationAPI(PLUGIN, {
      desktop,
      chosenWindow: async () => undefined,
      focusedSessionId: () => undefined,
      getComputerUseSettings: () => undefined,
      captureDisplay: jest.fn(),
      sandbox: {
        hostFallbackRuntimeRef: "host",
        activeRefForSession: () => undefined,
        decorateComputerUseContext: () =>
          new Promise((resolve) => {
            finishContext = resolve
          }),
      },
    } as never)
    desktop.getAppState.mockResolvedValueOnce({
      screenshot: { bytes: "OLD", width: 800, height: 600, capturedAt: 500, format: "png" },
    } as never)
    beginComputerUsePipRun("context-chat", 1)
    const pending = api.getAppState("app", {} as never, {}, { sessionId: "context-chat" } as never)
    await new Promise((resolve) => setImmediate(resolve))
    beginComputerUsePipRun("context-chat", 2)
    const current = publishComputerUseActivity("context-chat", "get_app_state")
    publishComputerUsePipFrame(
      "context-chat",
      { output: "NEW", width: 800, height: 600, capturedAt: 10 },
      current
    )
    finishContext({ sessionKey: "context-chat", sandboxConnectionId: "old-target" })
    await pending
    expect(getComputerUsePipSnapshot("context-chat")).toMatchObject({
      runId: 2,
      phase: "running",
      frame: { src: "data:image/png;base64,NEW" },
    })
  })

  it("keeps the same remote preview visible while the next context is resolving", async () => {
    let finishContext!: (value: unknown) => void
    const context = { sessionKey: "remote-chat", sandboxConnectionId: "remote-1" }
    const decorate = jest
      .fn()
      .mockResolvedValueOnce(context)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishContext = resolve
          })
      )
    const api = createAutomationAPI(PLUGIN, {
      desktop,
      chosenWindow: async () => undefined,
      focusedSessionId: () => undefined,
      getComputerUseSettings: () => undefined,
      captureDisplay: jest.fn(),
      sandbox: {
        hostFallbackRuntimeRef: "host",
        activeRefForSession: () => undefined,
        decorateComputerUseContext: decorate,
      },
    } as never)
    desktop.getAppState.mockResolvedValueOnce({
      screenshot: { bytes: "FIRST", width: 800, height: 600, capturedAt: 10, format: "png" },
    } as never)
    desktop.getAppState.mockResolvedValueOnce({
      screenshot: { bytes: "NEXT", width: 800, height: 600, capturedAt: 20, format: "png" },
    } as never)
    await api.getAppState("app", {} as never, {}, { sessionId: "remote-chat" } as never)
    const pending = api.getAppState("app", {} as never, {}, { sessionId: "remote-chat" } as never)
    await new Promise((resolve) => setImmediate(resolve))
    expect(getComputerUsePipSnapshot("remote-chat")).toMatchObject({
      targetConnectionId: "remote-1",
      frame: { src: "data:image/png;base64,FIRST" },
    })
    finishContext(context)
    await pending
    expect(getComputerUsePipSnapshot("remote-chat").frame?.src).toBe("data:image/png;base64,NEXT")
  })

  it("publishes an error phase when the call throws", async () => {
    desktop.performAction.mockRejectedValueOnce(new Error("consent declined"))
    const api = createAutomationAPI(PLUGIN)
    await expect(
      api.performAction({ turnToken: "t" } as never, { sessionId: "chat-2" } as never)
    ).rejects.toThrow("consent declined")

    const snapshot = getComputerUsePipSnapshot("chat-2")
    expect(snapshot.action).toBe("perform_action")
    expect(snapshot.phase).toBe("error")
    expect(snapshot.error).toBe("consent declined")
  })

  it("does not publish a frame when the screenshot was withheld", async () => {
    // A deduped frame carries dimensions but no bytes. Publishing it would
    // blank the live view with an empty image.
    desktop.getAppState.mockResolvedValueOnce({
      sessionId: "desktop-1",
      lineageId: "l1",
      revision: 4,
      screenshot: { bytes: "", width: 800, height: 600, capturedAt: 5, format: "png" },
    } as never)
    const api = createAutomationAPI(PLUGIN)
    await api.getAppState("s", { kind: "bundleId", bundleId: "x" } as never, {}, {
      sessionId: "chat-3",
    } as never)
    expect(getComputerUsePipSnapshot("chat-3").frame).toBeNull()
  })
})

it("S2 refuses marked automation callbacks before the desktop action", async () => {
  const { withPluginExecutionContext } = await import("@/lib/plugin/core/invocation-identity")
  resetPermissionGuard()
  getPermissionGuard({ confirmDangerousByDefault: false }).registerPlugin(PLUGIN, [
    "automation:screenshot",
  ])
  desktop.screenshot.mockClear()
  await withPluginExecutionContext(PLUGIN, { personalEgressBlocked: true }, async () => {
    await expect(createAutomationAPI(PLUGIN).screenshot()).rejects.toMatchObject({
      code: "personal-egress-denied",
    })
    expect(desktop.screenshot).not.toHaveBeenCalled()
  })
})

describe("pinned desktop controls (region picker)", () => {
  const pin = {
    referenceId: "r1",
    reference: {
      platform: "macos",
      app: { pid: 42, name: "Mail" },
      window: { title: "Inbox" },
      isWindow: false,
      role: "AXButton",
      name: "Send",
      bounds: { x: 1, y: 2, width: 3, height: 4 },
      locator: "ael1:abc",
      fingerprint: "6f131ffc4056fe1b",
      capturedAt: 5,
    },
  }
  const notes = { kind: "displayName", displayName: "Mail" } as const

  // The default runtime: its pins come from the conversation's own messages.
  const api = () => createAutomationAPI(PLUGIN)
  const lastReadOptions = () =>
    (desktop.getAppState.mock.calls.at(-1) as unknown[] | undefined)?.[2]

  beforeEach(() => {
    jest.clearAllMocks()
    resetPermissionGuard()
    getPermissionGuard({ confirmDangerousByDefault: false }).registerPlugin(PLUGIN, [
      "automation:read",
      "automation:screenshot",
    ])
    sessionPinsMock.mockResolvedValue([pin])
  })

  it("sends the conversation's own pins with the read, never the caller's", async () => {
    await api().getAppState(
      "app",
      notes,
      {
        maxNodes: 50,
        pinnedElements: [{ referenceId: "forged", locator: "ael1:x", fingerprint: "f" }],
      } as never,
      { sessionId: "chat-1" }
    )
    expect(sessionPinsMock).toHaveBeenCalledWith("chat-1")
    expect(desktop.getAppState).toHaveBeenLastCalledWith(
      "app",
      notes,
      {
        maxNodes: 50,
        pinnedElements: [
          {
            referenceId: "r1",
            locator: "ael1:abc",
            fingerprint: "6f131ffc4056fe1b",
            label: "Send — Mail",
          },
        ],
      },
      expect.objectContaining({ sessionKey: "chat-1" }),
      undefined
    )
  })

  it("drops a caller's pins when the conversation pinned nothing", async () => {
    sessionPinsMock.mockResolvedValue([])
    await api().getAppState(
      "app",
      notes,
      { pinnedElements: [{ referenceId: "forged", locator: "ael1:x", fingerprint: "f" }] } as never,
      { sessionId: "chat-1" }
    )
    expect(lastReadOptions()).toEqual({})
  })

  it("sends none to a sandbox, whose desktop is another machine", async () => {
    const pinnedElements = jest.fn(async () => [
      { referenceId: "r1", locator: "ael1:abc", fingerprint: "6f131ffc4056fe1b" },
    ])
    const sandboxed = createAutomationAPI(PLUGIN, {
      desktop,
      chosenWindow: async () => undefined,
      focusedSessionId: () => "focused-chat",
      getComputerUseSettings: () => undefined,
      captureDisplay: jest.fn(),
      sandbox: {
        hostFallbackRuntimeRef: "host",
        activeRefForSession: () => "runtime-1",
        decorateComputerUseContext: async (_ref: string, context: object) => ({
          ...context,
          sandboxConnectionId: "remote-1",
        }),
      },
      pinnedElements,
    } as never)
    await sandboxed.getAppState("app", notes, {}, { sessionId: "chat-1" })
    expect(pinnedElements).not.toHaveBeenCalled()
    expect(lastReadOptions()).toEqual({})
  })

  it("sends none for a caller with no conversation, not the focused one's", async () => {
    await api().getAppState("app", notes, {})
    expect(sessionPinsMock).not.toHaveBeenCalled()
    expect(lastReadOptions()).toEqual({})
  })

  it("still reads the application when the pins cannot be read", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    sessionPinsMock.mockRejectedValue(new Error("db closed"))
    await api().getAppState("app", notes, {}, { sessionId: "chat-1" })
    expect(lastReadOptions()).toEqual({})
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})

describe("work in one window (ADR-0290 §7)", () => {
  const window = { processId: 10, windowId: 20, appName: "Notes", title: "Groceries" }
  const origin = { sessionId: "work-1" }
  const contextOf = (call: jest.Mock) => (call.mock.calls.at(-1) as unknown[])[0]
  const api = () => createAutomationAPI(PLUGIN)

  beforeEach(() => {
    jest.clearAllMocks()
    resetPermissionGuard()
    getPermissionGuard({ confirmDangerousByDefault: false }).registerPlugin(PLUGIN, [
      "automation:read",
      "automation:screenshot",
      "automation:click",
      "automation:type",
      "automation:pointer",
      "automation:window",
    ])
    sessionPinsMock.mockResolvedValue([])
  })
  afterEach(() => (conversation = {}))

  it("names the window in every call, also after it was changed", async () => {
    conversation = { desktopWindow: window }
    await api().listApps(origin)
    expect(contextOf(desktop.listApps)).toMatchObject({
      onlyWindow: { processId: 10, windowId: 20 },
    })
    conversation = { desktopWindow: { ...window, windowId: 21 } }
    await api().listApps(origin)
    expect(contextOf(desktop.listApps)).toMatchObject({
      onlyWindow: { processId: 10, windowId: 21 },
    })
  })

  it("reaches nothing without a window that was chosen", async () => {
    conversation = { desktopWindow: null }
    await expect(api().listApps(origin)).rejects.toThrow("No window was chosen")
    await expect(
      api().performAction({ kind: "click", turnToken: "x" } as never, origin)
    ).rejects.toThrow("No window was chosen")
    expect(desktop.listApps).not.toHaveBeenCalled()
    expect(desktop.performAction).not.toHaveBeenCalled()
  })

  it("sets no limit for other work", async () => {
    await api().listApps(origin)
    expect(contextOf(desktop.listApps)).not.toHaveProperty("onlyWindow")
  })

  it("has the desktop ask about every step there, and about none of other work", async () => {
    const step = async () => {
      // As the plugin sends it: the reading is inside the request.
      await api().performAction(
        { turnToken: "t", target: { kind: "none" }, action: { kind: "click" } } as never,
        origin
      )
      return (desktop.performAction.mock.calls.at(-1) as unknown[])[1]
    }
    expect(await step()).not.toHaveProperty("forceTier")
    conversation = { desktopWindow: window }
    expect(await step()).toMatchObject({ forceTier: "perCall" })

    const args = { text: "Next", state: { sessionId: "s", turnToken: "t" } }
    await api().clickText(args as never, origin)
    expect(jest.mocked(clickScreenText).mock.calls.at(-1)![0]).toMatchObject({
      ctx: { forceTier: "perCall" },
    })
  })
})
