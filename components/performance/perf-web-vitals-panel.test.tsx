/** @jest-environment jsdom */
import { fireEvent, render, screen, within } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => {
    // Read the split source so this suite also checks newly added translation keys.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const messages = require("../../i18n/messages/en/performance.json").webVitals
    return (key: string, values?: Record<string, string | number>) => {
      const value = key.split(".").reduce((current, part) => current?.[part], messages)
      if (typeof value !== "string") throw new Error(`Missing Web Vitals translation: ${key}`)
      return Object.entries(values ?? {}).reduce(
        (text, [name, replacement]) => text.replace(`{${name}}`, String(replacement)),
        value
      )
    }
  },
}))

const mockUpdate = jest.fn()
const mockClear = jest.fn()
let mockSnapshot: {
  settings: { enabled: boolean; reporting: boolean; metrics: Record<string, boolean> }
  metrics: Record<
    string,
    { name: string; value: number; rating: string; navigationKind?: "hard" | "bfcache" | "soft" }
  >
  pageLoadKind?: "hard" | "bfcache"
  delivery?: Record<
    string,
    { status: string; delivered: string[]; failed: string[]; updatedAt: number }
  >
  softNavigations: Array<{
    visitId: string
    route: string
    metrics: Record<string, { name: string; value: number; rating: string }>
  }>
  supported: string[] | null
  softNavigationSupported: boolean | null
  started: boolean
  error: boolean
  persistenceError: boolean
}
jest.mock("@/lib/perf/web-vitals", () => ({
  WEB_VITAL_NAMES: ["LCP", "INP", "CLS", "FCP", "TTFB"],
  SOFT_NAVIGATION_VITALS: ["LCP", "INP", "CLS", "FCP"],
  webVitalsStore: {
    subscribe: () => () => {},
    getSnapshot: () => mockSnapshot,
    getServerSnapshot: () => mockSnapshot,
    updateSettings: (patch: unknown) => mockUpdate(patch),
    clear: () => mockClear(),
  },
}))

import { PerfWebVitalsPanel } from "./perf-web-vitals-panel"

beforeEach(() => {
  mockUpdate.mockClear()
  mockClear.mockClear()
  mockSnapshot = {
    settings: {
      enabled: false,
      reporting: false,
      metrics: { LCP: true, INP: true, CLS: true, FCP: true, TTFB: true },
    },
    metrics: {},
    softNavigations: [],
    supported: null,
    softNavigationSupported: null,
    started: false,
    error: false,
    persistenceError: false,
  }
})

it("keeps reporting and metric controls disabled until collection is enabled", () => {
  render(<PerfWebVitalsPanel />)
  expect(screen.getByRole("switch", { name: "Report through telemetry" })).toBeDisabled()
  expect(screen.getByRole("switch", { name: "Collect LCP" })).toBeDisabled()
  // Five metric cards and the in-app navigation section.
  expect(screen.getAllByText("Off")).toHaveLength(6)
  fireEvent.click(screen.getByRole("switch", { name: "Collect Web Vitals" }))
  expect(mockUpdate).toHaveBeenCalledWith({ enabled: true })
})

it("toggles reporting independently and preserves every other metric preference", () => {
  mockSnapshot.settings.enabled = true
  render(<PerfWebVitalsPanel />)
  fireEvent.click(screen.getByRole("switch", { name: "Report through telemetry" }))
  expect(mockUpdate).toHaveBeenCalledWith({ reporting: true })
  fireEvent.click(screen.getByRole("switch", { name: "Collect INP" }))
  expect(mockUpdate).toHaveBeenCalledWith({
    metrics: { LCP: true, INP: false, CLS: true, FCP: true, TTFB: true },
  })
  fireEvent.click(screen.getByRole("switch", { name: "Collect Web Vitals" }))
  expect(mockUpdate).toHaveBeenLastCalledWith({ enabled: false })
})

it("distinguishes pending, unsupported and individually disabled metrics", () => {
  mockSnapshot.settings.enabled = true
  mockSnapshot.settings.metrics.TTFB = false
  mockSnapshot.started = true
  mockSnapshot.supported = ["LCP", "FCP", "TTFB"]
  render(<PerfWebVitalsPanel />)
  expect(
    within(screen.getByRole("group", { name: "LCP" })).getByText("Waiting for a measurement")
  ).toBeInTheDocument()
  expect(
    within(screen.getByRole("group", { name: "INP" })).getByText("Unsupported in this runtime")
  ).toBeInTheDocument()
  expect(within(screen.getByRole("group", { name: "TTFB" })).getByText("Off")).toBeInTheDocument()
  expect(screen.queryByRole("group", { name: "FID" })).not.toBeInTheDocument()
})

it("shows a loading error instead of misleading pending values", () => {
  mockSnapshot.settings.enabled = true
  mockSnapshot.error = true
  render(<PerfWebVitalsPanel />)
  expect(screen.getByRole("alert")).toHaveTextContent("Could not start Web Vitals collection")
  expect(screen.getAllByText("Collection unavailable")).toHaveLength(5)
})

it("explains unsaved preferences while keeping collection off immediately", () => {
  mockSnapshot.persistenceError = true
  render(<PerfWebVitalsPanel />)
  expect(screen.getByRole("alert")).toHaveTextContent("could not be saved for your next visit")
  expect(screen.getByRole("switch", { name: "Collect Web Vitals" })).not.toBeChecked()
  expect(screen.getByRole("switch", { name: "Report through telemetry" })).toBeDisabled()
  // Five metric cards and the in-app navigation section.
  expect(screen.getAllByText("Off")).toHaveLength(6)
})

it("shows dimensionless CLS and timing values in milliseconds with ratings", () => {
  mockSnapshot.settings.enabled = true
  mockSnapshot.metrics = {
    CLS: { name: "CLS", value: 0.1234, rating: "needs-improvement" },
    LCP: { name: "LCP", value: 1234.56, rating: "good" },
  }
  render(<PerfWebVitalsPanel />)
  expect(within(screen.getByRole("group", { name: "CLS" })).getByText("0.123")).toBeInTheDocument()
  expect(
    within(screen.getByRole("group", { name: "CLS" })).getByText("Needs improvement")
  ).toBeInTheDocument()
  expect(
    within(screen.getByRole("group", { name: "LCP" })).getByText("1235 ms")
  ).toBeInTheDocument()
})

it("clears retained values without changing preferences", () => {
  mockSnapshot.metrics = { CLS: { name: "CLS", value: 0.12, rating: "good" } }
  render(<PerfWebVitalsPanel />)
  fireEvent.click(screen.getByRole("button", { name: "Clear Web Vitals" }))
  expect(mockClear).toHaveBeenCalledTimes(1)
  expect(mockUpdate).not.toHaveBeenCalled()
})

it("disables clearing an empty session and links to actual telemetry settings", () => {
  render(<PerfWebVitalsPanel />)
  expect(screen.getByRole("button", { name: "Clear Web Vitals" })).toBeDisabled()
  expect(screen.getByRole("link", { name: "Telemetry settings" })).toHaveAttribute(
    "href",
    "/me/logs?logsPanel=telemetry"
  )
  expect(screen.getByText(/Reload to begin a fresh measurement session/)).toBeInTheDocument()
})

it("lists in-app navigations apart from the page load (audit A07)", () => {
  mockSnapshot.settings.enabled = true
  mockSnapshot.metrics = { FCP: { name: "FCP", value: 50, rating: "good" } }
  mockSnapshot.softNavigations = [
    {
      visitId: "visit-2",
      route: "/settings",
      metrics: { FCP: { name: "FCP", value: 5000, rating: "poor" } },
    },
  ]
  render(<PerfWebVitalsPanel />)
  const [pageLoad] = screen.getAllByRole("group", { name: "FCP" })
  expect(within(pageLoad).getByText("50 ms")).toBeInTheDocument()
  const visit = screen.getByRole("listitem", { name: "Navigation to /settings" })
  expect(within(visit).getByText("5000 ms")).toBeInTheDocument()
  expect(within(visit).getByText("Poor")).toBeInTheDocument()
  expect(within(visit).queryByText("50 ms")).not.toBeInTheDocument()
  expect(screen.getByRole("button", { name: "Clear Web Vitals" })).toBeEnabled()
})

it("says when the browser cannot report in-app navigations", () => {
  mockSnapshot.settings.enabled = true
  mockSnapshot.softNavigationSupported = false
  const view = render(<PerfWebVitalsPanel />)
  expect(screen.getByText(/does not report in-app navigations/)).toBeInTheDocument()
  view.unmount()
  mockSnapshot.softNavigationSupported = null
  render(<PerfWebVitalsPanel />)
  expect(screen.getByText("No in-app navigation measured yet.")).toBeInTheDocument()
})

it("surfaces delivery receipt status and separates BFCache restore TTFB from Good network loads (UI06/UI14)", () => {
  mockSnapshot.settings.enabled = true
  mockSnapshot.settings.reporting = true
  mockSnapshot.pageLoadKind = "bfcache"
  mockSnapshot.metrics = {
    TTFB: { name: "TTFB", value: 0, rating: "good", navigationKind: "bfcache" },
    LCP: { name: "LCP", value: 1500, rating: "good", navigationKind: "bfcache" },
  }
  mockSnapshot.delivery = {
    TTFB: { status: "delivered", delivered: ["otlp"], failed: [], updatedAt: 10 },
    LCP: { status: "failed", delivered: [], failed: ["otlp"], updatedAt: 10 },
  }
  render(<PerfWebVitalsPanel />)
  expect(screen.getByText("Restored page (BFCache)")).toBeInTheDocument()
  const ttfbCard = screen.getByRole("group", { name: "TTFB" })
  expect(within(ttfbCard).getByText("BFCache restore")).toBeInTheDocument()
  expect(within(ttfbCard).queryByText("Good")).not.toBeInTheDocument()
  expect(within(ttfbCard).getByText("Delivered")).toBeInTheDocument()
  const lcpCard = screen.getByRole("group", { name: "LCP" })
  expect(within(lcpCard).getByText("Delivery failed")).toBeInTheDocument()
})
