/** @jest-environment jsdom */
const startPetFocus = jest.fn()
const endPetFocus = jest.fn()
jest.mock("@/lib/pet/focus/set-focus", () => ({
  startPetFocus: (...args: unknown[]) => startPetFocus(...args),
  endPetFocus: (...args: unknown[]) => endPetFocus(...args),
}))
const toastSuccess = jest.fn()
const toastError = jest.fn()
jest.mock("sonner", () => ({
  toast: { success: (m: string) => toastSuccess(m), error: (m: string) => toastError(m) },
}))

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { createDefaultProfile } from "@/lib/pet/defaults"
import type { PetProfile } from "@cognia/plugin-contract/types/pet/index"
import { PetFocusControls } from "./pet-focus-controls"

const NOW = Date.parse("2026-12-04T12:00:00.000Z")
const MINUTE = 60_000
const iso = (ms: number) => new Date(ms).toISOString()
const focusingUntil = (ms: number) =>
  ({ ...createDefaultProfile("acct", 0), focusUntil: iso(ms) }) as PetProfile

describe("PetFocusControls", () => {
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ["queueMicrotask", "nextTick", "setImmediate"] })
    jest.setSystemTime(NOW)
    startPetFocus.mockReset()
    endPetFocus.mockReset()
    toastSuccess.mockReset()
    toastError.mockReset()
  })
  afterEach(() => jest.useRealTimers())

  it("starts a preset-length session", async () => {
    startPetFocus.mockResolvedValue({ ok: true, focusUntil: NOW + 120 * MINUTE })
    render(<PetFocusControls profile={createDefaultProfile("acct", 0)} />)
    expect(screen.queryByTestId("pet-focus-active")).toBeNull()
    fireEvent.click(screen.getByTestId("pet-focus-preset-twoHours"))
    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith(`Focusing until ${iso(NOW + 120 * MINUTE)}.`)
    )
    expect(startPetFocus).toHaveBeenCalledWith(120 * MINUTE)
  })

  it("shows a running session and ends it", async () => {
    endPetFocus.mockResolvedValue({ ok: true, focusUntil: null })
    render(<PetFocusControls profile={focusingUntil(NOW + 30 * MINUTE)} />)
    expect(screen.getByTestId("pet-focus-active")).toHaveTextContent(
      `Focusing until ${iso(NOW + 30 * MINUTE)}`
    )
    expect(screen.getByRole("group", { name: "Focus for a new length from now" })).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "End now" }))
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Focus ended."))
  })

  it("reads as idle once the session ends on its own", () => {
    render(<PetFocusControls profile={focusingUntil(NOW + MINUTE)} />)
    expect(screen.getByTestId("pet-focus-active")).toBeInTheDocument()
    act(() => {
      jest.advanceTimersByTime(MINUTE + 1_000)
    })
    expect(screen.queryByTestId("pet-focus-active")).toBeNull()
  })

  it("explains a missing pet and a failed write, and is inert without a profile", async () => {
    startPetFocus.mockResolvedValueOnce({ ok: false, reason: "no-profile" })
    startPetFocus.mockRejectedValueOnce(new Error("disk"))
    const { rerender } = render(<PetFocusControls profile={createDefaultProfile("acct", 0)} />)
    fireEvent.click(screen.getByTestId("pet-focus-preset-hour"))
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith("Your pet isn't here yet. Hatch it first.")
    )
    fireEvent.click(screen.getByTestId("pet-focus-preset-hour"))
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith("Couldn't change focus. Try again.")
    )

    rerender(<PetFocusControls profile={undefined} />)
    expect(screen.getByTestId("pet-focus-preset-hour")).toBeDisabled()
  })
})
