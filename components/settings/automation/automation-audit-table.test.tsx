/**
 * Tests for the automation audit table — Dexie helpers mocked at the
 * module boundary. Covers loading, row rendering with truncate+title,
 * filters (responsive classes), and the empty state.
 */

import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { toast } from "sonner"

const listAuditRows = jest.fn()
const clearAuditLog = jest.fn()
jest.mock("@/lib/automation/audit", () => ({
  listAuditRows: (...a: unknown[]) => listAuditRows(...a),
  clearAuditLog: (...a: unknown[]) => clearAuditLog(...a),
}))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
let narrow = false
jest.mock("@/hooks/ui/use-media-query", () => ({ useMediaQuery: () => narrow }))

import type { AutomationAuditLogRow } from "@/lib/db/schema"
import { AutomationAuditTable } from "./automation-audit-table"

function row(over: Partial<AutomationAuditLogRow> = {}): AutomationAuditLogRow {
  return {
    id: "a1",
    ts: 1_700_000_000_000,
    surface: "computerUse",
    pluginId: null,
    command: "screenshot",
    processName: "notepad.exe",
    windowTitle: "Untitled - Notepad",
    decision: "allow",
    reason: null,
    durationMs: 12,
    error: null,
    ...over,
  } as AutomationAuditLogRow
}

/** Newest first, like the store. */
function rowsOf(count: number): AutomationAuditLogRow[] {
  return Array.from({ length: count }, (_, index) =>
    row({ id: `r${index}`, ts: 1_700_000_000_000 - index, command: `cmd_${index}` })
  )
}

async function choose(user: ReturnType<typeof userEvent.setup>, filter: number, option: string) {
  await user.click(screen.getAllByRole("combobox")[filter])
  await user.click(await screen.findByRole("option", { name: option }))
}

beforeEach(() => {
  narrow = false
  listAuditRows.mockReset().mockResolvedValue([])
  clearAuditLog.mockReset().mockResolvedValue(undefined)
})

describe("AutomationAuditTable", () => {
  it("shows the empty state when no rows", async () => {
    render(<AutomationAuditTable />)
    expect(await screen.findByText(/no audit records/i)).toBeInTheDocument()
  })

  it("renders rows with truncated target cells carrying a hover title", async () => {
    const longProc = "a-very-long-process-name-that-overflows-on-mobile.exe"
    listAuditRows.mockResolvedValue([row({ processName: longProc })])
    render(<AutomationAuditTable />)
    const cell = await screen.findByTitle(longProc)
    expect(cell).toHaveClass("truncate")
    // Command cell also truncates with a title for narrow screens.
    expect(screen.getByTitle("screenshot")).toHaveClass("truncate")
  })

  it("filter row stacks on mobile (responsive classes present)", async () => {
    listAuditRows.mockResolvedValue([row()])
    render(<AutomationAuditTable />)
    await screen.findByTitle("screenshot")
    const triggers = screen.getAllByRole("combobox")
    expect(triggers.length).toBeGreaterThanOrEqual(2)
    for (const trigger of triggers) {
      expect(trigger).toHaveClass("w-full", "sm:w-40")
    }
  })

  it("export button disabled with zero rows", async () => {
    render(<AutomationAuditTable />)
    await screen.findByText(/no audit records/i)
    expect(screen.getByRole("button", { name: /export/i })).toBeDisabled()
  })

  it("draws the rows once: a table, or cards where a table does not fit", async () => {
    listAuditRows.mockResolvedValue([row()])
    const { unmount } = render(<AutomationAuditTable />)
    expect(await screen.findByTestId("audit-table-wrap")).toBeInTheDocument()
    expect(screen.queryByTestId("audit-cards")).not.toBeInTheDocument()
    unmount()

    narrow = true
    render(<AutomationAuditTable />)
    expect((await screen.findByTestId("audit-cards")).querySelectorAll("li")).toHaveLength(1)
    expect(screen.queryByTestId("audit-table-wrap")).not.toBeInTheDocument()
  })

  it("counts, pages and exports the whole selection", async () => {
    const user = userEvent.setup()
    const all = rowsOf(501)
    listAuditRows.mockResolvedValue(all)
    let exported: Blob | undefined
    const createObjectURL = jest.fn((blob: Blob) => {
      exported = blob
      return "blob:audit"
    })
    Object.assign(URL, { createObjectURL, revokeObjectURL: jest.fn() })
    const click = jest.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})

    render(<AutomationAuditTable />)
    await screen.findByTitle("cmd_0")
    expect(screen.getByTestId("audit-counts")).toHaveTextContent("501 records")
    expect(screen.getAllByRole("row")).toHaveLength(51)
    expect(screen.getByTestId("audit-page-range")).toHaveTextContent("1–50 of 501")
    await user.click(screen.getByRole("button", { name: "Older" }))
    expect(screen.getByTitle("cmd_50")).toBeInTheDocument()
    expect(screen.queryByTitle("cmd_0")).not.toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Export CSV (501)" }))
    const text = await new Promise<string>((resolve) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.readAsText(exported!)
    })
    const lines = text.split("\n")
    expect(lines).toHaveLength(502)
    expect(lines[1]).toMatch(/^r0,/)
    expect(lines[501]).toMatch(/^r500,/)
    click.mockRestore()
  })

  it("shows nothing of an old selection that is answered after the new one", async () => {
    const user = userEvent.setup()
    const slow = Promise.withResolvers<AutomationAuditLogRow[]>()
    listAuditRows.mockReturnValueOnce(slow.promise)
    render(<AutomationAuditTable />)
    listAuditRows.mockResolvedValue([row({ id: "new", surface: "workflow", command: "fresh" })])
    await choose(user, 0, "Workflow")
    expect(await screen.findByTitle("fresh")).toBeInTheDocument()

    await act(async () => slow.resolve([row({ id: "old", command: "stale" })]))
    expect(screen.queryByTitle("stale")).not.toBeInTheDocument()
    expect(screen.getByTitle("fresh")).toBeInTheDocument()
    expect(screen.getByTestId("audit-counts")).toHaveTextContent("1 record")
  })

  it("goes back to the first page of a new selection", async () => {
    const user = userEvent.setup()
    listAuditRows.mockResolvedValue(rowsOf(120))
    render(<AutomationAuditTable />)
    await screen.findByTitle("cmd_0")
    await user.click(screen.getByRole("button", { name: "Older" }))
    await choose(user, 1, "Allowed")
    expect(await screen.findByTitle("cmd_0")).toBeInTheDocument()
    expect(listAuditRows).toHaveBeenLastCalledWith({ surface: undefined, decision: "allow" })
  })

  it("says what became of an allowed action, and why", async () => {
    listAuditRows.mockResolvedValue([
      row({
        id: "sent",
        command: "perform_action",
        action: { verb: "click", outcome: "sent" },
      }),
      row({
        id: "refused",
        command: "perform_action",
        action: { verb: "typeText", outcome: "notSent", detail: "Control was released." },
      }),
      row({ id: "broken", command: "screenshot", error: "PERMISSION_MISSING" }),
      row({ id: "denied", command: "zoom", decision: "deny", reason: "Tier is off." }),
    ])
    render(<AutomationAuditTable />)
    const line = async (title: string) => (await screen.findByTitle(title)).closest("tr")!
    expect(await line("perform_action · click")).toHaveTextContent("AllowedSent")
    expect(await line("perform_action · typeText")).toHaveTextContent(
      "AllowedNot sentControl was released."
    )
    expect(await line("screenshot")).toHaveTextContent("AllowedFailedPERMISSION_MISSING")
    expect(await line("zoom")).toHaveTextContent("DeniedTier is off.")
  })

  it("says that the log could not be read instead of that it is empty", async () => {
    const user = userEvent.setup()
    listAuditRows.mockRejectedValueOnce(new Error("blocked"))
    render(<AutomationAuditTable />)
    expect(await screen.findByRole("alert")).toHaveTextContent("blocked")
    expect(screen.queryByText(/no audit records/i)).not.toBeInTheDocument()
    listAuditRows.mockResolvedValue([row()])
    await user.click(screen.getByRole("button", { name: "Try again" }))
    expect(await screen.findByTitle("screenshot")).toBeInTheDocument()
  })

  describe("clearing the log", () => {
    it("asks in a themed dialog and keeps the log when cancelled", async () => {
      const user = userEvent.setup()
      listAuditRows.mockResolvedValue([row()])
      render(<AutomationAuditTable />)
      await screen.findByTitle("screenshot")
      await user.click(screen.getByRole("button", { name: /clear log/i }))
      const dialog = await screen.findByRole("alertdialog", { name: "Clear the audit log?" })
      expect(dialog).toHaveAccessibleDescription(/on this device.*cannot be undone/i)
      await user.click(within(dialog).getByRole("button", { name: "Cancel" }))
      await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
      expect(clearAuditLog).not.toHaveBeenCalled()
    })

    it("clears, reloads and confirms with a toast once accepted", async () => {
      const user = userEvent.setup()
      listAuditRows.mockResolvedValue([row()])
      render(<AutomationAuditTable />)
      await screen.findByTitle("screenshot")
      await user.click(screen.getByRole("button", { name: /clear log/i }))
      const dialog = await screen.findByRole("alertdialog")
      listAuditRows.mockResolvedValue([])
      await user.click(within(dialog).getByRole("button", { name: "Clear log" }))
      await waitFor(() => expect(clearAuditLog).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Audit log cleared"))
      expect(await screen.findByText(/no audit records/i)).toBeInTheDocument()
    })

    it("reports a failed clear instead of claiming success", async () => {
      const user = userEvent.setup()
      listAuditRows.mockResolvedValue([row()])
      clearAuditLog.mockRejectedValue(new Error("disk"))
      ;(toast.success as jest.Mock).mockClear()
      render(<AutomationAuditTable />)
      await screen.findByTitle("screenshot")
      await user.click(screen.getByRole("button", { name: /clear log/i }))
      await user.click(
        within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Clear log" })
      )
      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith("Failed to clear the audit log", {
          description: "Error: disk",
        })
      )
      expect(toast.success).not.toHaveBeenCalled()
    })
  })
})
