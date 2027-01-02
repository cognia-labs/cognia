/**
 * Unit tests for `lib/automation/client.ts`.
 *
 * The transport layer is mocked so we can assert each automation client
 * method marshals the Tauri command name and payload correctly. The actual
 * Tauri IPC is not exercised here — that's covered by Rust-side integration
 * tests on a Windows runner.
 */

// Mock the transport *before* importing the client so the client picks up
// the mock at module-load time.
jest.mock("@/lib/tauri", () => ({
  transport: {
    call: jest.fn(),
  },
}))

const mockUiaListen = jest.fn()
jest.mock("@tauri-apps/api/event", () => ({
  listen: (event: string, handler: (event: { payload: unknown }) => void) =>
    mockUiaListen(event, handler),
}))

import { transport } from "@/lib/tauri"

import {
  desktop,
  defaultAutomationSettings,
  listenUiaEvents,
  localComputerUseToolSupport,
  UIA_EVENT_NAME,
  type UiaEventPayload,
} from "./client"
import { elementRef } from "./types"

const mockCall = transport.call as unknown as jest.Mock

describe("session engine local commands", () => {
  it("binds a damaged-config recovery to its snapshot token", async () => {
    mockCall.mockResolvedValue({ revision: 1, needsRestart: true })
    await desktop.sessionEngineSet(0, "native", "", "bad-file-digest")
    expect(mockCall).toHaveBeenCalledWith("automation_session_engine_set", {
      expectedRevision: 0,
      expectedGeneration: "",
      desiredEngine: "native",
      recoveryToken: "bad-file-digest",
    })
  })
  it("sends the revision and desired engine as a separate CAS update", async () => {
    mockCall.mockResolvedValue({ revision: 8, needsRestart: true })
    await desktop.sessionEngineSet(7, "agentDesktop", "generation")
    expect(mockCall).toHaveBeenCalledWith("automation_session_engine_set", {
      expectedRevision: 7,
      expectedGeneration: "generation",
      desiredEngine: "agentDesktop",
    })
  })
})

afterEach(() => {
  mockCall.mockReset()
  mockUiaListen.mockReset()
})

describe("UIA event client", () => {
  it("forwards native property and structure metadata without dropping fields", async () => {
    const unlisten = jest.fn()
    const payload: UiaEventPayload = {
      subscriptionId: 7,
      kind: "structure-changed",
      controlType: "Window",
      processId: 42,
      property: "Name",
      structureChangeType: "ChildAdded",
      runtimeId: [1, 2, 3],
      at: 100,
    }
    mockUiaListen.mockImplementationOnce(
      async (_event: string, handler: (event: { payload: UiaEventPayload }) => void) => {
        handler({ payload })
        return unlisten
      }
    )
    const handler = jest.fn()

    const stop = await listenUiaEvents(handler)
    stop()
    expect(unlisten).toHaveBeenCalledTimes(1)
    expect(mockUiaListen).toHaveBeenCalledWith(UIA_EVENT_NAME, expect.any(Function))
    expect(handler).toHaveBeenCalledWith(payload)
  })
})

describe("desktop client", () => {
  const seen = { sessionId: "s", lineageId: "l", revision: 1 }
  const area = { x: 0, y: 0, width: 1, height: 1 }

  it("retries failed probes, then shares local operation support between turns", async () => {
    mockCall.mockRejectedValueOnce(new Error("backend starting")).mockResolvedValueOnce({
      hasA11yTree: false,
      hasUia: false,
      hasScreenshot: true,
      hasInputSim: false,
      operations: { appSessions: false },
    })
    await expect(localComputerUseToolSupport()).rejects.toThrow("backend starting")
    const supports = await localComputerUseToolSupport()
    expect(supports("list_apps")).toBe(false)
    expect(supports("click_text")).toBe(false)
    expect(supports("desktop_window_act")).toBe(false)
    expect(supports("wait")).toBe(true)
    expect(await localComputerUseToolSupport()).toBe(supports)
    expect(mockCall).toHaveBeenCalledTimes(2)
  })

  it.each([
    // A screenshot alone gives no revision to read: both tools ask for one.
    { sessions: false, hasScreenshot: true, hasInputSim: true, find: false, click: false },
    { sessions: true, hasScreenshot: false, hasInputSim: true, find: false, click: false },
    { sessions: true, hasScreenshot: true, hasInputSim: false, find: true, click: false },
    { sessions: true, hasScreenshot: true, hasInputSim: true, find: true, click: true },
  ])("offers a text tool only with all it needs: %o", async ({ sessions, find, click, ...has }) => {
    await jest.isolateModulesAsync(async () => {
      const tauri = await import("@/lib/tauri")
      jest.mocked(tauri.transport.call).mockResolvedValue({
        ...has,
        hasUia: true,
        hasA11yTree: true,
        operations: { appSessions: sessions },
      })
      const client = await import("./client")
      const supports = await client.localComputerUseToolSupport()
      expect(supports("get_app_state")).toBe(sessions)
      expect(supports("find_text")).toBe(find)
      expect(supports("click_text")).toBe(click)
    })
  })

  it("desktop.capabilities invokes desktop_capabilities with empty args", async () => {
    mockCall.mockResolvedValueOnce({
      platform: "windows",
      hasUia: true,
      hasInputSim: true,
      hasScreenshot: true,
      hasEvents: true,
      hasA11yTree: false,
    })
    const caps = await desktop.capabilities()
    expect(mockCall).toHaveBeenCalledWith("desktop_capabilities", {})
    expect(caps.platform).toBe("windows")
  })

  it("desktop.getFocus forwards ctx", async () => {
    mockCall.mockResolvedValueOnce({})
    await desktop.getFocus({ surface: "mcp", pluginId: "demo" })
    expect(mockCall).toHaveBeenCalledWith("desktop_get_focus", {
      ctx: { surface: "mcp", pluginId: "demo" },
    })
  })

  it("desktop app-session methods preserve revision and opaque continuation tokens", async () => {
    mockCall.mockResolvedValueOnce([])
    await desktop.listApps({ surface: "computerUse" })
    expect(mockCall).toHaveBeenLastCalledWith("desktop_list_apps", {
      ctx: { surface: "computerUse" },
    })

    mockCall.mockResolvedValueOnce({})
    await desktop.getAppState(
      "session-1",
      { kind: "bundleId", bundleId: "com.apple.Notes" },
      { projection: "inspector", maxNodes: 25_000 },
      { surface: "computerUse" }
    )
    expect(mockCall).toHaveBeenLastCalledWith("desktop_get_app_state", {
      args: {
        sessionId: "session-1",
        locator: { kind: "bundleId", bundleId: "com.apple.Notes" },
        options: { projection: "inspector", maxNodes: 25_000 },
        ctx: { surface: "computerUse" },
      },
    })

    mockCall.mockResolvedValueOnce([])
    await desktop.queryElements(
      { sessionId: "session-1", lineageId: "lineage-1", revision: 3 },
      { controlType: "button" },
      20
    )
    expect(mockCall).toHaveBeenLastCalledWith("desktop_query_elements", {
      args: {
        sessionId: "session-1",
        lineageId: "lineage-1",
        revision: 3,
        locator: { controlType: "button" },
        limit: 20,
        ctx: {},
      },
    })

    const handle = {
      sessionId: "session-1",
      lineageId: "lineage-1",
      revision: 3,
      index: 4,
      fingerprint: "fingerprint",
    }
    mockCall.mockResolvedValueOnce({ nodes: [], continuationToken: null })
    await desktop.expandElement(handle, "opaque-token", 50)
    expect(mockCall).toHaveBeenLastCalledWith("desktop_expand_element", {
      args: {
        handle,
        continuationToken: "opaque-token",
        limit: 50,
        ctx: {},
      },
    })

    const request = {
      turnToken: "turn-token",
      target: { kind: "element" as const, handle },
      action: { kind: "click" as const },
      strategy: "auto" as const,
    }
    mockCall.mockResolvedValueOnce({ status: "delivered" })
    await desktop.performAction(request, { surface: "computerUse" })
    expect(mockCall).toHaveBeenLastCalledWith("desktop_perform_action", {
      args: {
        request,
        ctx: { surface: "computerUse" },
      },
    })
  })

  it.each([
    ["desktop_list_apps", (signal) => desktop.listApps({}, signal)],
    ["desktop_screenshot", (signal) => desktop.screenshot({}, {}, signal)],
    [
      "desktop_get_app_state",
      (signal) =>
        desktop.getAppState(
          "s",
          { kind: "path", path: "/a" },
          { allowLaunch: true, processId: 7, windowId: 3 },
          {},
          signal
        ),
    ],
    ["desktop_zoom", (signal) => desktop.zoom(seen, area, {}, signal)],
    ["desktop_query_elements", (signal) => desktop.queryElements(seen, {}, 5, {}, signal)],
    ["desktop_expand_element", (signal) => desktop.expandElement({} as never, null, 5, {}, signal)],
  ] as Array<[string, (signal: AbortSignal) => Promise<unknown>]>)(
    "takes back a %s that waits for an answer, and nothing else",
    async (command, call) => {
      let decline!: (error: unknown) => void
      mockCall.mockImplementation((name: string) =>
        name === command
          ? new Promise((_resolve, reject) => (decline = reject))
          : Promise.resolve(undefined)
      )
      const stop = new AbortController()
      const pending = call(stop.signal)
      const sent = mockCall.mock.calls[0][1]
      const { operationId } = (sent.ctx ?? sent.args.ctx) as { operationId: string }
      expect(operationId).toEqual(expect.any(String))
      stop.abort()
      expect(mockCall.mock.calls.slice(1)).toEqual([["desktop_cancel_operation", { operationId }]])
      decline("stopped")
      await expect(pending).rejects.toBe("stopped")

      mockCall.mockClear()
      await expect(call(stop.signal)).rejects.toMatchObject({ name: "AbortError" })
      expect(mockCall).not.toHaveBeenCalled()
    }
  )

  it("stops the very action whose signal aborts, and still reports how it ended", async () => {
    const stop = new AbortController()
    let finish!: (value: unknown) => void
    mockCall.mockImplementation((command: string) =>
      command === "desktop_perform_action"
        ? new Promise((resolve) => (finish = resolve))
        : Promise.resolve(undefined)
    )
    const pending = desktop.performAction({} as never, { surface: "workflow" }, stop.signal)
    const { operationId } = mockCall.mock.calls.at(-1)![1].args.ctx
    expect(operationId).toEqual(expect.any(String))
    expect(mockCall).toHaveBeenCalledTimes(1)
    stop.abort()
    expect(mockCall).toHaveBeenLastCalledWith("desktop_cancel_operation", { operationId })
    finish({ status: "unknown" })
    await expect(pending).resolves.toEqual({ status: "unknown" })
  })

  it("does not send an action whose signal is already aborted, nor cancel a finished one", async () => {
    await expect(desktop.performAction({} as never, {}, AbortSignal.abort())).rejects.toMatchObject(
      { name: "AbortError" }
    )
    expect(mockCall).not.toHaveBeenCalled()
    const stop = new AbortController()
    mockCall.mockResolvedValueOnce({ status: "unknown" })
    await desktop.performAction({} as never, {}, stop.signal)
    stop.abort()
    expect(mockCall).toHaveBeenCalledTimes(1)
  })

  it("desktop.readTree marshals root + opts + ctx", async () => {
    mockCall.mockResolvedValueOnce([])
    const r = elementRef("abc")
    await desktop.readTree(r, { maxDepth: 3 }, { surface: "workflow" })
    expect(mockCall).toHaveBeenCalledWith("desktop_read_tree", {
      args: {
        root: r,
        opts: { maxDepth: 3 },
        ctx: { surface: "workflow" },
      },
    })
  })

  it("desktop.screenshot marshals opts + ctx", async () => {
    mockCall.mockResolvedValueOnce({
      bytes: "AA==",
      width: 0,
      height: 0,
      capturedAt: 0,
      format: "png",
    })
    await desktop.screenshot({ format: "png" }, { surface: "mcp" })
    expect(mockCall).toHaveBeenCalledWith("desktop_screenshot", {
      args: { opts: { format: "png" }, ctx: { surface: "mcp" } },
    })
  })

  it("desktop.captureFrontmostWindow sends no caller context", async () => {
    mockCall.mockResolvedValueOnce({ appName: "WeChat" })
    await expect(desktop.captureFrontmostWindow()).resolves.toEqual({ appName: "WeChat" })
    expect(mockCall).toHaveBeenCalledWith("desktop_capture_frontmost_window", {})
  })

  it("desktop.auditSnapshot returns the array", async () => {
    mockCall.mockResolvedValueOnce([])
    const snap = await desktop.auditSnapshot()
    expect(snap).toEqual([])
    expect(mockCall).toHaveBeenCalledWith("automation_audit_snapshot", {})
    await desktop.auditSnapshot(50)
    expect(mockCall).toHaveBeenLastCalledWith("automation_audit_snapshot", { limit: 50 })
  })

  it("desktop.settingsSet sends the changed fields and returns what the host holds", async () => {
    const s = defaultAutomationSettings()
    mockCall.mockResolvedValueOnce(s).mockResolvedValueOnce({ settings: s, saveError: "disk full" })
    expect(await desktop.settingsGet()).toEqual(s)
    await expect(desktop.settingsSet({ defaultTier: "perCall" })).resolves.toEqual({
      settings: s,
      saveError: "disk full",
    })
    expect(mockCall).toHaveBeenLastCalledWith("automation_settings_set", {
      patch: { defaultTier: "perCall" },
    })
  })

  it("desktop.setEnabled names the stops the operator has seen", async () => {
    mockCall.mockResolvedValue({ settings: defaultAutomationSettings() })
    await desktop.setEnabled(false)
    expect(mockCall).toHaveBeenLastCalledWith("automation_set_enabled", { enabled: false })
    await desktop.setEnabled(true, 3)
    expect(mockCall).toHaveBeenLastCalledWith("automation_set_enabled", {
      enabled: true,
      haltsSeen: 3,
    })
  })

  it("desktop.haltStatus reads what a stop still holds", async () => {
    const status = { halts: 1, inputSettled: true, displayActive: false, recording: false }
    mockCall.mockResolvedValueOnce(status)
    await expect(desktop.haltStatus()).resolves.toEqual(status)
    expect(mockCall).toHaveBeenCalledWith("automation_halt_status", {})
  })

  it("desktop.killSwitchEngaged reads the engaged flag", async () => {
    mockCall.mockResolvedValueOnce(true)
    await expect(desktop.killSwitchEngaged()).resolves.toBe(true)
    expect(mockCall).toHaveBeenCalledWith("automation_kill_switch_engaged", {})
  })

  it("desktop.killSwitch invokes the kill switch command", async () => {
    mockCall.mockResolvedValueOnce({ epoch: 1, saveError: "disk full" })
    await expect(desktop.killSwitch()).resolves.toMatchObject({ saveError: "disk full" })
    expect(mockCall).toHaveBeenCalledWith("automation_kill_switch", {})
  })

  it("desktop.cursorPosition returns Point and forwards ctx", async () => {
    mockCall.mockResolvedValueOnce({ x: 12, y: 34 })
    const point = await desktop.cursorPosition({ surface: "computerUse" })
    expect(point).toEqual({ x: 12, y: 34 })
    expect(mockCall).toHaveBeenCalledWith("desktop_cursor_position", {
      ctx: { surface: "computerUse" },
    })
  })

  it("desktop.cursorPosition accepts no ctx", async () => {
    mockCall.mockResolvedValueOnce({ x: 0, y: 0 })
    await desktop.cursorPosition()
    expect(mockCall).toHaveBeenCalledWith("desktop_cursor_position", { ctx: undefined })
  })

  it("reads the control at a point with the caller's context", async () => {
    mockCall.mockResolvedValue(undefined)
    await desktop.pickAtPoint({ x: 9, y: 9 }, { surface: "computerUse" })
    expect(mockCall).toHaveBeenCalledWith("desktop_pick_at_point", {
      args: { point: { x: 9, y: 9 }, ctx: { surface: "computerUse" } },
    })
  })

  it("consentPending reads the broker snapshot without sending a response", async () => {
    const events = [{ id: "pending-1", timeoutMs: 500 }]
    mockCall.mockResolvedValue(events)
    await expect(desktop.consentPending()).resolves.toBe(events)
    expect(mockCall).toHaveBeenCalledTimes(1)
    expect(mockCall).toHaveBeenCalledWith("automation_consent_pending", {})
  })

  it("consentRespond forwards the broker reply", async () => {
    mockCall.mockResolvedValueOnce(undefined)
    await desktop.consentRespond({
      id: "c1",
      allow: true,
      persist: true,
      grantDurationMs: 15 * 60 * 1000,
    })
    expect(mockCall).toHaveBeenCalledWith("automation_consent_respond", {
      args: {
        id: "c1",
        allow: true,
        persist: true,
        grantDurationMs: 15 * 60 * 1000,
      },
    })
  })

  it("virtual display commands marshal correctly", async () => {
    mockCall.mockResolvedValue(undefined)
    await desktop.virtualDisplayHealthProbe()
    expect(mockCall).toHaveBeenCalledWith("virtual_display_health_probe", {})
    await desktop.virtualDisplaySetup()
    expect(mockCall).toHaveBeenCalledWith("virtual_display_setup", {})
    await desktop.virtualDisplayProbe()
    expect(mockCall).toHaveBeenCalledWith("virtual_display_probe", {})
    await desktop.virtualDisplayRelease("sess-9")
    expect(mockCall).toHaveBeenCalledWith("virtual_display_release", {
      args: { sessionId: "sess-9" },
    })
  })
})

describe("defaultAutomationSettings", () => {
  it("is fully disabled by default", () => {
    const s = defaultAutomationSettings()
    expect(s.enabled).toBe(false)
    expect(s.defaultTier).toBe("off")
    expect(s.perSurface.workflow.tier).toBe("off")
    expect(s.perSurface.plugin.perPluginOverrides).toEqual({})
  })

  it("ships the chat-copilot surface at off, which the host reads as ask-every-time", () => {
    // `permission.rs::evaluate_chat_copilot` — off never means silent allow
    // and never inherits `defaultTier`.
    expect(defaultAutomationSettings().perSurface.chatCopilot).toEqual({ tier: "off" })
  })

  it("includes behavior defaults (scaling on, dedup on)", () => {
    const s = defaultAutomationSettings()
    // Mirrors `ScreenshotScalingSettings::default()` in cognia-automation —
    // the two defaults must not disagree.
    expect(s.screenshotScaling).toEqual({ enabled: true, maxWidth: 1280, maxHeight: 800 })
    expect(s.screenshotDedup).toBe(true)
    expect(s.alwaysHidePictureInPicture).toBe(false)
    expect(s.consentTimeoutMs).toBe(90_000)
  })
})

it("contains native unregister rejections", async () => {
  const failures: Promise<void>[] = []
  const spies: jest.SpyInstance[] = []
  const off = jest.fn(() => {
    const failure = Promise.reject<void>(new TypeError("listeners[eventId].handlerId"))
    failures.push(failure)
    spies.push(jest.spyOn(failure, "catch"))
    return failure
  })
  mockUiaListen.mockResolvedValue(off)
  const stop = await listenUiaEvents(() => {})
  stop()
  const attached = spies.map((spy) => spy.mock.calls.length)
  await Promise.all(failures.map((failure) => failure.catch(() => {})))
  expect(attached).toEqual([1])
})
