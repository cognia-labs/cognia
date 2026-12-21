import { fireEvent, render, screen } from "@testing-library/react"

const patchPetCardSettings = jest.fn(async (_patch: unknown) => undefined)
jest.mock("@/lib/pet/card/window", () => {
  const { DEFAULT_PET_CARD } = jest.requireActual("@cognia/plugin-contract/types/pet/index")
  return {
    petCardSettingsOf: (settings: { card?: object }) => ({ ...DEFAULT_PET_CARD, ...settings.card }),
    patchPetCardSettings: (patch: unknown) => patchPetCardSettings(patch),
  }
})
const setPetCardPinned = jest.fn(async (_pinned: boolean) => true)
jest.mock("@/lib/tauri/pet-card-window", () => ({
  setPetCardPinned: (pinned: boolean) => setPetCardPinned(pinned),
}))
jest.mock("@/lib/tauri/os", () => ({ isMacPlatform: () => false }))
let mockBindings: Record<string, string> = {}
jest.mock("@/lib/shortcuts/registry", () => ({
  useShortcutStore: (select: (state: { bindings: Record<string, string> }) => unknown) =>
    select({ bindings: mockBindings }),
}))

import {
  DEFAULT_PET_CARD,
  DEFAULT_PET_SETTINGS,
  type PetSettings,
} from "@cognia/plugin-contract/types/pet/index"
import { PetCardControls } from "./pet-card-controls"

const withCard = (card: Partial<PetSettings["card"]> = {}): PetSettings => ({
  ...DEFAULT_PET_SETTINGS,
  card: { ...DEFAULT_PET_CARD, ...card },
})

beforeEach(() => {
  patchPetCardSettings.mockClear()
  setPetCardPinned.mockClear()
  mockBindings = {}
})

describe("PetCardControls", () => {
  it("pins the card, saving the choice and applying it to an open card", () => {
    render(<PetCardControls pet={withCard()} />)
    const toggle = screen.getByRole("switch", { name: "Keep the card on top" })
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    expect(patchPetCardSettings).toHaveBeenCalledWith({ pinned: true })
    expect(setPetCardPinned).toHaveBeenCalledWith(true)
  })

  it("shows a pinned card as pinned, a record without a card as unpinned", () => {
    const { rerender } = render(<PetCardControls pet={withCard({ pinned: true })} />)
    expect(screen.getByRole("switch", { name: "Keep the card on top" })).toBeChecked()
    rerender(<PetCardControls pet={DEFAULT_PET_SETTINGS} />)
    expect(screen.getByRole("switch", { name: "Keep the card on top" })).not.toBeChecked()
  })

  it("says the shortcut is not set and leads to Shortcuts to set it", () => {
    render(<PetCardControls pet={withCard()} />)
    expect(screen.getByTestId("pet-card-shortcut")).toHaveTextContent("Not set")
    expect(screen.getByRole("link", { name: /Set in Shortcuts/ })).toHaveAttribute(
      "href",
      "/settings?section=shortcuts"
    )
  })

  it("shows the bound chord and leads to Shortcuts to change it", () => {
    mockBindings = { "pet.toggle-card": "Ctrl+Alt+Space" }
    render(<PetCardControls pet={withCard()} />)
    expect(screen.getByTestId("pet-card-shortcut").textContent).not.toBe("Not set")
    expect(screen.getByRole("link", { name: /Change in Shortcuts/ })).toBeInTheDocument()
  })
})
