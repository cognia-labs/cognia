/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { render, screen } from "@testing-library/react"
import { DEFAULT_PET_PUSH, DEFAULT_PET_SETTINGS } from "@cognia/plugin-contract/types/pet/index"
import { PetPushesSummary } from "./pet-pushes-summary"

let mockPet: unknown
jest.mock("@/lib/pet/settings", () => ({
  usePetSettingsView: (select: (s: unknown) => unknown) => select({ petSettings: mockPet }),
}))
let mockDnd: number | null = null
jest.mock("@/lib/db/pet", () => ({ getPetState: async () => ({ dndUntil: mockDnd }) }))

const show = (pet: unknown) => {
  mockPet = pet
  return render(<PetPushesSummary />).container
}

it("names what the pet says, and when only reminders come", () => {
  expect(show(undefined)).toHaveTextContent(
    "Greetings, Interest briefs, and Schedule reminders" +
      "Only reminders come between 23:00 and 08:00."
  )
})

it("says that nothing comes while the pet, or all of it, is off", () => {
  expect(show({ ...DEFAULT_PET_SETTINGS, enabled: false })).toHaveTextContent("The pet is off")
  const push = { ...DEFAULT_PET_PUSH, greeting: false, brief: false, reminder: false }
  expect(show({ ...DEFAULT_PET_SETTINGS, push })).toHaveTextContent(/^It says nothing by itself.$/)
})

it("says that do not disturb holds them all", async () => {
  mockDnd = Date.now() + 60_000
  show({ ...DEFAULT_PET_SETTINGS, push: { ...DEFAULT_PET_PUSH, brief: false } })
  expect(await screen.findByText(/Do not disturb is on/)).toBeInTheDocument()
  expect(screen.queryByText(/Only reminders/)).not.toBeInTheDocument()
})
