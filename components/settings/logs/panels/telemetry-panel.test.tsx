/**
 * Consent coverage. The merge of behaviour telemetry and PostHog into one
 * panel exists to make the dependency visible — product analytics only emits
 * while behaviour telemetry is on — so the interlock is the main thing pinned
 * here, alongside the destination validity gate.
 */

const saveAppSettings = jest.fn(async () => undefined)
jest.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (state: { save: typeof saveAppSettings }) => unknown) =>
    selector({ save: saveAppSettings }),
}))

const listBehaviorEventsMock = jest.fn(async () => [] as unknown[])
jest.mock("@/lib/db/behavior-events", () => ({
  exportBehaviorEvents: jest.fn(async () => "[]"),
  clearBehaviorEvents: jest.fn(async () => undefined),
  listBehaviorEvents: (...args: unknown[]) => listBehaviorEventsMock(...(args as [])),
  pruneBehaviorEvents: jest.fn(async () => 0),
}))

const trackEvent = jest.fn(async () => true)
const trackEventDelivery = jest.fn(async () => ({
  delivered: ["posthog-byo"],
  failed: [] as string[],
}))
jest.mock("@/lib/telemetry/events/track-event", () => ({
  ...jest.requireActual("@/lib/telemetry/events/track-event"),
  trackEvent: (...args: unknown[]) => trackEvent(...(args as [])),
  trackEventDelivery: (...args: unknown[]) => trackEventDelivery(...(args as [])),
}))

import { useEffect } from "react"
import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { clearBehaviorEvents, exportBehaviorEvents } from "@/lib/db/behavior-events"
import { bootstrapLogger } from "@/lib/logging"
import { BEHAVIOR_TELEMETRY_CATEGORIES } from "@/lib/telemetry/events/settings"
import { isValidPostHogProject } from "@/lib/telemetry/posthog-product"
import { useLogSettingsDraft } from "@/hooks/logging/use-log-settings-draft"

import { LogsTelemetryPanel } from "./telemetry-panel"

let draft: ReturnType<typeof useLogSettingsDraft>

function Harness() {
  const value = useLogSettingsDraft()
  useEffect(() => {
    draft = value
  })
  return <LogsTelemetryPanel draft={value} />
}

beforeEach(() => {
  window.localStorage.clear()
  bootstrapLogger()
  // jsdom ships no Blob URL plumbing; the export path is a real browser API.
  URL.createObjectURL = jest.fn(() => "blob:mock")
  URL.revokeObjectURL = jest.fn()
  trackEvent.mockClear()
  trackEventDelivery.mockClear()
  trackEventDelivery.mockResolvedValue({ delivered: ["posthog-byo"], failed: [] })
  listBehaviorEventsMock.mockClear()
  listBehaviorEventsMock.mockResolvedValue([])
  ;(exportBehaviorEvents as jest.Mock).mockClear()
  ;(clearBehaviorEvents as jest.Mock).mockClear()
})

describe("isValidPostHogProject", () => {
  it("accepts a public ingestion token on a parseable host", () => {
    expect(isValidPostHogProject("https://us.i.posthog.com", "phc_abc")).toBe(true)
    expect(isValidPostHogProject("http://localhost:8000", "phc_abc")).toBe(true)
  })

  it("rejects anything that is not a phc_ token", () => {
    // A Personal API Key here would be a credential leak, not a misconfig.
    expect(isValidPostHogProject("https://us.i.posthog.com", "phx_abc")).toBe(false)
    expect(isValidPostHogProject("https://us.i.posthog.com", "")).toBe(false)
  })

  it("rejects an unparseable or non-HTTP host", () => {
    expect(isValidPostHogProject("not a url", "phc_abc")).toBe(false)
    expect(isValidPostHogProject("ftp://example.com", "phc_abc")).toBe(false)
    expect(isValidPostHogProject("", "phc_abc")).toBe(false)
  })
})

describe("behaviour telemetry", () => {
  it("ships off, and says so on the block", () => {
    render(<Harness />)
    expect(screen.getByRole("switch", { name: /Share behavior events/i })).not.toBeChecked()
    expect(screen.getByTestId("logs-telemetry-behavior")).toHaveTextContent("Off")
  })

  it("keeps every dependent control inert until the master switch is on", async () => {
    const user = userEvent.setup()
    render(<Harness />)

    expect(screen.getByTestId("behavior-telemetry-local-switch")).toBeDisabled()
    expect(screen.getByTestId("behavior-telemetry-category-chat")).toBeDisabled()

    await user.click(screen.getByTestId("behavior-telemetry-switch"))

    expect(draft.behaviorTelemetry.enabled).toBe(true)
    expect(screen.getByTestId("behavior-telemetry-local-switch")).toBeEnabled()
    expect(screen.getByTestId("behavior-telemetry-category-chat")).toBeEnabled()
  })

  it("keeps the two destinations independent", async () => {
    const user = userEvent.setup()
    render(<Harness />)

    await user.click(screen.getByTestId("behavior-telemetry-switch"))
    await user.click(screen.getByTestId("behavior-telemetry-remote-switch"))

    expect(draft.behaviorTelemetry.destinations.remote).toBe(true)
    expect(draft.behaviorTelemetry.destinations.local).toBe(true)
  })

  it("offers every registered category", () => {
    render(<Harness />)
    for (const category of BEHAVIOR_TELEMETRY_CATEGORIES) {
      expect(screen.getByTestId(`behavior-telemetry-category-${category}`)).toBeInTheDocument()
    }
  })

  it("withdraws consent for one category without touching the others", async () => {
    const user = userEvent.setup()
    render(<Harness />)

    await user.click(screen.getByTestId("behavior-telemetry-switch"))
    await user.click(screen.getByTestId("behavior-telemetry-category-connector"))

    expect(draft.behaviorTelemetry.categories.connector).toBe(false)
    expect(draft.behaviorTelemetry.categories.chat).toBe(true)
  })

  it("ties the local-storage limits to the local destination", async () => {
    const user = userEvent.setup()
    render(<Harness />)

    await user.click(screen.getByTestId("behavior-telemetry-switch"))
    expect(screen.getByLabelText("Maximum local events")).toBeEnabled()

    await user.click(screen.getByTestId("behavior-telemetry-local-switch"))
    // Nothing is stored locally, so a retention bound would be meaningless.
    expect(screen.getByLabelText("Maximum local events")).toBeDisabled()
  })

  it("lets a multi-digit limit be typed, then clamps it on commit", async () => {
    // Clamping per keystroke made this unusable: the floor is three digits, so
    // "5" snapped to 100 and the rest of the number appended to that.
    const user = userEvent.setup()
    render(<Harness />)

    await user.click(screen.getByTestId("behavior-telemetry-switch"))
    const input = screen.getByLabelText("Maximum local events")

    await user.clear(input)
    await user.type(input, "5000")
    expect(input).toHaveValue(5000)
    await user.tab()
    expect(draft.behaviorTelemetry.maxStoredEvents).toBe(5000)
  })

  it("clamps an out-of-range limit at both ends on commit", async () => {
    const user = userEvent.setup()
    render(<Harness />)

    await user.click(screen.getByTestId("behavior-telemetry-switch"))
    const input = screen.getByLabelText("Maximum local events")

    await user.clear(input)
    await user.type(input, "5")
    await user.tab()
    expect(draft.behaviorTelemetry.maxStoredEvents).toBe(100)

    await user.clear(input)
    await user.type(input, "999999")
    await user.tab()
    expect(draft.behaviorTelemetry.maxStoredEvents).toBe(100000)
  })

  it("keeps the committed limit when the field is blanked", async () => {
    const user = userEvent.setup()
    render(<Harness />)

    await user.click(screen.getByTestId("behavior-telemetry-switch"))
    const input = screen.getByLabelText("Maximum local events")
    const before = draft.behaviorTelemetry.maxStoredEvents

    await user.clear(input)
    await user.tab()

    // Blanking a field is not a request to jump to the minimum.
    expect(draft.behaviorTelemetry.maxStoredEvents).toBe(before)
  })

  it("exports and clears the local event store", async () => {
    const user = userEvent.setup()
    render(<Harness />)

    await user.click(screen.getByRole("button", { name: /Export JSON/i }))
    expect(exportBehaviorEvents).toHaveBeenCalledWith("json")

    await user.click(screen.getByRole("button", { name: /Export CSV/i }))
    expect(exportBehaviorEvents).toHaveBeenCalledWith("csv")

    await user.click(screen.getByRole("button", { name: /Clear local events/i }))
    expect(clearBehaviorEvents).toHaveBeenCalled()
  })
})

describe("PostHog", () => {
  it("refuses consent for a destination this build cannot reach", () => {
    render(<Harness />)
    // No managed host/token is compiled in for tests, so accepting consent
    // here would record a promise the app cannot keep.
    expect(screen.getByTestId("posthog-managed-product-switch")).toBeDisabled()
    expect(screen.getByTestId("logs-telemetry-posthog")).toHaveTextContent("Not in this build")
  })

  it("unlocks BYO consent once the host and token are valid", async () => {
    const user = userEvent.setup()
    render(<Harness />)

    expect(screen.getByTestId("posthog-byo-product-switch")).toBeDisabled()

    await user.type(screen.getByLabelText("BYO PostHog host"), "https://us.i.posthog.com")
    await user.type(screen.getByLabelText("BYO project token"), "phc_abc")

    expect(screen.getByTestId("posthog-byo-product-switch")).toBeEnabled()
  })

  it("keeps product analytics and AI observability separately revocable", async () => {
    const user = userEvent.setup()
    render(<Harness />)

    await user.type(screen.getByLabelText("BYO PostHog host"), "https://us.i.posthog.com")
    await user.type(screen.getByLabelText("BYO project token"), "phc_abc")
    await user.click(screen.getByTestId("posthog-byo-ai-switch"))

    expect(draft.transports.posthogConfig.byo.aiObservability).toBe(true)
    expect(draft.transports.posthogConfig.byo.productAnalytics).toBe(false)
  })

  it("refuses a test event while the panel has unsaved edits", async () => {
    const user = userEvent.setup()
    render(<Harness />)

    await user.type(screen.getByLabelText("BYO PostHog host"), "https://us.i.posthog.com")
    await user.click(screen.getByRole("button", { name: /Send test event/i }))

    // A "success" against unsaved edits proves nothing: the runtime
    // destinations are whatever was last saved.
    expect(trackEvent).not.toHaveBeenCalled()
    expect(screen.getByRole("status")).toHaveTextContent("Not sent.")
  })

  it("refuses a test event when no product destination is configured", async () => {
    const user = userEvent.setup()
    render(<Harness />)

    await user.click(screen.getByRole("button", { name: /Send test event/i }))

    expect(trackEvent).not.toHaveBeenCalled()
    expect(screen.getByRole("status")).toHaveTextContent("Not sent.")
  })

  it("reports failure when PostHog rejects the test even if another sink succeeds", async () => {
    const user = userEvent.setup()
    render(<Harness />)

    await user.type(screen.getByLabelText("BYO PostHog host"), "https://us.i.posthog.com")
    await user.type(screen.getByLabelText("BYO project token"), "phc_abc")
    await user.click(screen.getByTestId("posthog-byo-product-switch"))
    await user.click(screen.getByTestId("behavior-telemetry-switch"))
    await act(async () => {
      await draft.save()
    })
    await waitFor(() => expect(draft.status).not.toBe("dirty"))
    trackEventDelivery.mockResolvedValueOnce({
      delivered: ["local"],
      failed: ["posthog-byo"],
    })

    await user.click(screen.getByRole("button", { name: /Send test event/i }))

    expect(trackEventDelivery).toHaveBeenCalledWith(
      "telemetry.posthog.test",
      { source: "settings" },
      { flushImmediately: true }
    )
    expect(screen.getByRole("status")).toHaveTextContent("Not sent")
    expect(screen.getByTestId("posthog-test-result-local")).toHaveTextContent("Accepted")
    expect(screen.getByTestId("posthog-test-result-posthog-byo")).toHaveTextContent("Rejected")
  })

  it("reports success when Managed and BYO resolve to the same physical PostHog project (audit A05a)", async () => {
    const prevHost = process.env.NEXT_PUBLIC_POSTHOG_HOST
    const prevToken = process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN
    process.env.NEXT_PUBLIC_POSTHOG_HOST = "https://us.i.posthog.com"
    process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN = "phc_shared_project"
    try {
      const user = userEvent.setup()
      render(<Harness />)

      await user.click(screen.getByTestId("posthog-managed-product-switch"))
      await user.type(screen.getByLabelText("BYO PostHog host"), "https://us.i.posthog.com/")
      await user.type(screen.getByLabelText("BYO project token"), "phc_shared_project")
      await user.click(screen.getByTestId("posthog-byo-product-switch"))
      await user.click(screen.getByTestId("behavior-telemetry-switch"))
      await act(async () => {
        await draft.save()
      })
      trackEventDelivery.mockResolvedValueOnce({
        delivered: ["posthog-managed"],
        failed: [],
      })

      await user.click(screen.getByRole("button", { name: /Send test event/i }))

      expect(screen.getByRole("status")).toHaveTextContent("Sent.")
      expect(screen.getByTestId("posthog-test-result-posthog-managed")).toHaveTextContent(
        "Accepted"
      )
      expect(screen.queryByTestId("posthog-test-result-posthog-byo")).toBeNull()
    } finally {
      process.env.NEXT_PUBLIC_POSTHOG_HOST = prevHost
      process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN = prevToken
    }
  })

  it("refuses to test immediately after save if the user edits BYO host again (audit A05b)", async () => {
    const user = userEvent.setup()
    render(<Harness />)

    await user.type(screen.getByLabelText("BYO PostHog host"), "https://old.posthog.example")
    await user.type(screen.getByLabelText("BYO project token"), "phc_abc")
    await user.click(screen.getByTestId("posthog-byo-product-switch"))
    await user.click(screen.getByTestId("behavior-telemetry-switch"))
    await act(async () => {
      await draft.save()
    })

    // Edit immediately while the "saved" toast window is still active.
    await user.clear(screen.getByLabelText("BYO PostHog host"))
    await user.type(screen.getByLabelText("BYO PostHog host"), "https://new.posthog.example")
    await user.click(screen.getByRole("button", { name: /Send test event/i }))

    expect(trackEventDelivery).not.toHaveBeenCalled()
    expect(screen.getByRole("status")).toHaveTextContent("Not sent. Save your pending changes")
  })

  it("distinguishes disabled category skips and previews recent local behavior events (audit F05)", async () => {
    listBehaviorEventsMock.mockResolvedValue([
      {
        id: "evt-1",
        eventName: "app.screen.viewed",
        at: 1_700_000_000_000,
        attributes: { route: "/settings" },
      },
    ])
    const user = userEvent.setup()
    render(<Harness />)

    await waitFor(() =>
      expect(screen.getByTestId("logs-telemetry-preview-row")).toHaveTextContent(
        "app.screen.viewed"
      )
    )

    await user.type(screen.getByLabelText("BYO PostHog host"), "https://us.i.posthog.com")
    await user.type(screen.getByLabelText("BYO project token"), "phc_abc")
    await user.click(screen.getByTestId("posthog-byo-product-switch"))
    await user.click(screen.getByTestId("behavior-telemetry-switch"))
    await act(async () => {
      await draft.save()
    })
    trackEventDelivery.mockResolvedValueOnce({
      delivered: [],
      failed: [],
      skippedReason: "category-disabled",
    } as never)

    await user.click(screen.getByRole("button", { name: /Send test event/i }))
    expect(screen.getByRole("status")).toHaveTextContent("System telemetry category is disabled")

    // Editing a behavior switch clears stale probe status immediately (review R1-4).
    await user.click(screen.getByTestId("behavior-telemetry-category-system"))
    expect(screen.queryByRole("status")).toBeNull()
  })

  it("keeps saved active destinations anchored to persisted state, not unsaved draft toggles (review R1-4/R2-11)", async () => {
    const user = userEvent.setup()
    render(<Harness />)

    await user.click(screen.getByTestId("behavior-telemetry-switch"))
    await user.click(screen.getByTestId("behavior-telemetry-remote-switch"))
    await act(async () => {
      await draft.save()
    })

    // Without an OTLP endpoint configured, OTLP must NOT appear as an active saved destination.
    const preview = screen.getByTestId("logs-telemetry-local-preview")
    expect(preview).toHaveTextContent("Local store")
    expect(preview).not.toHaveTextContent("OTLP")

    // Enabling BYO PostHog in the draft without saving must NOT mutate saved destinations.
    await user.type(screen.getByLabelText("BYO PostHog host"), "https://draft.posthog.example")
    await user.type(screen.getByLabelText("BYO project token"), "phc_draft_only")
    await user.click(screen.getByTestId("posthog-byo-product-switch"))
    expect(preview).not.toHaveTextContent("PostHog BYO")
  })
})
