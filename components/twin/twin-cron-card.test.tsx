/**
 * @jest-environment jsdom
 *
 * Coverage for the per-twin cron card: toggle, schedule input, preset
 * picker. The Dexie wiring is mocked at the module boundary so the test
 * does not depend on the (currently-missing) `twins` table in the fake-
 * indexeddb schema.
 */

import React from "react"
import { activateAccountDatabase, clearAccountDatabaseSelection } from "@/lib/db/schema"
import { toast } from "sonner"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}))

const mockLiveTwin = jest.fn()
const updateTwinMock = jest.fn()
const syncCronMock = jest.fn(async (..._args: unknown[]) => ({ invalidExpressions: [] }))

jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: <T,>(query: () => T): T => query(),
}))

jest.mock("@/lib/db/twins", () => ({
  getTwin: (id: string) => mockLiveTwin(id),
  updateTwin: (...args: unknown[]) => updateTwinMock(...args),
}))

jest.mock("@/lib/scheduler/scheduler-db", () => ({
  schedulerDb: {
    getTask: jest.fn(() => null),
  },
}))

jest.mock("@/lib/twin/cron/cron-bridge", () => ({
  CRON_PRESETS: [
    { value: "0 */6 * * *", label: "Every 6 hours" },
    { value: "0 0 * * *", label: "Daily at midnight" },
  ],
  syncTwinCronToScheduler: (...args: unknown[]) => syncCronMock(...args),
}))

// Stub Radix Select with a native <select> for accessibility-friendly testing.
// We bubble aria-label + data-testid up from SelectTrigger onto the rendered
// native <select> so existing test queries (getByTestId, getByLabelText) still
// work without spelunking the radix portal.
jest.mock("@/components/ui/select", () => {
  type Harvest = {
    ariaLabel?: string
    testId?: string
    options: Array<{ value: string; label: string }>
  }
  const collect = (node: React.ReactNode, sink: Harvest): void => {
    React.Children.forEach(node, (child) => {
      if (!React.isValidElement(child)) return
      const props = child.props as {
        children?: React.ReactNode
        value?: string
        "aria-label"?: string
        "data-testid"?: string
      }
      const kind = (child.type as React.ComponentType & { displayName?: string }).displayName
      if (kind === "SelectTriggerStub") {
        if (props["aria-label"]) sink.ariaLabel = props["aria-label"]
        if (props["data-testid"]) sink.testId = props["data-testid"]
      }
      if (kind === "SelectItemStub") {
        sink.options.push({
          value: props.value ?? "",
          label: typeof props.children === "string" ? props.children : "",
        })
        return
      }
      collect(props.children, sink)
    })
  }
  const Trigger: React.FC<
    React.HTMLAttributes<HTMLDivElement> & {
      "aria-label"?: string
      "data-testid"?: string
    }
  > = ({ children }) => <>{children}</>
  ;(Trigger as React.FC & { displayName?: string }).displayName = "SelectTriggerStub"
  const Item: React.FC<{ value: string; children: React.ReactNode }> = ({ children }) => (
    <>{children}</>
  )
  ;(Item as React.FC & { displayName?: string }).displayName = "SelectItemStub"
  const Select: React.FC<{
    value: string
    onValueChange: (v: string) => void
    disabled?: boolean
    children: React.ReactNode
  }> = ({ value, onValueChange, disabled, children }) => {
    const harvest: Harvest = { options: [] }
    collect(children, harvest)
    return (
      <select
        aria-label={harvest.ariaLabel}
        data-testid={harvest.testId}
        value={value}
        disabled={disabled}
        onChange={(e) => onValueChange(e.target.value)}
      >
        <option value="">__placeholder__</option>
        {harvest.options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    )
  }
  return {
    Select,
    SelectTrigger: Trigger,
    SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    SelectValue: () => null,
    SelectItem: Item,
  }
})

import { TwinCronCard } from "./twin-cron-card"

beforeEach(() => {
  jest.clearAllMocks()
  mockLiveTwin.mockImplementation((id: string) => ({ id, createdAt: 1, updatedAt: 2 }))
  updateTwinMock.mockImplementation(async (id: string) => ({ id, createdAt: 1, updatedAt: 3 }))
})

describe("TwinCronCard", () => {
  it("renders the title and toggle", async () => {
    render(<TwinCronCard twinId="twin_alice" />)
    expect(await screen.findByText(/Auto-ingest & auto-distill/i)).toBeInTheDocument()
    expect(screen.getByTestId("twin-cron-enabled")).toBeInTheDocument()
  })

  it("T006 waits for the Twin row before allowing a default-off save", async () => {
    mockLiveTwin.mockReturnValue(undefined)
    render(<TwinCronCard twinId="loading" />)
    expect(screen.getByRole("switch")).toBeDisabled()
    const save = screen.getByRole("button", { name: "Save" })
    expect(save).toBeDisabled()
    await userEvent.click(save)
    expect(updateTwinMock).not.toHaveBeenCalled()
    expect(syncCronMock).not.toHaveBeenCalled()
  })

  it("T033 applies the draft only to the Twin revision that was edited", async () => {
    const { rerender } = render(<TwinCronCard twinId="twin_alice" />)
    await userEvent.click(screen.getByRole("switch"))
    mockLiveTwin.mockReturnValue({ id: "twin_alice", createdAt: 1, updatedAt: 9 })
    rerender(<TwinCronCard twinId="twin_alice" />)
    await userEvent.click(screen.getByRole("button", { name: "Save" }))
    expect(updateTwinMock).toHaveBeenCalledWith(
      "twin_alice",
      { cron: expect.objectContaining({ enabled: true }) },
      { createdAt: 1, updatedAt: 2 }
    )
  })

  it("T006 does not dispatch a pending cron save after switching accounts", async () => {
    updateTwinMock.mockImplementationOnce(async () => {
      activateAccountDatabase("another-twin")
      clearAccountDatabaseSelection()
      return { id: "twin_alice" }
    })
    render(<TwinCronCard twinId="twin_alice" />)
    await userEvent.click(screen.getByRole("button", { name: "Save" }))
    expect(updateTwinMock).toHaveBeenCalledTimes(1)
    expect(syncCronMock).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("T033 surfaces a rejected schedule edit without claiming it was saved", async () => {
    syncCronMock.mockRejectedValueOnce(new Error("Task replaced"))
    render(<TwinCronCard twinId="twin_alice" />)
    await userEvent.click(screen.getByRole("button", { name: "Save" }))
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("T006 clears unsaved schedules when changing twins", async () => {
    const { rerender } = render(<TwinCronCard twinId="twin_alice" />)
    await userEvent.click(screen.getByTestId("twin-cron-enabled"))
    fireEvent.change(screen.getByTestId("twin-cron-ingest"), { target: { value: "0 3 * * *" } })
    rerender(<TwinCronCard twinId="twin_bob" />)
    await userEvent.click(screen.getByRole("button", { name: "Save" }))
    expect(updateTwinMock).toHaveBeenCalledWith(
      "twin_bob",
      {
        cron: expect.objectContaining({ enabled: false, ingestSchedule: "" }),
      },
      { createdAt: 1, updatedAt: 2 }
    )
  })

  it("T006 reports a missing parent without creating detached timers", async () => {
    updateTwinMock.mockResolvedValueOnce(undefined)
    render(<TwinCronCard twinId="missing" />)
    await userEvent.click(screen.getByRole("button", { name: "Save" }))
    expect(syncCronMock).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith("Could not save the task")
  })

  it("saves the cron schedule when Save is clicked", async () => {
    render(<TwinCronCard twinId="twin_alice" />)
    await userEvent.click(screen.getByTestId("twin-cron-enabled"))
    const ingestInput = screen.getByTestId("twin-cron-ingest") as HTMLInputElement
    fireEvent.change(ingestInput, { target: { value: "0 */6 * * *" } })
    await userEvent.click(screen.getByTestId("twin-cron-save"))
    await waitFor(() => {
      expect(updateTwinMock).toHaveBeenCalledTimes(1)
      const [twinId, patch] = updateTwinMock.mock.calls[0]
      expect(twinId).toBe("twin_alice")
      expect(patch.cron.enabled).toBe(true)
      expect(patch.cron.ingestSchedule).toBe("0 */6 * * *")
    })
    expect(syncCronMock).toHaveBeenCalled()
  })

  it("picks a preset and pushes it into the ingest input", async () => {
    render(<TwinCronCard twinId="twin_alice" />)
    // Enable so the dropdown is interactive.
    await userEvent.click(screen.getByTestId("twin-cron-enabled"))
    const presetSelect = (await screen.findByTestId("twin-cron-ingest-preset")) as HTMLSelectElement
    const firstReal = Array.from(presetSelect.options).find((o) => o.value !== "")
    expect(firstReal).toBeDefined()
    await userEvent.selectOptions(presetSelect, firstReal!.value)
    const ingestInput = screen.getByTestId("twin-cron-ingest") as HTMLInputElement
    expect(ingestInput.value).toBe(firstReal!.value)
  })
})

it("stacks cron controls in a narrow card while retaining the wide row", () => {
  render(<TwinCronCard twinId="twin_alice" />)
  for (const field of ["twin-cron-ingest", "twin-cron-distill"]) {
    expect(screen.getByTestId(field).parentElement).toHaveClass(
      "flex-col",
      "@sm/twin-cron:flex-row"
    )
  }
  expect(screen.getByTestId("twin-cron-card")).toHaveClass("@container/twin-cron")
})
