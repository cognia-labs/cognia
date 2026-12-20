/**
 * Coverage for the Attention Radar console panel: empty state, report render,
 * the "Run now" flow, and the settings/schedule save. Dexie-touching
 * collaborators are mocked.
 */

import "fake-indexeddb/auto"
import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { RadarPanel } from "./radar-panel"
import { getLatestRadarReport, listAllRadarReports } from "@/lib/db/radar-reports"
import { runRadarReport, NoRadarModelError } from "@/lib/radar/radar-runner"
import { syncRadarCronToScheduler } from "@/lib/radar/radar-cron-bridge"
import { getSettings, saveSettings } from "@/lib/db/settings"
import { toast } from "sonner"
import type { RadarReport } from "@cognia/plugin-contract/types/radar/index"

jest.mock("@/lib/db/radar-reports", () => ({
  getLatestRadarReport: jest.fn(),
  getRadarReport: jest.fn(),
  listAllRadarReports: jest.fn(async () => []),
}))
jest.mock("@/lib/radar/radar-runner", () => {
  class NoRadarModelError extends Error {}
  return { runRadarReport: jest.fn(), NoRadarModelError }
})
jest.mock("@/lib/radar/radar-cron-bridge", () => ({
  ...jest.requireActual("@/lib/radar/radar-cron-bridge"),
  syncRadarCronToScheduler: jest.fn(),
}))
jest.mock("@/lib/db/settings", () => ({ getSettings: jest.fn(), saveSettings: jest.fn() }))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

const mockLatest = getLatestRadarReport as jest.Mock
const mockRun = runRadarReport as jest.Mock
const mockSync = syncRadarCronToScheduler as jest.Mock
const mockGetSettings = getSettings as jest.Mock
const mockSaveSettings = saveSettings as jest.Mock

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
  mockSaveSettings.mockResolvedValue(undefined)
  mockSync.mockResolvedValue({ action: "created" })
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
    mockRun.mockResolvedValue(report())
    render(<RadarPanel />)
    await userEvent.click(screen.getByRole("button", { name: /generate a new radar report/i }))
    await waitFor(() =>
      expect(mockRun).toHaveBeenCalledWith({
        force: true,
        signal: expect.any(AbortSignal),
      })
    )
    expect(toast.success).toHaveBeenCalled()
  })

  it("passes fresh: true when Force regenerate is clicked (B3)", async () => {
    mockRun.mockResolvedValue(report())
    render(<RadarPanel />)
    await userEvent.click(screen.getByTestId("radar-force-regenerate"))
    await waitFor(() =>
      expect(mockRun).toHaveBeenCalledWith({
        force: true,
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

  it("saves settings + syncs the schedule", async () => {
    render(<RadarPanel />)
    await userEvent.click(await screen.findByTestId("radar-settings-save"))
    await waitFor(() => expect(mockSaveSettings).toHaveBeenCalled())
    expect(mockSync).toHaveBeenCalled()
    expect(toast.success).toHaveBeenCalled()
  })

  it("does not save an enabled invalid schedule over the previous settings", async () => {
    mockGetSettings.mockResolvedValue({
      attentionRadar: {
        enabled: true,
        windowDays: 14,
        intervalDays: 3,
        schedule: { mode: "custom", customCron: "invalid" },
      },
    })
    render(<RadarPanel />)
    await waitFor(() => expect(screen.getByRole("switch", { name: /enable radar/i })).toBeChecked())
    await userEvent.click(screen.getByTestId("radar-settings-save"))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(mockSaveSettings).not.toHaveBeenCalled()
    expect(mockSync).not.toHaveBeenCalled()
  })

  it("picks a past report from the shared Select, dated in the app locale", async () => {
    const past = { ...report(), id: "r0", generatedAt: Date.UTC(2026, 6, 1, 9, 30) }
    ;(listAllRadarReports as jest.Mock).mockResolvedValue([past])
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
      expect(mockSaveSettings).toHaveBeenCalledWith(
        {
          attentionRadar: expect.objectContaining({
            externalSources: expect.objectContaining({ lark: true, gmail: true }),
          }),
        },
        expect.objectContaining({ scope: expect.anything() })
      )
    )
  })

  it("keeps busy state active when Force regenerate supersedes an in-flight run (Wave 7 #9b)", async () => {
    let resolveSecond!: (val: null) => void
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

    resolveSecond(null)
    await waitFor(() => expect(runBtn).not.toBeDisabled())
  })
})
