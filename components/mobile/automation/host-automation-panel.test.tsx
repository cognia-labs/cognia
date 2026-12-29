/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { toast } from "sonner"

import en from "@/i18n/messages/en.json"
import type { AuditEntry } from "@/lib/automation/client"
import {
  countDecisions,
  type AutomationEngineState,
  type AutomationHistory,
} from "@/lib/automation/supervision"

const readAutomationEngine = jest.fn()
const readAutomationHistory = jest.fn()
const haltAutomation = jest.fn()
let canControl: boolean | "unknown" = true

jest.mock("@/lib/automation/supervision", () => ({
  ...jest.requireActual<typeof import("@/lib/automation/supervision")>(
    "@/lib/automation/supervision"
  ),
  readAutomationEngine: (...a: unknown[]) => readAutomationEngine(...a),
  readAutomationHistory: (...a: unknown[]) => readAutomationHistory(...a),
  haltAutomation: (...a: unknown[]) => haltAutomation(...a),
}))

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock("@/hooks/data/use-can-control", () => ({ useCanControl: () => canControl }))

import { HostAutomationPanel } from "./host-automation-panel"

const engine = (over: Partial<AutomationEngineState> = {}): AutomationEngineState => ({
  enabled: true,
  killSwitchEngaged: false,
  defaultTier: "whitelist",
  ...over,
})

const history = (entries: AuditEntry[]): AutomationHistory => ({
  entries,
  counts: countDecisions(entries),
})

const row = (id: string, over: Partial<AuditEntry> = {}): AuditEntry => ({
  id,
  ts: 1_700_000_000_000,
  surface: "computerUse",
  pluginId: null,
  command: "desktop_perform_action",
  processName: null,
  windowTitle: null,
  decision: "allow",
  reason: null,
  durationMs: 3,
  error: null,
  ...over,
})

function renderPanel() {
  return render(
    <NextIntlClientProvider locale="en" messages={en as Record<string, unknown>}>
      <HostAutomationPanel />
    </NextIntlClientProvider>
  )
}

const copy = en.mobile.automation.host

beforeEach(() => {
  jest.clearAllMocks()
  canControl = true
  readAutomationEngine.mockResolvedValue(engine())
  readAutomationHistory.mockResolvedValue(history([]))
  haltAutomation.mockResolvedValue(undefined)
})

describe("HostAutomationPanel", () => {
  it("shows the host engine state and its decision counts", async () => {
    readAutomationHistory.mockResolvedValue(history([row("a"), row("b"), row("c")]))
    renderPanel()

    expect(await screen.findByTestId("host-engine-state")).toHaveTextContent(copy.engineOn)
    // Says how far back the numbers go: the host is asked for its latest calls.
    expect(await screen.findByTestId("host-counts-scope")).toHaveTextContent("Last 3 calls")
    expect(readAutomationHistory).toHaveBeenCalledWith(100)
    expect(screen.queryByTestId("host-halted")).toBeNull()
  })

  it("is a section, and stops nesting bordered boxes inside a bordered box", async () => {
    // The panel was a Card on a page whose other blocks are sections, and it
    // then drew four bordered count cells and a bordered row per recent
    // decision inside that frame. Hairlines separate them now.
    readAutomationHistory.mockResolvedValue(
      history([
        row("a", { command: "get_app_state" }),
        row("b", { command: "perform_action", decision: "deny" }),
      ])
    )
    const { container } = renderPanel()
    await waitFor(() => expect(screen.getByTestId("host-recent-list")).toBeInTheDocument())
    expect(container.querySelector('[data-slot="card"]')).toBeNull()
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      copy.title,
      copy.recentTitle,
    ])
    const recent = screen.getByTestId("host-recent-list")
    expect(recent.className).toMatch(/border/)
    for (const row of Array.from(recent.children)) {
      expect(row.className).toMatch(/not-last:border-b/)
      expect(row.className).not.toMatch(/rounded-md border/)
    }
  })

  it("marks the decision counts as a hairline grid whose children are the count cells", async () => {
    // Over a wallpaper the grid becomes one translucent plate and the cells go
    // clear (globals.css `[data-hairline-grid] > *`), so the marker must sit on
    // the grid whose direct children are the four count cells.
    readAutomationHistory.mockResolvedValue(
      history(Array.from({ length: 7 }, (_, index) => row(`r${index}`)))
    )
    const { container } = renderPanel()
    await screen.findByTestId("host-counts-scope")

    const grid = container.querySelector("[data-hairline-grid]")
    expect(grid).not.toBeNull()
    const cells = Array.from(grid?.children ?? [])
    expect(cells).toHaveLength(4)
    expect(cells[0]).toHaveTextContent(copy.countsTotal)
    expect(cells[0]).toHaveTextContent("7")
    expect(cells[1]).toHaveTextContent(copy.countsAllow)
    expect(cells[3]).toHaveTextContent(copy.countsConsent)
  })

  it("marks a halted host", async () => {
    readAutomationEngine.mockResolvedValue(engine({ killSwitchEngaged: true }))
    renderPanel()
    await waitFor(() => expect(screen.getByTestId("host-halted")).toHaveTextContent(copy.halted))
  })

  it("lists recent decisions newest-first as the host returned them", async () => {
    readAutomationHistory.mockResolvedValue(
      history([
        row("a", { command: "get_app_state" }),
        row("b", { command: "perform_action", decision: "deny" }),
      ])
    )
    renderPanel()

    await waitFor(() => expect(screen.getByTestId("host-recent-list")).toBeInTheDocument())
    const items = screen.getByTestId("host-recent-list").querySelectorAll("li")
    expect(items).toHaveLength(2)
    expect(items[0]).toHaveTextContent("get_app_state")
    expect(items[1]).toHaveTextContent(copy.countsDeny)
  })

  it("says so when there is no host answering", async () => {
    canControl = "unknown"
    readAutomationEngine.mockRejectedValue(new Error("no transport"))
    readAutomationHistory.mockRejectedValue(new Error("no transport"))
    renderPanel()

    await waitFor(() =>
      expect(screen.getByTestId("host-automation-unreachable")).toHaveTextContent(
        copy.unreachableTitle
      )
    )
    expect(screen.queryByTestId("host-halt-button")).toBeNull()
  })

  it("offers a retry and the pairing wizard when no host answers", async () => {
    readAutomationEngine.mockRejectedValueOnce(new Error("no transport"))
    renderPanel()
    await screen.findByTestId("host-automation-unreachable")
    expect(screen.getByTestId("host-automation-pair")).toHaveAttribute("href", "/pair")
    expect(screen.getByTestId("host-automation-pair")).toHaveTextContent(copy.pairAction)

    // A desktop that was only asleep answers the retry.
    fireEvent.click(screen.getByTestId("host-automation-retry"))
    expect(await screen.findByTestId("host-engine-state")).toBeInTheDocument()
    expect(readAutomationEngine).toHaveBeenCalledTimes(2)
  })

  describe("stopping does not wait for anything else", () => {
    async function stop() {
      const user = userEvent.setup()
      await user.click(screen.getByTestId("host-halt-button"))
      await user.click(await screen.findByRole("button", { name: copy.halt }))
      await waitFor(() => expect(haltAutomation).toHaveBeenCalledTimes(1))
    }

    it("works while the history is still loading", async () => {
      readAutomationHistory.mockReturnValue(new Promise(() => {}))
      renderPanel()
      expect(await screen.findByTestId("host-engine-state")).toBeInTheDocument()
      expect(screen.getByTestId("host-history-loading")).toBeInTheDocument()
      await stop()
    })

    it("works when the history could not be read", async () => {
      readAutomationHistory.mockRejectedValue(new Error("too large"))
      renderPanel()
      expect(await screen.findByTestId("host-history-failed")).toBeInTheDocument()
      expect(screen.getByTestId("host-engine-state")).toHaveTextContent(copy.engineOn)
      await stop()
    })

    it("works when the engine's state could not be read", async () => {
      readAutomationEngine.mockRejectedValue(new Error("timeout"))
      renderPanel()
      await screen.findByTestId("host-automation-unreachable")
      await stop()
    })

    it("keeps an open confirmation when a read ends", async () => {
      const answer = Promise.withResolvers<AutomationEngineState>()
      readAutomationEngine.mockReturnValueOnce(answer.promise)
      renderPanel()
      await userEvent.click(screen.getByTestId("host-halt-button"))
      await screen.findByRole("alertdialog")
      await act(async () => answer.reject(new Error("timeout")))
      expect(screen.getByRole("alertdialog")).toBeInTheDocument()
    })

    it("says that automation still runs when the stop itself fails", async () => {
      haltAutomation.mockRejectedValue(new Error("connection closed"))
      renderPanel()
      await stop()
      expect(await screen.findByTestId("host-halt-failed")).toHaveTextContent(
        "Automation was not stopped: connection closed"
      )
      expect(toast.success).not.toHaveBeenCalled()
      expect(screen.getByTestId("host-halt-button")).toBeEnabled()
    })

    it("says that a stop in force could not be saved", async () => {
      haltAutomation.mockResolvedValueOnce("disk full")
      renderPanel()
      await stop()
      expect(await screen.findByTestId("host-halt-not-saved")).toHaveTextContent(
        copy.haltNotSaved.replace("{error}", "disk full")
      )
      expect(toast.success).toHaveBeenCalledWith(copy.haltDone)
      expect(screen.queryByTestId("host-halt-failed")).toBeNull()
    })
  })

  it("halts the host and re-reads its state", async () => {
    const user = userEvent.setup()
    renderPanel()
    await waitFor(() => expect(screen.getByTestId("host-halt-button")).toBeEnabled())

    await user.click(screen.getByTestId("host-halt-button"))
    await user.click(await screen.findByRole("button", { name: copy.halt }))

    await waitFor(() => expect(haltAutomation).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(readAutomationEngine).toHaveBeenCalledTimes(2))
  })

  /**
   * Hiding the button would collapse "this device may not do that" into "this
   * does not exist". The reader is one grant away, so say that.
   */
  it("keeps the halt visible but disabled on an observe-only device", async () => {
    canControl = false
    renderPanel()

    await waitFor(() => expect(screen.getByTestId("host-halt-button")).toBeDisabled())
    expect(screen.getByTestId("host-halt-forbidden")).toHaveTextContent(copy.haltForbidden)
  })

  it("treats an unresolved control probe as not-yet-allowed", async () => {
    canControl = "unknown"
    renderPanel()
    await waitFor(() => expect(screen.getByTestId("host-halt-button")).toBeDisabled())
  })
})
