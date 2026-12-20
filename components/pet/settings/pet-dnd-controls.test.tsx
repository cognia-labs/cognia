/** @jest-environment jsdom */
const toastSuccess = jest.fn()
const toastError = jest.fn()
jest.mock("sonner", () => ({
  toast: { success: (m: string) => toastSuccess(m), error: (m: string) => toastError(m) },
}))

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { PetDndControls, type PetDndWriteOutcome } from "./pet-dnd-controls"

const NOW = Date.parse("2026-12-20T12:00:00.000Z")
const MINUTE = 60_000
const iso = (ms: number) => new Date(ms).toISOString()

const onStart = jest.fn<Promise<PetDndWriteOutcome>, [number]>()
const onEnd = jest.fn<Promise<PetDndWriteOutcome>, []>()

describe("PetDndControls", () => {
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ["queueMicrotask", "nextTick", "setImmediate"] })
    jest.setSystemTime(NOW)
    onStart.mockReset()
    onEnd.mockReset()
    toastSuccess.mockReset()
    toastError.mockReset()
  })
  afterEach(() => jest.useRealTimers())

  it("starts a preset-length stretch and says until when", async () => {
    onStart.mockResolvedValue({ ok: true, until: NOW + 120 * MINUTE })
    render(<PetDndControls until={null} onStart={onStart} onEnd={onEnd} />)
    expect(screen.queryByTestId("pet-dnd-active")).toBeNull()
    fireEvent.click(screen.getByTestId("pet-dnd-preset-twoHours"))
    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith(expect.stringContaining(iso(NOW + 120 * MINUTE)))
    )
    expect(onStart).toHaveBeenCalledWith(120 * MINUTE)
  })

  it("shows a running stretch and ends it", async () => {
    onEnd.mockResolvedValue({ ok: true, until: null })
    render(<PetDndControls until={NOW + 30 * MINUTE} onStart={onStart} onEnd={onEnd} />)
    expect(screen.getByTestId("pet-dnd-active")).toHaveTextContent(iso(NOW + 30 * MINUTE))
    expect(screen.getByRole("group", { name: "Quiet for a new length from now" })).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "End now" }))
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Do not disturb ended."))
    expect(onEnd).toHaveBeenCalledTimes(1)
  })

  it("reads as off once the stretch runs out on its own", () => {
    render(<PetDndControls until={NOW + MINUTE} onStart={onStart} onEnd={onEnd} />)
    expect(screen.getByTestId("pet-dnd-active")).toBeInTheDocument()
    act(() => {
      jest.advanceTimersByTime(MINUTE + 1_000)
    })
    expect(screen.queryByTestId("pet-dnd-active")).toBeNull()
    expect(screen.getByRole("group", { name: "Quiet for" })).toBeTruthy()
  })

  it("explains a refused and a failed write, and is inert while disabled", async () => {
    onStart.mockResolvedValueOnce({ ok: false, reason: "refused" })
    onStart.mockRejectedValueOnce(new Error("disk"))
    const { rerender } = render(<PetDndControls until={null} onStart={onStart} onEnd={onEnd} />)
    fireEvent.click(screen.getByTestId("pet-dnd-preset-hour"))
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(
        "Your desktop didn't accept that. Open the desktop app and try again."
      )
    )
    fireEvent.click(screen.getByTestId("pet-dnd-preset-hour"))
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith("Couldn't change do not disturb. Try again.")
    )

    rerender(<PetDndControls until={null} onStart={onStart} onEnd={onEnd} disabled />)
    expect(screen.getByTestId("pet-dnd-preset-hour")).toBeDisabled()
  })
})
