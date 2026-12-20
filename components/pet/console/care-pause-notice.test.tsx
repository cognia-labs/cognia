/** @jest-environment jsdom */
const resumePetCare = jest.fn()
jest.mock("@/lib/pet/care/set-care-pause", () => ({
  resumePetCare: (...args: unknown[]) => resumePetCare(...args),
}))
const toastSuccess = jest.fn()
const toastError = jest.fn()
jest.mock("sonner", () => ({
  toast: { success: (m: string) => toastSuccess(m), error: (m: string) => toastError(m) },
}))

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { createDefaultProfile } from "@/lib/pet/defaults"
import type { PetProfile } from "@cognia/plugin-contract/types/pet/index"
import { PetCarePauseNotice } from "./care-pause-notice"

const NOW = Date.parse("2026-12-04T12:00:00.000Z")
const iso = (ms: number) => new Date(ms).toISOString()

function pausedProfile(from: number, until: number): PetProfile {
  return {
    ...createDefaultProfile("acct", 0),
    carePauses: [{ from: iso(from), until: iso(until) }],
  } as PetProfile
}

describe("PetCarePauseNotice", () => {
  beforeEach(() => {
    jest.useFakeTimers()
    jest.setSystemTime(NOW)
    resumePetCare.mockReset().mockResolvedValue({ ok: true, active: null })
    toastSuccess.mockReset()
    toastError.mockReset()
  })
  afterEach(() => jest.useRealTimers())

  it("renders nothing without an active pause", () => {
    const { container } = render(
      <PetCarePauseNotice profile={createDefaultProfile("acct", 0)} mode="local" />
    )
    expect(container).toBeEmptyDOMElement()
    render(<PetCarePauseNotice profile={pausedProfile(NOW - 2000, NOW - 1000)} mode="local" />)
    expect(screen.queryByTestId("pet-care-pause-notice")).toBeNull()
  })

  it("lets the desktop end an active pause", async () => {
    render(
      <PetCarePauseNotice profile={pausedProfile(NOW - 1000, NOW + 86_400_000)} mode="local" />
    )
    const notice = screen.getByTestId("pet-care-pause-notice")
    expect(notice).toHaveTextContent(`Care is paused until ${iso(NOW + 86_400_000)}`)
    fireEvent.click(screen.getByRole("button", { name: "Resume care now" }))
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Care resumed."))
    expect(resumePetCare).toHaveBeenCalledTimes(1)
  })

  // Dormancy pin (CLAUDE.md rule 7): no `pet_*` RPC carries a pause write, so a
  // paired device shows the pause read-only and says where to end it.
  it("is read-only on a paired device, labelled for the desktop", () => {
    render(
      <PetCarePauseNotice profile={pausedProfile(NOW - 1000, NOW + 86_400_000)} mode="remote" />
    )
    const notice = screen.getByTestId("pet-care-pause-notice")
    expect(notice).toHaveTextContent("You can end the pause in the desktop app.")
    expect(notice).toHaveTextContent("Desktop")
    expect(screen.queryByRole("button")).toBeNull()
  })

  it("disappears on its own when the pause ends", () => {
    render(<PetCarePauseNotice profile={pausedProfile(NOW - 1000, NOW + 5_000)} mode="local" />)
    expect(screen.getByTestId("pet-care-pause-notice")).toBeInTheDocument()
    act(() => {
      jest.advanceTimersByTime(6_000)
    })
    expect(screen.queryByTestId("pet-care-pause-notice")).toBeNull()
  })
})
