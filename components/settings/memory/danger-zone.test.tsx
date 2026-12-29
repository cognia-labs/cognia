/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"

import { MemoryDangerZone, clearCommandFor } from "./danger-zone"

const mockManageMemory = jest.fn()
const mockListTargets = jest.fn()
jest.mock("@/lib/memory/control-plane/clear-targets", () => ({
  listClearTargets: (...args: unknown[]) => mockListTargets(...args),
}))

jest.mock("@/lib/memory/control-plane/manage", () => ({
  manageMemory: (...args: unknown[]) => mockManageMemory(...args),
}))

// Set to model a paired device: the routed door hands the clear to the host.
let mockQueued = false
jest.mock("@/lib/memory/control-plane/routed-manage", () => {
  const actual = jest.requireActual("@/lib/memory/control-plane/routed-manage")
  return {
    ...actual,
    runMemoryCommand: (...args: unknown[]) =>
      mockQueued
        ? Promise.resolve({ ok: true, queued: true })
        : actual.runMemoryCommand(...(args as [never])),
  }
})

const mockToastSuccess = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => mockToastSuccess(...args),
    error: jest.fn(),
  },
}))

jest.mock("@/components/chat/motion/motion-reveal", () => ({
  MotionCollapse: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
    open ? <div>{children}</div> : null,
}))

describe("clearCommandFor", () => {
  it("maps every destructive scope to the database query contract", () => {
    expect(clearCommandFor("all")).toEqual({ kind: "clear" })
    expect(clearCommandFor("invalidated")).toEqual({
      kind: "clear",
      query: { status: "invalidated" },
    })
    for (const scope of ["global", "workspace", "character"] as const) {
      expect(clearCommandFor(scope)).toEqual({ kind: "clear", query: { scope } })
    }
    expect(clearCommandFor("history")).toEqual({ kind: "clear-history" })
  })
})

/** The dialog's button; the one that opened it carries the same name. */
const confirmButton = async () =>
  within(await screen.findByRole("alertdialog")).getByRole("button", { name: /clear memories/i })

describe("MemoryDangerZone", () => {
  beforeEach(() => {
    mockManageMemory.mockReset()
    mockManageMemory.mockResolvedValue({ ok: true, clearedCount: 4 })
    mockListTargets.mockReset()
    mockListTargets.mockResolvedValue([{ id: "a" }, { id: "b" }])
  })

  it("says how much would go before anything is deleted", async () => {
    render(<MemoryDangerZone defaultOpen />)
    fireEvent.click(screen.getByRole("button", { name: /clear memories/i }))
    expect(await screen.findByText(/This deletes 2 items\./)).toBeInTheDocument()
    expect(mockListTargets).toHaveBeenCalledWith({ kind: "clear" })
    expect(mockManageMemory).not.toHaveBeenCalled()
  })

  it("still lets the user clear when the count cannot be read", async () => {
    mockListTargets.mockRejectedValue(new Error("closed"))
    render(<MemoryDangerZone defaultOpen />)
    fireEvent.click(screen.getByRole("button", { name: /clear memories/i }))
    expect(await screen.findByText(/Permanently delete every stored memory/)).toBeInTheDocument()
    expect(screen.queryByText(/This deletes/)).not.toBeInTheDocument()
  })

  it("stays collapsed until the user expands it", () => {
    render(<MemoryDangerZone />)
    const toggle = screen.getByRole("button", { name: /danger zone/i })

    expect(toggle).toHaveAttribute("aria-expanded", "false")
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByRole("link", { name: /back up first/i })).toHaveAttribute(
      "href",
      "/settings?section=data"
    )
  })

  it("requires confirmation before clearing all memories", async () => {
    render(<MemoryDangerZone defaultOpen />)
    fireEvent.click(screen.getByRole("button", { name: /clear memories/i }))
    fireEvent.click(await confirmButton())

    await waitFor(() => expect(mockManageMemory).toHaveBeenCalledWith({ kind: "clear" }))
  })

  it("tells a paired device its clear went to the host", async () => {
    mockQueued = true
    try {
      render(<MemoryDangerZone defaultOpen />)
      fireEvent.click(screen.getByRole("button", { name: /clear memories/i }))
      fireEvent.click(await confirmButton())
      await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledWith("Clear sent to the host."))
      expect(mockManageMemory).not.toHaveBeenCalled()
    } finally {
      mockQueued = false
    }
  })
})
