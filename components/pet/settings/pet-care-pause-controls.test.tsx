/** @jest-environment jsdom */
const pausePetCare = jest.fn()
const resumePetCare = jest.fn()
jest.mock("@/lib/pet/care/set-care-pause", () => ({
  pausePetCare: (...args: unknown[]) => pausePetCare(...args),
  resumePetCare: (...args: unknown[]) => resumePetCare(...args),
}))
const toastSuccess = jest.fn()
const toastError = jest.fn()
jest.mock("sonner", () => ({
  toast: { success: (m: string) => toastSuccess(m), error: (m: string) => toastError(m) },
}))

import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { createDefaultProfile } from "@/lib/pet/defaults"
import type { PetProfile } from "@cognia/plugin-contract/types/pet/index"
import { carePauseUntilForDate, PetCarePauseControls } from "./pet-care-pause-controls"

const NOW = Date.parse("2026-12-04T12:00:00.000Z")
const DAY = 86_400_000
const iso = (ms: number) => new Date(ms).toISOString()

describe("PetCarePauseControls", () => {
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ["queueMicrotask", "nextTick", "setImmediate"] })
    jest.setSystemTime(NOW)
    pausePetCare.mockReset()
    resumePetCare.mockReset()
    toastSuccess.mockReset()
    toastError.mockReset()
  })
  afterEach(() => jest.useRealTimers())

  it("starts a preset-length pause from now", async () => {
    pausePetCare.mockResolvedValue({
      ok: true,
      active: { from: iso(NOW), until: iso(NOW + 3 * DAY) },
    })
    render(<PetCarePauseControls profile={createDefaultProfile("acct", 0)} />)
    fireEvent.click(screen.getByTestId("pet-care-pause-preset-threeDays"))
    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith(`Care paused until ${iso(NOW + 3 * DAY)}.`)
    )
    expect(pausePetCare).toHaveBeenCalledWith(NOW + 3 * DAY)
  })

  it("pauses through the end of a picked date", async () => {
    pausePetCare.mockResolvedValue({ ok: true, active: null })
    render(<PetCarePauseControls profile={createDefaultProfile("acct", 0)} />)
    fireEvent.change(screen.getByLabelText("Pause through a date"), {
      target: { value: "2026-12-10" },
    })
    fireEvent.click(screen.getByRole("button", { name: "Pause" }))
    await waitFor(() => expect(pausePetCare).toHaveBeenCalledTimes(1))
    expect(pausePetCare).toHaveBeenCalledWith(carePauseUntilForDate("2026-12-10"))
    const end = new Date(carePauseUntilForDate("2026-12-10")!)
    expect([end.getFullYear(), end.getMonth(), end.getDate(), end.getHours()]).toEqual([
      2026, 11, 11, 0,
    ])
  })

  it("shows an active pause and ends it", async () => {
    resumePetCare.mockResolvedValue({ ok: true, active: null })
    const profile = {
      ...createDefaultProfile("acct", 0),
      carePauses: [{ from: iso(NOW - DAY), until: iso(NOW + DAY) }],
    } as PetProfile
    render(<PetCarePauseControls profile={profile} />)
    expect(screen.getByTestId("pet-care-pause-active")).toHaveTextContent(
      `Paused until ${iso(NOW + DAY)}`
    )
    expect(screen.getByRole("button", { name: "Change end" })).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Resume now" }))
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Care resumed."))
  })

  it("explains a refused end and a missing pet", async () => {
    pausePetCare.mockResolvedValueOnce({ ok: false, reason: "invalid-until" })
    pausePetCare.mockResolvedValueOnce({ ok: false, reason: "no-profile" })
    render(<PetCarePauseControls profile={createDefaultProfile("acct", 0)} />)
    fireEvent.click(screen.getByTestId("pet-care-pause-preset-day"))
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith("Pick an end within the next 90 days.")
    )
    fireEvent.click(screen.getByTestId("pet-care-pause-preset-day"))
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith("Your pet isn't here yet. Hatch it first.")
    )
  })

  it("disables every control until the pet exists", () => {
    render(<PetCarePauseControls profile={undefined} />)
    expect(screen.getByTestId("pet-care-pause-preset-week")).toBeDisabled()
    expect(screen.getByLabelText("Pause through a date")).toBeDisabled()
  })
})
