/** @jest-environment jsdom */

jest.mock("@/lib/db/behavior-events", () => ({ appendBehaviorEvent: jest.fn() }))
jest.mock("@cognia/redact", () => ({ hasNoLeakingPii: jest.fn(() => true) }))

import { appendBehaviorEvent } from "@/lib/db/behavior-events"
import {
  DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
  saveBehaviorTelemetrySettings,
} from "@/lib/telemetry/events/settings"
import { configureBehaviorEventExporters } from "@/lib/telemetry/events/track-event"
import { buildPostHogEventProperties } from "@/lib/telemetry/posthog-product"
import {
  __resetRightPanelTelemetryForTests,
  beginRightPanelAttempt,
  beginRightPanelRecovery,
  classifyRightPanelCategory,
  classifyRightPanelSurface,
  completeRightPanelRecovery,
  recordRightPanelAction,
  recordRightPanelContinuity,
  recordRightPanelEntryExposure,
} from "./right-panel-telemetry"

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  jest.clearAllMocks()
  configureBehaviorEventExporters([])
  __resetRightPanelTelemetryForTests()
  saveBehaviorTelemetrySettings({
    ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
    enabled: true,
    destinations: { local: true, remote: false },
    sampleRate: 1,
  })
})

afterEach(() => {
  jest.useRealTimers()
})

describe("right-panel telemetry (#11-#14, #18, #20-#21, #24-#26)", () => {
  it("tracks entry exposure separately from explicit attempts and deduplicates re-renders (#12)", async () => {
    const first = await recordRightPanelEntryExposure({
      surface: "chat-dock",
      entry: "new-tab",
      panelCategory: "workspace",
      layout: "desktop-wide",
    })
    const duplicate = recordRightPanelEntryExposure({
      surface: "chat-dock",
      entry: "new-tab",
      panelCategory: "workspace",
      layout: "desktop-wide",
    })

    expect(first?.delivered).toEqual(["local"])
    expect(duplicate).toBeNull()
    expect(appendBehaviorEvent).toHaveBeenCalledTimes(1)
    expect(appendBehaviorEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventName: "right_panel.entry.exposed",
        attributes: expect.objectContaining({
          entry: "new-tab",
          panelCategory: "workspace",
        }),
      }),
      expect.any(Object)
    )
  })

  it("links attempt start and settled outcome by attemptId, isolates parallel panels, and settles timeouts (#14, #24, #25)", async () => {
    jest.useFakeTimers()
    const first = beginRightPanelAttempt({
      surface: "chat-dock",
      entry: "command-palette",
      panelCategory: "workspace",
      layout: "desktop-wide",
      warmth: "cold",
      timeoutMs: 5000,
    })
    const sibling = beginRightPanelAttempt({
      surface: "chat-dock",
      entry: "header",
      panelCategory: "workspace",
      layout: "desktop-wide",
      warmth: "warm",
    })

    // Parallel sibling must not cancel the first attempt.
    await sibling.settle("ready")
    expect(first.settled).toBe(false)

    // Unsettled attempt settles as timeout at deadline.
    jest.advanceTimersByTime(5000)
    await Promise.resolve()
    expect(first.settled).toBe(true)

    const events = jest.mocked(appendBehaviorEvent).mock.calls.map(([row]) => row)
    expect(events.map((e) => e.eventName)).toEqual([
      "right_panel.attempt.started",
      "right_panel.attempt.started",
      "right_panel.attempt.settled",
      "right_panel.attempt.settled",
    ])
    const settledSibling = events[2]!
    const settledFirst = events[3]!
    expect(settledSibling.attributes).toMatchObject({
      attemptId: sibling.attemptId,
      outcome: "ready",
    })
    expect(settledFirst.attributes).toMatchObject({
      attemptId: first.attemptId,
      outcome: "timeout",
    })
  })

  it("tracks recovery from unavailable panel through return to original target (#18)", async () => {
    const recoveryId = beginRightPanelRecovery({
      scopeKey: "chat::session:s1",
      surface: "chat-dock",
      panelCategory: "workspace",
      unavailableReason: "host-not-paired",
      recoveryKind: "pair",
    })
    const settled = await completeRightPanelRecovery("chat::session:s1", "workspace", "recovered")

    expect(settled?.delivered).toEqual(["local"])
    const events = jest.mocked(appendBehaviorEvent).mock.calls.map(([row]) => row)
    expect(events.map((e) => e.eventName)).toEqual([
      "right_panel.recovery.started",
      "right_panel.recovery.settled",
    ])
    expect(events[1]!.attributes).toMatchObject({
      recoveryId,
      outcome: "recovered",
      recoveryKind: "pair",
      unavailableReason: "host-not-paired",
    })
  })

  it("tracks same-visit repeats vs return-visit value actions and passes PostHog projection intact (#21, #29)", async () => {
    await recordRightPanelAction({
      surface: "chat-dock",
      panelCategory: "artifact",
      actionKind: "copy",
      outcome: "succeeded",
      confirmationKind: "clipboard",
    })
    await recordRightPanelAction({
      surface: "chat-dock",
      panelCategory: "artifact",
      actionKind: "copy",
      outcome: "succeeded",
      confirmationKind: "clipboard",
    })

    // Simulate a new visit on the same installation.
    sessionStorage.clear()
    __resetRightPanelTelemetryForTests()
    await recordRightPanelAction({
      surface: "chat-dock",
      panelCategory: "artifact",
      actionKind: "export",
      outcome: "handed-off",
      confirmationKind: "handed-off",
    })

    const calls = jest.mocked(appendBehaviorEvent).mock.calls.map(([row]) => row)
    expect(calls[0]!.attributes).toMatchObject({ repeatInVisit: false, returnVisit: false })
    expect(calls[1]!.attributes).toMatchObject({ repeatInVisit: true, returnVisit: false })
    expect(calls[2]!.attributes).toMatchObject({
      actionKind: "export",
      outcome: "handed-off",
      confirmationKind: "handed-off",
      repeatInVisit: false,
      returnVisit: true,
    })

    // Verify PostHog keeps every single attribute from the action event.
    const projected = buildPostHogEventProperties(
      {
        name: "right_panel.action.completed",
        category: "app",
        at: Date.now(),
        attributes: calls[2]!.attributes,
        sampleRate: 1,
      },
      { appVersion: "1.0.0", runtime: "browser" }
    )
    for (const [key, value] of Object.entries(calls[2]!.attributes)) {
      expect(projected[`cognia.${key}`]).toBe(value)
    }
  })

  it("separates layout restore, content continuation, and explicit reopen (#20)", async () => {
    await recordRightPanelContinuity({
      continuityKind: "layout-restore",
      surface: "chat-dock",
      panelCategory: "overview",
      drawerVisible: false,
      warmth: "cold",
      layout: "mobile-sheet",
    })
    await recordRightPanelContinuity({
      continuityKind: "explicit-reopen",
      surface: "chat-dock",
      panelCategory: "document",
      drawerVisible: true,
      warmth: "cold",
      layout: "desktop-wide",
    })

    const calls = jest.mocked(appendBehaviorEvent).mock.calls.map(([row]) => row)
    expect(calls[0]!.attributes).toMatchObject({
      continuityKind: "layout-restore",
      drawerVisible: false,
      layout: "mobile-sheet",
    })
    expect(calls[1]!.attributes).toMatchObject({
      continuityKind: "explicit-reopen",
      panelCategory: "document",
    })
  })

  it("collapses plugin panel ids and maps real production panel ids and surfaces accurately", () => {
    expect(classifyRightPanelCategory("plugin.acme.secret-tool")).toBe("plugin")
    expect(classifyRightPanelCategory("acme:custom-panel")).toBe("plugin")
    expect(classifyRightPanelCategory("workspace")).toBe("workspace")
    expect(classifyRightPanelCategory("cloud-document")).toBe("document")
    expect(classifyRightPanelCategory("session-sidechat")).toBe("sidechat")
    expect(classifyRightPanelCategory("conversation-changes")).toBe("review")
    expect(classifyRightPanelCategory("project-overview")).toBe("overview")
    expect(classifyRightPanelCategory("inspector")).toBe("overview")
    expect(classifyRightPanelCategory("execution")).toBe("runs")
    expect(classifyRightPanelCategory("unknown-custom")).toBe("other")
    expect(classifyRightPanelSurface("project-file")).toBe("project-workbench")
    expect(classifyRightPanelSurface("canvas-document")).toBe("canvas-workbench")
  })

  it("writes zero localStorage/sessionStorage state while telemetry consent is OFF and latches returnVisit across a whole returning visit", async () => {
    saveBehaviorTelemetrySettings({
      ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
      enabled: false,
      destinations: { local: true, remote: false },
    })
    localStorage.removeItem("cognia-right-panel-last-action-visit")
    sessionStorage.clear()
    __resetRightPanelTelemetryForTests()

    expect(
      recordRightPanelEntryExposure({
        surface: "chat-dock",
        entry: "tab-strip",
        panelCategory: "workspace",
      })
    ).toBeNull()
    await recordRightPanelAction({
      surface: "chat-dock",
      panelCategory: "artifact",
      actionKind: "copy",
      outcome: "succeeded",
      confirmationKind: "clipboard",
    })
    expect(
      beginRightPanelRecovery({
        scopeKey: "chat::session:s1",
        surface: "chat-dock",
        panelCategory: "workspace",
        unavailableReason: "host-not-paired",
        recoveryKind: "pair",
      })
    ).toBe("")
    expect(localStorage.getItem("cognia-right-panel-last-action-visit")).toBeNull()
    expect(sessionStorage.length).toBe(0)

    // Enable consent mid-visit: exposure must NOT have been suppressed by the pre-consent render.
    saveBehaviorTelemetrySettings({
      ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
      enabled: true,
      destinations: { local: true, remote: false },
      sampleRate: 1,
    })
    const exposed = await recordRightPanelEntryExposure({
      surface: "chat-dock",
      entry: "tab-strip",
      panelCategory: "workspace",
    })
    expect(exposed?.delivered).toEqual(["local"])

    // Simulate returning visit with two distinct actions: BOTH must report returnVisit === true.
    localStorage.setItem("cognia-right-panel-last-action-visit", "rpv-earlier-visit")
    sessionStorage.clear()
    __resetRightPanelTelemetryForTests()
    jest.mocked(appendBehaviorEvent).mockClear()

    await recordRightPanelAction({
      surface: "chat-dock",
      panelCategory: "artifact",
      actionKind: "copy",
      outcome: "succeeded",
      confirmationKind: "clipboard",
    })
    await recordRightPanelAction({
      surface: "chat-dock",
      panelCategory: "artifact",
      actionKind: "download",
      outcome: "succeeded",
      confirmationKind: "written",
    })
    const calls = jest.mocked(appendBehaviorEvent).mock.calls.map(([row]) => row)
    expect(calls[0]!.attributes).toMatchObject({ returnVisit: true, repeatInVisit: false })
    expect(calls[1]!.attributes).toMatchObject({ returnVisit: true, repeatInVisit: false })
  })

  it("abandons a prior pending recovery when overwritten for the same target", async () => {
    const firstId = beginRightPanelRecovery({
      scopeKey: "chat::session:s1",
      surface: "chat-dock",
      panelCategory: "workspace",
      unavailableReason: "host-offline",
      recoveryKind: "reconnect",
    })
    const secondId = beginRightPanelRecovery({
      scopeKey: "chat::session:s1",
      surface: "chat-dock",
      panelCategory: "workspace",
      unavailableReason: "host-offline",
      recoveryKind: "reconnect",
    })
    await completeRightPanelRecovery("chat::session:s1", "workspace", "recovered")

    const events = jest.mocked(appendBehaviorEvent).mock.calls.map(([row]) => row)
    expect(events).toContainEqual(
      expect.objectContaining({
        eventName: "right_panel.recovery.settled",
        attributes: expect.objectContaining({ recoveryId: firstId, outcome: "abandoned" }),
      })
    )
    expect(events).toContainEqual(
      expect.objectContaining({
        eventName: "right_panel.recovery.settled",
        attributes: expect.objectContaining({ recoveryId: secondId, outcome: "recovered" }),
      })
    )
  })
})
