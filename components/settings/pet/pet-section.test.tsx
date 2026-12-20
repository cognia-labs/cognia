import { fireEvent, render, screen } from "@testing-library/react"
import type { PetSettingsMode } from "@/lib/pet/settings-mode"

let mockParams = new URLSearchParams()
const replace = jest.fn()
jest.mock("next/navigation", () => ({
  useSearchParams: () => mockParams,
  usePathname: () => "/settings",
  useRouter: () => ({ replace }),
}))

let mockMode: PetSettingsMode = { mode: "local" }
jest.mock("@/hooks/pet/use-pet-settings-mode", () => ({ usePetSettingsMode: () => mockMode }))

let mockEnabled = true
jest.mock("@/lib/pet/settings", () => ({
  usePetSettingsView: (select: (s: unknown) => unknown) =>
    select({ petSettings: { enabled: mockEnabled, motion: "auto" } }),
}))
const openDesktopPetWindow = jest.fn()
jest.mock("@/lib/pet/commands", () => ({ openDesktopPetWindow: () => openDesktopPetWindow() }))
const destroyPetWindow = jest.fn()
jest.mock("@/lib/tauri/pet-window", () => ({ destroyPetWindow: () => destroyPetWindow() }))
const writes: Record<string, unknown>[] = []
jest.mock("@/lib/pet/settings-sync", () => ({
  updatePetSettings: async (
    patch: (latest: Record<string, unknown>) => Record<string, unknown>
  ) => {
    writes.push(patch({ enabled: true, motion: "auto", desktopPet: { enabled: true, size: 200 } }))
  },
}))

jest.mock("./pet-pane", () => ({ PetPane: () => <div data-testid="stub-pet" /> }))
jest.mock("./pet-appearance-pane", () => ({
  PetAppearancePane: () => <div data-testid="stub-appearance" />,
}))
jest.mock("./pet-windows-pane", () => ({
  PetWindowsPane: () => <div data-testid="stub-windows" />,
}))
jest.mock("./pet-dnd-pane", () => ({ PetDndPane: () => <div data-testid="stub-dnd" /> }))
jest.mock("./pet-remote-pane", () => ({ PetRemotePane: () => <div data-testid="stub-remote" /> }))

import DefaultPetSection, { PetSection } from "./pet-section"

beforeEach(() => {
  mockParams = new URLSearchParams()
  mockMode = { mode: "local" }
  mockEnabled = true
  replace.mockClear()
  openDesktopPetWindow.mockClear()
  destroyPetWindow.mockClear()
  writes.length = 0
})

describe("PetSection", () => {
  it("opens on the pet itself in the desktop main window", () => {
    render(<PetSection />)
    expect(screen.getByTestId("settings-pet-section")).toHaveAttribute("data-mode", "local")
    expect(screen.getByTestId("pet-pane-body")).toHaveAttribute("data-pane", "pet")
    expect(screen.getByTestId("stub-pet")).toBeInTheDocument()
  })

  it("lists the pet first in the pane rail", () => {
    mockParams = new URLSearchParams("section=pet")
    render(<PetSection />)
    expect(screen.getByTestId("pet-nav-item-pet")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("pet-nav-item-appearance"))
    expect(replace).toHaveBeenCalledWith("/settings?section=pet&petPane=appearance", {
      scroll: false,
    })
  })

  it("opens the pane a link names, and falls back on an unknown one", () => {
    mockParams = new URLSearchParams("section=pet&petPane=dnd")
    const { unmount } = render(<PetSection />)
    expect(screen.getByTestId("stub-dnd")).toBeInTheDocument()
    unmount()
    mockParams = new URLSearchParams("section=pet&petPane=shop")
    render(<PetSection />)
    expect(screen.getByTestId("stub-pet")).toBeInTheDocument()
  })

  it("writes the picked pane into the URL, keeping the section param", () => {
    mockParams = new URLSearchParams("section=pet")
    render(<PetSection />)
    fireEvent.click(screen.getByTestId("pet-nav-item-windows"))
    expect(replace).toHaveBeenCalledWith("/settings?section=pet&petPane=windows", {
      scroll: false,
    })
  })

  it("turns the pet off with its figure, and back on through the summon path", () => {
    render(<PetSection />)
    const toggle = screen.getByRole("switch", { name: /enable pet/i })
    expect(toggle).toBeChecked()
    fireEvent.click(toggle)
    expect(destroyPetWindow).toHaveBeenCalledTimes(1)
    expect(writes.at(-1)).toMatchObject({ enabled: false, desktopPet: { enabled: false } })
    expect(openDesktopPetWindow).not.toHaveBeenCalled()
  })

  it("summons the figure when the switch turns the pet on", () => {
    mockEnabled = false
    render(<PetSection />)
    fireEvent.click(screen.getByRole("switch", { name: /enable pet/i }))
    expect(openDesktopPetWindow).toHaveBeenCalledTimes(1)
    expect(writes).toHaveLength(0)
  })

  it("shows the paired desktop's pet on a companion, without the local switch", () => {
    mockMode = { mode: "remote" }
    render(<PetSection />)
    expect(screen.getByTestId("stub-remote")).toBeInTheDocument()
    expect(screen.queryByRole("switch", { name: /enable pet/i })).toBeNull()
    expect(screen.queryByTestId("pet-pane-body")).toBeNull()
  })

  it.each([
    ["unpaired", /pair with your desktop/i],
    ["host-without-feature", /update your desktop/i],
    ["host-pending", /connecting to your desktop/i],
    ["secondary-window", /open the main window/i],
  ] as const)("names the remedy for %s", (reason, title) => {
    mockMode = { mode: "unavailable", reason }
    render(<PetSection />)
    expect(screen.getByTestId("pet-settings-unavailable")).toHaveAttribute("data-reason", reason)
    expect(screen.getByText(title)).toBeInTheDocument()
    const pair = screen.queryByRole("link", { name: /pair a desktop/i })
    if (reason === "unpaired") expect(pair).toHaveAttribute("href", "/pair")
    else expect(pair).toBeNull()
  })

  it("is the default export too, which the pet's settings section loads", () => {
    // `components/pet/module.ui.ts` (ADR-0250 §14).
    expect(DefaultPetSection).toBe(PetSection)
  })
})
