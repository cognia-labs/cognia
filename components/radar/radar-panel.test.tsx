/**
 * Coverage for the Attention Radar console panel: empty state, report render,
 * the "Run now" flow, and the settings/schedule save. Dexie-touching
 * collaborators are mocked.
 */

import "fake-indexeddb/auto"
import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { RadarPanel } from "./radar-panel"
import { getLatestRadarReport, listRadarReportHistory } from "@/lib/db/radar-reports"
import { runRadarReport, NoRadarModelError } from "@/lib/radar/radar-runner"
import { saveRadarSettings } from "@/lib/radar/radar-cron-bridge"
import { getSettings } from "@/lib/db/settings"
import { toast } from "sonner"
import type { RadarReport } from "@cognia/plugin-contract/types/radar/index"

jest.mock("@/lib/db/radar-reports", () => ({
  getLatestRadarReport: jest.fn(),
  getRadarReport: jest.fn(),
  listRadarReportHistory: jest.fn(),
}))
jest.mock("@/lib/radar/radar-runner", () => {
  class NoRadarModelError extends Error {}
  return { runRadarReport: jest.fn(), NoRadarModelError }
})
jest.mock("@/lib/radar/radar-cron-bridge", () => ({ saveRadarSettings: jest.fn() }))
jest.mock("@/lib/db/settings", () => ({ getSettings: jest.fn() }))
jest.mock("./radar-schedule-status", () => ({ RadarScheduleStatus: () => null }))
jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn(), warning: jest.fn() },
}))

const mockLatest = getLatestRadarReport as jest.Mock
const mockRun = runRadarReport as jest.Mock
const mockHistory = listRadarReportHistory as jest.Mock
const mockGetSettings = getSettings as jest.Mock
const mockSave = saveRadarSettings as jest.Mock

function report(): RadarReport {
  return {
    id: "r1",
    scope: "self",
    generatedAt: 1000,
    windowDays: 14,
    itemCount: 8,
    heatmap: [{ day: "2026-07-01", count: 2 }],
    verdict: "you are deep in rust ownership",
    atAGlance: ["highlight one"],
    infoDiet: "mostly technical",
    subconscious: "you like systems",
    graveyard: [{ index: 0, reason: "revisit this" }],
    blindSpots: "no ui reading",
    actions: ["read a design book"],
    topicCloud: [{ topic: "rust", weight: 0.8 }],
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockLatest.mockResolvedValue(undefined)
  mockGetSettings.mockResolvedValue({})
  mockHistory.mockResolvedValue({ rows: [], total: 0 })
  mockSave.mockResolvedValue({ action: "created" })
})

describe("RadarPanel", () => {
  it("holds the report's shape while it loads, rather than flashing the empty state", async () => {
    // `undefined` is "still reading"; only a settled `null` means no report.
    mockLatest.mockReturnValue(new Promise(() => {}))
    render(<RadarPanel />)
    const loading = await screen.findByTestId("radar-report-loading")
    expect(loading).toHaveAttribute("data-skeleton", "report")
    expect(loading).toHaveAttribute("aria-busy", "true")
    expect(loading.querySelectorAll("[data-skeleton-item]")).toHaveLength(3)
    expect(screen.queryByText(/No report yet/i)).not.toBeInTheDocument()
  })

  it("shows the empty state when there is no report", async () => {
    render(<RadarPanel />)
    expect(await screen.findByText(/No report yet/i)).toBeInTheDocument()
  })

  it("renders the report sections", async () => {
    mockLatest.mockResolvedValue(report())
    render(<RadarPanel />)
    expect(await screen.findByText("you are deep in rust ownership")).toBeInTheDocument()
    expect(screen.getByText("highlight one")).toBeInTheDocument()
    expect(screen.getByText("read a design book")).toBeInTheDocument()
    expect(screen.getByText("rust")).toBeInTheDocument()
  })

  it("runs the radar and toasts", async () => {
    mockRun.mockResolvedValue({ status: "saved", report: report() })
    render(<RadarPanel />)
    await userEvent.click(screen.getByRole("button", { name: /generate a new radar report/i }))
    await waitFor(() =>
      expect(mockRun).toHaveBeenCalledWith({
        trigger: "manual",
        signal: expect.any(AbortSignal),
      })
    )
    expect(toast.success).toHaveBeenCalled()
  })

  it("passes fresh: true when Force regenerate is clicked (B3)", async () => {
    mockRun.mockResolvedValue({ status: "saved", report: report() })
    render(<RadarPanel />)
    await userEvent.click(screen.getByTestId("radar-force-regenerate"))
    await waitFor(() =>
      expect(mockRun).toHaveBeenCalledWith({
        trigger: "manual",
        fresh: true,
        signal: expect.any(AbortSignal),
      })
    )
    expect(toast.success).toHaveBeenCalled()
  })

  it("aborts an in-flight manual run and suppresses toasts when the active database switches (F11, F22)", async () => {
    const { activateAccountDatabase, clearAccountDatabaseSelection } =
      await import("@/lib/db/schema")
    let capturedSignal: AbortSignal | undefined
    let rejectRun!: (err: unknown) => void
    mockRun.mockImplementationOnce(
      ({ signal }: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          capturedSignal = signal
          rejectRun = reject
        })
    )
    try {
      render(<RadarPanel />)
      await userEvent.click(screen.getByRole("button", { name: /generate a new radar report/i }))
      await waitFor(() => expect(capturedSignal).toBeDefined())
      expect(capturedSignal?.aborted).toBe(false)
      act(() => {
        activateAccountDatabase("acct_panel_switch_b")
      })
      expect(capturedSignal?.aborted).toBe(true)
      await act(async () => {
        rejectRun(Object.assign(new Error("account changed"), { code: "radar_account_changed" }))
        await Promise.resolve()
      })
      expect(toast.error).not.toHaveBeenCalled()
      expect(toast.success).not.toHaveBeenCalled()
    } finally {
      act(() => {
        clearAccountDatabaseSelection()
      })
    }
  })

  it("surfaces the no-model error", async () => {
    mockRun.mockRejectedValue(new NoRadarModelError())
    render(<RadarPanel />)
    await userEvent.click(screen.getByRole("button", { name: /generate a new radar report/i }))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
  })

  it("says why a run made no report", async () => {
    mockRun.mockResolvedValue({ status: "skipped", reason: "sources-unavailable" })
    render(<RadarPanel />)
    await userEvent.click(screen.getByRole("button", { name: /generate a new radar report/i }))
    await waitFor(() =>
      expect(toast.warning).toHaveBeenCalledWith(
        expect.stringMatching(/No report was made: some sources could not be read/)
      )
    )
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("shows what the report could not read, and nothing when it read all (R07)", async () => {
    mockLatest.mockResolvedValue({
      ...report(),
      coverage: [
        { source: "lark", status: "ok" },
        { source: "gmail", status: "unavailable", reason: "timeout" },
        { source: "obligation", status: "partial", omitted: 3 },
      ],
    })
    const { unmount } = render(<RadarPanel />)
    const notice = await screen.findByTestId("radar-coverage")
    expect(notice).toHaveTextContent("Gmail could not be read: it did not answer in time.")
    expect(notice).toHaveTextContent("3 more open items are not listed here.")
    expect(notice).not.toHaveTextContent("Lark")
    unmount()

    mockLatest.mockResolvedValue({ ...report(), coverage: [{ source: "lark", status: "ok" }] })
    render(<RadarPanel />)
    await screen.findByText("you are deep in rust ownership")
    expect(screen.queryByTestId("radar-coverage")).toBeNull()
  })

  it("saves the settings and their schedule in one call", async () => {
    render(<RadarPanel />)
    await userEvent.click(await screen.findByTestId("radar-settings-save"))
    await waitFor(() =>
      expect(mockSave).toHaveBeenCalledWith(
        { enabled: false, windowDays: 14 },
        expect.objectContaining({ assertActive: expect.any(Function) })
      )
    )
    expect(toast.success).toHaveBeenCalled()
  })

  it("reports a schedule that was refused", async () => {
    mockSave.mockResolvedValue({ action: "invalid", invalidExpression: "every day" })
    render(<RadarPanel />)
    await userEvent.click(await screen.findByTestId("radar-settings-save"))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("every day"))
    )
    expect(toast.success).not.toHaveBeenCalled()
  })

  // R15: switched on without a schedule, the radar never ran.
  it("gives a radar that is switched on a schedule", async () => {
    render(<RadarPanel />)
    await userEvent.click(await screen.findByRole("switch", { name: /scheduled reports/i }))
    await userEvent.click(screen.getByTestId("radar-settings-save"))
    await waitFor(() =>
      expect(mockSave).toHaveBeenCalledWith(
        { enabled: true, windowDays: 14, schedule: { mode: "daily" } },
        expect.anything()
      )
    )
  })

  // G03
  it("reports only what is new unless told otherwise, and stops only when told to", async () => {
    render(<RadarPanel />)
    const onlyNew = await screen.findByRole("switch", { name: "Only when something is new" })
    const stop = screen.getByRole("switch", { name: "Stop when nothing is left open" })
    expect(onlyNew).toBeChecked()
    expect(stop).not.toBeChecked()
    await userEvent.click(onlyNew)
    await userEvent.click(stop)
    await userEvent.click(screen.getByTestId("radar-settings-save"))
    await waitFor(() =>
      expect(mockSave).toHaveBeenCalledWith(
        expect.objectContaining({ onlyWhenNew: false, stopWhenClear: true }),
        expect.anything()
      )
    )
  })

  it("picks a past report from the shared Select, dated in the app locale", async () => {
    const past = { ...report(), id: "r0", generatedAt: Date.UTC(2026, 6, 1, 9, 30) }
    mockHistory.mockResolvedValue({ rows: [past], total: 1 })
    render(<RadarPanel />)
    const user = userEvent.setup()
    const trigger = await screen.findByRole("combobox", { name: /history|decisions\.history/i })
    await waitFor(() => expect(trigger).not.toBeDisabled())
    await user.click(trigger)
    const expected = new Intl.DateTimeFormat("en", {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(past.generatedAt)
    expect(await screen.findByRole("option", { name: new RegExp(expected) })).toBeInTheDocument()
  })

  it("shows older reports a page at a time (B08)", async () => {
    mockHistory.mockImplementation(async (limit: number) => ({
      rows: Array.from({ length: Math.min(limit, 45) }, (_, i) => ({
        id: `r${i}`,
        generatedAt: i,
        verdict: "v",
      })),
      total: 45,
    }))
    render(<RadarPanel />)
    expect(await screen.findByText("20 of 45 reports")).toBeInTheDocument()
    const more = () => userEvent.click(screen.getByRole("button", { name: "Show older reports" }))
    await more()
    expect(await screen.findByText("40 of 45 reports")).toBeInTheDocument()
    await more()
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Show older reports" })).toBeNull()
    )
  })

  it("links to the Personal data sources wizard in Settings -> Connections (F7)", async () => {
    render(<RadarPanel />)
    const link = await screen.findByTestId("radar-open-personal-sources")
    expect(link).toHaveAttribute("href", "/settings?section=connections&connectionsTab=sources")
  })

  it("saves per-source external Radar opt-in switches (F6)", async () => {
    render(<RadarPanel />)
    const larkSwitch = await screen.findByTestId("radar-external-source-lark")
    const gmailSwitch = screen.getByTestId("radar-external-source-gmail")
    await userEvent.click(larkSwitch)
    await userEvent.click(gmailSwitch)
    await userEvent.click(screen.getByTestId("radar-settings-save"))
    await waitFor(() =>
      expect(mockSave).toHaveBeenCalledWith(
        expect.objectContaining({
          externalSources: expect.objectContaining({ lark: true, gmail: true }),
        }),
        expect.anything()
      )
    )
  })

  it("keeps busy state active when Force regenerate supersedes an in-flight run (Wave 7 #9b)", async () => {
    let resolveSecond!: (outcome: unknown) => void
    ;(runRadarReport as jest.Mock)
      .mockImplementationOnce(
        ({ signal }: { signal?: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () => {
              const err = new Error("aborted")
              err.name = "AbortError"
              reject(err)
            })
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve
          })
      )

    render(<RadarPanel />)
    const forceBtn = await screen.findByTestId("radar-force-regenerate")
    const runBtn = screen.getByRole("button", { name: /generate a new radar report/i })

    await userEvent.click(runBtn)
    expect(runBtn).toBeDisabled()

    await userEvent.click(forceBtn)
    // Even after the aborted first run settles its finally block, busy must remain true for run #2.
    await Promise.resolve()
    await Promise.resolve()
    expect(runBtn).toBeDisabled()

    resolveSecond({ status: "saved", report: report() })
    await waitFor(() => expect(runBtn).not.toBeDisabled())
  })
})
