import { act, render, screen, fireEvent, waitFor } from "@testing-library/react"

let coreAvailable: boolean | undefined = true
jest.mock("@/hooks/pet/use-active-live2d-model", () => ({
  useCubismCoreAvailable: () => coreAvailable,
}))
jest.mock("@/components/settings/pet/pet-model-manager", () => ({
  PetModelManager: () => <div data-testid="pet-model-manager" />,
}))
jest.mock("@/components/settings/pet/pet-sprite-pack-manager", () => ({
  PetSpritePackManager: () => <div data-testid="pet-sprite-pack-manager" />,
}))
jest.mock("@/components/settings/pet/pet-media-pack-manager", () => ({
  PetMediaPackManager: () => <div data-testid="pet-media-pack-manager" />,
}))

let niaVerified = false
jest.mock("dexie-react-hooks", () => ({ useLiveQuery: () => niaVerified }))
jest.mock("@/lib/db/pet-sprite-packs", () => ({ getPetSpritePack: jest.fn() }))
jest.mock("@/lib/pet/sprite-v2/install", () => ({ installCatalogSprite: jest.fn() }))
import { installCatalogSprite } from "@/lib/pet/sprite-v2/install"
import { PetAppearanceControls } from "./pet-appearance-controls"
import { DEFAULT_PET_SETTINGS, type PetSettings } from "@cognia/plugin-contract/types/pet/index"

beforeEach(() => {
  coreAvailable = true
  niaVerified = false
  jest.mocked(installCatalogSprite).mockReset()
})

describe("PetAppearanceControls", () => {
  it("plays only the authored atlas cells for Luma's working and reading samples", () => {
    render(
      <PetAppearanceControls
        pet={{ ...DEFAULT_PET_SETTINGS, activeSpritePackId: "cognia-luma", motion: "full" }}
        patch={jest.fn()}
      />
    )
    const preview = screen.getByRole("button", { name: "Preview Luma" })
    const scene = () => preview.querySelector<HTMLElement>("[data-pose]")!
    const frames = () => scene().style.getPropertyValue("--frames")
    fireEvent.click(preview)
    fireEvent.click(preview)
    expect(scene()).toHaveAttribute("data-pose", "work")
    expect(scene().style.getPropertyValue("--cycle")).toBe("1285ms")
    expect(frames()).toContain("0.25")
    expect(frames()).not.toContain("0.5 ")
    fireEvent.click(preview)
    expect(scene()).toHaveAttribute("data-pose", "read")
    expect(scene().style.getPropertyValue("--cycle")).toBe("3190ms")
    expect(frames()).toMatch(/,\s*0 [^,]+100%\)$/)
    fireEvent.click(preview)
    expect(scene().style.getPropertyValue("--still-frame")).toBe("-75%")
  })
  it("shows an obsolete saved skin by name and the actual vector fallback", () => {
    render(
      <PetAppearanceControls
        pet={{ ...DEFAULT_PET_SETTINGS, skinId: "retired" as PetSettings["skinId"] }}
        patch={jest.fn()}
      />
    )
    const status = screen.getByTestId("pet-effective-skin")
    expect(status).toHaveTextContent(/retired.*effective skin:\s*vector mascot/i)
    expect(status).not.toHaveTextContent("skin.options.")
  })
  it("keeps the illustrated scene in sync across a full preview cycle without installing", () => {
    const patch = jest.fn()
    render(
      <PetAppearanceControls pet={{ ...DEFAULT_PET_SETTINGS, motion: "reduced" }} patch={patch} />
    )
    const preview = screen.getByRole("button", { name: "Preview Nia" })
    for (const pose of ["wave", "run", "work", "read", "sleep", "wave"]) {
      expect(preview).toHaveAttribute("data-scene", pose)
      expect(preview).toHaveAttribute("data-motion", "reduced")
      expect(preview.querySelector("[data-pose]")).toHaveAttribute("data-pose", pose)
      fireEvent.click(preview)
    }
    expect(patch).not.toHaveBeenCalled()
    expect(installCatalogSprite).not.toHaveBeenCalled()
  })

  it("lets the user try Nia without replacing their current skin until installation succeeds", async () => {
    const patch = jest.fn()
    jest
      .mocked(installCatalogSprite)
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValueOnce({ id: "cognia-nia" } as never)
    const { rerender } = render(<PetAppearanceControls pet={DEFAULT_PET_SETTINGS} patch={patch} />)
    fireEvent.click(screen.getByRole("button", { name: "Preview Nia" }))
    expect(patch).not.toHaveBeenCalled()
    expect(installCatalogSprite).not.toHaveBeenCalled()
    const use = screen.getByRole("button", { name: "Use Nia" })
    fireEvent.click(use)
    expect(use).toBeDisabled()
    await screen.findByRole("alert")
    expect(patch).not.toHaveBeenCalled()
    fireEvent.click(use)
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith({
        skinId: "sprite-v2",
        activeSpritePackId: "cognia-nia",
      })
    )
    niaVerified = true
    rerender(
      <PetAppearanceControls
        pet={{ ...DEFAULT_PET_SETTINGS, skinId: "sprite-v2", activeSpritePackId: "cognia-nia" }}
        patch={patch}
      />
    )
    expect(screen.getByRole("button", { name: "Nia is the default" })).toBeDisabled()
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("selects any bundled profile without writing during preview", async () => {
    const patch = jest.fn()
    jest.mocked(installCatalogSprite).mockResolvedValueOnce({ id: "cognia-luma" } as never)
    render(<PetAppearanceControls pet={DEFAULT_PET_SETTINGS} patch={patch} />)
    fireEvent.click(screen.getByText("Luma"))
    fireEvent.click(screen.getByRole("button", { name: "Preview Luma" }))
    expect(patch).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "Use Luma" }))
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith({ skinId: "sprite-v2", activeSpritePackId: "cognia-luma" })
    )
  })

  it("does not label unrelated or missing same-id artwork as Nia", async () => {
    const patch = jest.fn()
    jest
      .mocked(installCatalogSprite)
      .mockRejectedValueOnce(Object.assign(new Error("collision"), { code: "already-installed" }))
    render(
      <PetAppearanceControls
        pet={{ ...DEFAULT_PET_SETTINGS, skinId: "sprite-v2", activeSpritePackId: "cognia-nia" }}
        patch={patch}
      />
    )
    fireEvent.click(screen.getByRole("button", { name: "Use Nia" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("Another pet")
    expect(patch).not.toHaveBeenCalled()
  })

  it("does not replace a newer choice when installation finishes late", async () => {
    const patch = jest.fn()
    let finish!: () => void
    jest.mocked(installCatalogSprite).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve({ id: "cognia-nia" } as never)
      })
    )
    const { rerender } = render(<PetAppearanceControls pet={DEFAULT_PET_SETTINGS} patch={patch} />)
    fireEvent.click(screen.getByRole("button", { name: "Use Nia" }))
    rerender(
      <PetAppearanceControls
        pet={{ ...DEFAULT_PET_SETTINGS, skinId: "media", activeMediaPackId: "mp_user" }}
        patch={patch}
      />
    )
    await act(async () => finish())
    expect(patch).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: "Use Nia" })).toBeEnabled()
  })

  it("offers the media importer without requiring the Live2D runtime", () => {
    coreAvailable = false
    const patch = jest.fn()
    const { rerender } = render(<PetAppearanceControls pet={DEFAULT_PET_SETTINGS} patch={patch} />)
    fireEvent.click(screen.getByRole("radio", { name: /video|frame animation/i }))
    expect(patch).toHaveBeenCalledWith({ skinId: "media" })
    rerender(
      <PetAppearanceControls pet={{ ...DEFAULT_PET_SETTINGS, skinId: "media" }} patch={patch} />
    )
    expect(screen.getByTestId("pet-media-pack-manager")).toBeVisible()
    expect(screen.queryByText(/runtime isn't ready/i)).toBeNull()
  })
  it("patches motion and skin", () => {
    const patch = jest.fn()
    render(<PetAppearanceControls pet={DEFAULT_PET_SETTINGS} patch={patch} />)
    fireEvent.click(screen.getByRole("radio", { name: /reduced/i }))
    expect(patch).toHaveBeenCalledWith({ motion: "reduced" })
    fireEvent.click(screen.getByRole("radio", { name: /live2d model/i }))
    expect(patch).toHaveBeenCalledWith({ skinId: "live2d" })
  })

  it("does not offer positioning or sizing for a pet inside the app window", () => {
    render(<PetAppearanceControls pet={DEFAULT_PET_SETTINGS} patch={jest.fn()} />)
    expect(screen.queryByRole("radio", { name: /top left/i })).toBeNull()
    expect(screen.queryByRole("slider")).toBeNull()
    expect(screen.queryByText(/in-app pet/i)).toBeNull()
  })

  it("enables gaze following by default and lets the user disable it", () => {
    const patch = jest.fn()
    render(
      <PetAppearanceControls
        pet={{ ...DEFAULT_PET_SETTINGS, gazeFollowing: undefined }}
        patch={patch}
      />
    )
    const gaze = screen.getByRole("switch", { name: /follow pointer/i })
    expect(gaze).toBeChecked()
    fireEvent.click(gaze)
    expect(patch).toHaveBeenCalledWith({ gazeFollowing: false })
  })

  it("keeps low-power mode off by default and lets the user turn it on", () => {
    const patch = jest.fn()
    render(
      <PetAppearanceControls pet={{ ...DEFAULT_PET_SETTINGS, lowPower: undefined }} patch={patch} />
    )
    const lowPower = screen.getByRole("switch", { name: /low-power mode/i })
    expect(lowPower).not.toBeChecked()
    fireEvent.click(lowPower)
    expect(patch).toHaveBeenCalledWith({ lowPower: true })
  })

  it("warns when the live2d skin is selected but the core is missing", () => {
    coreAvailable = false
    render(
      <PetAppearanceControls
        pet={{ ...DEFAULT_PET_SETTINGS, skinId: "live2d" }}
        patch={jest.fn()}
      />
    )
    expect(screen.getByText(/runtime isn't ready/i)).toBeInTheDocument()
  })

  it("prompts to pick a model when live2d is ready but none is active", () => {
    coreAvailable = true
    render(
      <PetAppearanceControls
        pet={{ ...DEFAULT_PET_SETTINGS, skinId: "live2d" }}
        patch={jest.fn()}
      />
    )
    expect(screen.getByText(/pick a model below/i)).toBeInTheDocument()
  })

  it("drops the pick-a-model hint once a model is active", () => {
    coreAvailable = true
    render(
      <PetAppearanceControls
        pet={{ ...DEFAULT_PET_SETTINGS, skinId: "live2d", activeLive2dModelId: "m1" }}
        patch={jest.fn()}
      />
    )
    expect(screen.queryByText(/pick a model below/i)).toBeNull()
  })

  it("mounts the model manager only for the live2d skin", () => {
    const { rerender } = render(
      <PetAppearanceControls pet={DEFAULT_PET_SETTINGS} patch={jest.fn()} />
    )
    expect(screen.queryByTestId("pet-model-manager")).toBeNull()
    rerender(
      <PetAppearanceControls
        pet={{ ...DEFAULT_PET_SETTINGS, skinId: "live2d" }}
        patch={jest.fn()}
      />
    )
    expect(screen.getByTestId("pet-model-manager")).toBeInTheDocument()
  })

  it("offers and mounts the v2 sprite pack manager", () => {
    const pet: PetSettings = { ...DEFAULT_PET_SETTINGS, skinId: "sprite-v2" }
    render(<PetAppearanceControls pet={pet} patch={jest.fn()} />)
    expect(screen.getByRole("radio", { name: /v2|sprite/i })).toBeInTheDocument()
    expect(screen.getByTestId("pet-sprite-pack-manager")).toBeInTheDocument()
  })

  it("reports SVG as the effective skin when media is selected without an active pack (F31)", () => {
    render(
      <PetAppearanceControls
        pet={{ ...DEFAULT_PET_SETTINGS, skinId: "media", activeMediaPackId: undefined }}
        patch={jest.fn()}
      />
    )
    const status = screen.getByTestId("pet-effective-skin")
    expect(status).toHaveTextContent(/effective skin:\s*vector mascot/i)
  })
})

it("keeps Nia available for selection if saving the default fails", async () => {
  jest.mocked(installCatalogSprite).mockResolvedValueOnce({ id: "cognia-nia" } as never)
  const patch = jest.fn().mockRejectedValue(new Error("quota"))
  render(<PetAppearanceControls pet={DEFAULT_PET_SETTINGS} patch={patch} />)
  fireEvent.click(screen.getByRole("button", { name: "Use Nia" }))
  expect(await screen.findByRole("alert")).toHaveTextContent(/Nia is installed/i)
  expect(screen.getByRole("button", { name: "Use Nia" })).toBeEnabled()
})
