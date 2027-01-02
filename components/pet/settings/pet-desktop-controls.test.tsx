import { render, screen, fireEvent, waitFor } from "@testing-library/react"

const openPetWindow = jest.fn().mockResolvedValue(true)
const destroyPetWindow = jest.fn().mockResolvedValue(true)
const setPetClickThrough = jest.fn().mockResolvedValue(true)
jest.mock("@/lib/tauri/pet-window", () => ({
  openPetWindow: (...a: unknown[]) => openPetWindow(...a),
  destroyPetWindow: () => destroyPetWindow(),
  setPetClickThrough: (v: boolean) => setPetClickThrough(v),
}))

// The summon path owns geometry, the master switch and persistence; its own
// suite (`lib/pet/commands.test.ts`) pins those. Here it only has to be THE
// path the switch takes.
const openDesktopPetWindow = jest.fn().mockResolvedValue(true)
const resetDesktopPetPosition = jest.fn().mockResolvedValue(true)
jest.mock("@/lib/pet/commands", () => ({
  openDesktopPetWindow: () => openDesktopPetWindow(),
  resetDesktopPetPosition: () => resetDesktopPetPosition(),
}))

const toastSuccess = jest.fn()
const toastError = jest.fn()
jest.mock("sonner", () => ({
  toast: { success: (m: string) => toastSuccess(m), error: (m: string) => toastError(m) },
}))

// The cross-window writer, reduced to its contract: each nested patch is
// computed against the latest persisted desktop record (`persistedDesktop`
// stands in for Dexie) and the merged record is what gets written.
let persistedDesktop: Record<string, unknown> = {}
const desktopWrites: Record<string, unknown>[] = []
jest.mock("@/lib/pet/settings-sync", () => ({
  updateDesktopPetSettings: async (
    patch: (latest: Record<string, unknown>) => Record<string, unknown>
  ) => {
    persistedDesktop = { ...persistedDesktop, ...patch(persistedDesktop) }
    desktopWrites.push(persistedDesktop)
    return persistedDesktop
  },
}))

let mockLinux = false
jest.mock("@/lib/platform/os", () => ({
  ...jest.requireActual("@/lib/platform/os"),
  isLinuxOs: () => mockLinux,
}))

import { PetDesktopControls } from "./pet-desktop-controls"
import {
  DEFAULT_PET_DESKTOP_OVERLAY,
  DEFAULT_PET_SETTINGS,
  type PetSettings,
} from "@cognia/plugin-contract/types/pet/index"

beforeEach(() => {
  openPetWindow.mockClear()
  openDesktopPetWindow.mockClear()
  destroyPetWindow.mockClear()
  setPetClickThrough.mockClear()
  resetDesktopPetPosition.mockReset().mockResolvedValue(true)
  toastSuccess.mockClear()
  toastError.mockClear()
  persistedDesktop = {}
  desktopWrites.length = 0
  mockLinux = false
})

/** Props AND the persisted record start from the same desktop settings. */
const withDesktop = (desktopPet: PetSettings["desktopPet"]): PetSettings => {
  persistedDesktop = { ...(desktopPet as unknown as Record<string, unknown>) }
  return { ...DEFAULT_PET_SETTINGS, desktopPet }
}

describe("PetDesktopControls", () => {
  it("shows the same default size as the native window for a legacy record", () => {
    render(
      <PetDesktopControls
        pet={withDesktop({ enabled: true, clickThrough: false } as PetSettings["desktopPet"])}
        patch={jest.fn()}
      />
    )
    expect(screen.getAllByRole("slider")[0]).toHaveAttribute("aria-valuenow", "256")
    expect(desktopWrites).toHaveLength(0)
  })

  it("uses a larger default without replacing an existing saved size", () => {
    expect(DEFAULT_PET_DESKTOP_OVERLAY.size).toBe(256)
    render(
      <PetDesktopControls
        pet={withDesktop({ enabled: true, clickThrough: false, size: 128, position: null })}
        patch={jest.fn()}
      />
    )
    expect(screen.getAllByRole("slider")[0]).toHaveAttribute("aria-valuenow", "128")
    expect(screen.getAllByRole("slider")[0]).toHaveAttribute("aria-valuemax", "512")
    expect(desktopWrites).toHaveLength(0)
  })
  it("links to the shortcuts settings section to configure the toggle hotkey", () => {
    render(<PetDesktopControls pet={DEFAULT_PET_SETTINGS} patch={jest.fn()} />)
    const link = screen.getByRole("link", { name: /configure a global hotkey/i })
    expect(link).toHaveAttribute("href", "/settings?section=shortcuts")
  })

  it("enabling summons through the single summon path, not a second opener", () => {
    const patch = jest.fn()
    render(
      <PetDesktopControls
        pet={withDesktop({ enabled: false, clickThrough: false, size: 128, position: null })}
        patch={patch}
      />
    )
    fireEvent.click(document.getElementById("pet-desktop-enabled") as HTMLButtonElement)
    expect(openDesktopPetWindow).toHaveBeenCalledTimes(1)
    // A second persist here would race the summon's own ordered writes.
    expect(patch).not.toHaveBeenCalled()
    expect(desktopWrites).toHaveLength(0)
    expect(openPetWindow).not.toHaveBeenCalled()
  })

  it("says which pet the desktop size slider sizes", () => {
    render(
      <PetDesktopControls
        pet={withDesktop({ enabled: true, clickThrough: false, size: 128, position: null })}
        patch={jest.fn()}
      />
    )
    expect(screen.getByText(/independent desktop window/i)).toBeInTheDocument()
  })

  it("disabling destroys the overlay window and records the intent", () => {
    render(
      <PetDesktopControls
        pet={withDesktop({ enabled: true, clickThrough: false, size: 128, position: null })}
        patch={jest.fn()}
      />
    )
    fireEvent.click(document.getElementById("pet-desktop-enabled") as HTMLButtonElement)
    expect(destroyPetWindow).toHaveBeenCalledTimes(1)
    expect(desktopWrites.at(-1)).toEqual(expect.objectContaining({ enabled: false }))
  })

  it("click-through toggles the OS flag and records it", () => {
    render(
      <PetDesktopControls
        pet={withDesktop({ enabled: true, clickThrough: false, size: 128, position: null })}
        patch={jest.fn()}
      />
    )
    fireEvent.click(document.getElementById("pet-desktop-clickthrough") as HTMLButtonElement)
    expect(setPetClickThrough).toHaveBeenCalledWith(true)
    expect(desktopWrites.at(-1)).toEqual(expect.objectContaining({ clickThrough: true }))
  })

  it("never reverts a position the overlay saved after this panel rendered", () => {
    render(
      <PetDesktopControls
        pet={withDesktop({ enabled: true, clickThrough: false, size: 128, position: null })}
        patch={jest.fn()}
      />
    )
    // The overlay persisted its resting spot from its own window meanwhile.
    persistedDesktop = { ...persistedDesktop, position: { x: 640, y: 900 } }
    fireEvent.click(document.getElementById("pet-desktop-clickthrough") as HTMLButtonElement)
    expect(desktopWrites.at(-1)).toEqual(
      expect.objectContaining({ clickThrough: true, position: { x: 640, y: 900 } })
    )
  })

  it("edits the overlay size on the fresh record", () => {
    render(
      <PetDesktopControls
        pet={withDesktop({ enabled: true, clickThrough: false, size: 128, position: null })}
        patch={jest.fn()}
      />
    )
    // A keyboard step commits at once (Radix fires change + commit).
    fireEvent.keyDown(screen.getAllByRole("slider")[0], { key: "ArrowRight" })
    expect(desktopWrites.at(-1)).toEqual(expect.objectContaining({ size: 144 }))
  })

  it("shows the size while dragging but persists only on release", () => {
    render(
      <PetDesktopControls
        pet={withDesktop({ enabled: true, clickThrough: false, size: 128, position: null })}
        patch={jest.fn()}
      />
    )
    const slider = screen.getAllByRole("slider")[0]
    // Pointer drags fire change per step and commit once on pointer-up; the
    // label follows the draft immediately.
    fireEvent.keyDown(slider, { key: "End" })
    expect(screen.getByText(/512px/)).toBeInTheDocument()
    expect(desktopWrites).toHaveLength(1)
    expect(desktopWrites[0]).toEqual(expect.objectContaining({ size: 512 }))
  })

  it("hides the figure under full-screen apps by default and saves the choice", () => {
    render(
      <PetDesktopControls
        pet={withDesktop({ enabled: true, clickThrough: false, size: 128, position: null })}
        patch={jest.fn()}
      />
    )
    const toggle = screen.getByRole("switch", { name: "Show over full-screen apps" })
    expect(toggle).not.toBeChecked()
    expect(toggle).toBeEnabled()
    fireEvent.click(toggle)
    expect(desktopWrites.at(-1)).toEqual(expect.objectContaining({ showOverFullscreen: true }))
  })

  it("marks the full-screen switch unavailable on Linux, where the figure stays over everything", () => {
    mockLinux = true
    render(<PetDesktopControls pet={DEFAULT_PET_SETTINGS} patch={jest.fn()} />)
    const toggle = screen.getByRole("switch", { name: "Show over full-screen apps" })
    expect(toggle).toBeChecked()
    expect(toggle).toBeDisabled()
    expect(screen.getByTestId("pet-desktop-over-fullscreen-description")).toHaveTextContent(
      "Linux can't tell when an app is full screen"
    )
  })

  it("sends the figure back to its default spot and says so", async () => {
    render(<PetDesktopControls pet={DEFAULT_PET_SETTINGS} patch={jest.fn()} />)
    fireEvent.click(screen.getByRole("button", { name: /reset position/i }))
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(1))
    expect(resetDesktopPetPosition).toHaveBeenCalledTimes(1)
  })

  it("reports a failed position reset", async () => {
    resetDesktopPetPosition.mockRejectedValueOnce(new Error("no window"))
    render(<PetDesktopControls pet={DEFAULT_PET_SETTINGS} patch={jest.fn()} />)
    fireEvent.click(screen.getByRole("button", { name: /reset position/i }))
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))
    expect(screen.getByRole("button", { name: /reset position/i })).toBeEnabled()
  })

  it("reports a refused native reset instead of declaring success", async () => {
    resetDesktopPetPosition.mockResolvedValueOnce(false)
    render(<PetDesktopControls pet={DEFAULT_PET_SETTINGS} patch={jest.fn()} />)
    fireEvent.click(screen.getByRole("button", { name: /reset position/i }))
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))
    expect(toastSuccess).not.toHaveBeenCalled()
  })
})
