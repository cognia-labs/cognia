/** @jest-environment jsdom */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"

let mockState: { dndUntil: number | null } | undefined = { dndUntil: null }
jest.mock("dexie-react-hooks", () => ({ useLiveQuery: () => mockState }))
jest.mock("@/lib/db/pet", () => ({ getPetState: jest.fn() }))
const startPetDnd = jest.fn()
const endPetDnd = jest.fn()
jest.mock("@/lib/pet/set-dnd", () => ({
  startPetDnd: (ms: number) => startPetDnd(ms),
  endPetDnd: () => endPetDnd(),
}))
const toastSuccess = jest.fn()
const toastError = jest.fn()
jest.mock("sonner", () => ({
  toast: { success: (m: string) => toastSuccess(m), error: (m: string) => toastError(m) },
}))

import { PetDndPane } from "./pet-dnd-pane"

const NOW = Date.parse("2026-12-20T12:00:00.000Z")

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ["queueMicrotask", "nextTick", "setImmediate"] })
  jest.setSystemTime(NOW)
  mockState = { dndUntil: null }
  startPetDnd.mockReset()
  endPetDnd.mockReset()
  toastSuccess.mockReset()
  toastError.mockReset()
})
afterEach(() => jest.useRealTimers())

describe("PetDndPane", () => {
  it("starts a stretch through the shared writer", async () => {
    startPetDnd.mockResolvedValue({ ok: true, dndUntil: NOW + 3_600_000 })
    render(<PetDndPane />)
    fireEvent.click(screen.getByTestId("pet-dnd-preset-hour"))
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(1))
    expect(startPetDnd).toHaveBeenCalledWith(3_600_000)
  })

  it("shows the stored stretch and ends it", async () => {
    mockState = { dndUntil: NOW + 600_000 }
    endPetDnd.mockResolvedValue({ ok: true, dndUntil: null })
    render(<PetDndPane />)
    expect(screen.getByTestId("pet-dnd-active")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "End now" }))
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Do not disturb ended."))
  })

  it("reports a refused length as a failed change", async () => {
    startPetDnd.mockResolvedValue({ ok: false, reason: "invalid-duration" })
    render(<PetDndPane />)
    fireEvent.click(screen.getByTestId("pet-dnd-preset-halfHour"))
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith("Couldn't change do not disturb. Try again.")
    )
  })

  it("waits for the record before offering a write", () => {
    mockState = undefined
    render(<PetDndPane />)
    expect(screen.getByTestId("pet-dnd-preset-hour")).toBeDisabled()
  })
})
