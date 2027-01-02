/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react"
import { generateBones } from "@/lib/pet/bones/generate"
import type {
  PetAssetDiagnostic,
  PetSettings,
  PetSkinSelection,
} from "@cognia/plugin-contract/types/pet/index"

let mockPet: PetSettings = { enabled: true, motion: "auto", skinId: "svg" }
jest.mock("@/lib/pet/settings", () => ({
  usePetSettingsView: (select: (s: unknown) => unknown) =>
    select({ installUuid: "install-1", petSettings: mockPet }),
}))
const writes: PetSettings[] = []
jest.mock("@/lib/pet/settings-sync", () => ({
  updatePetSettings: async (patch: (latest: PetSettings) => PetSettings) => {
    // The latest persisted record carries a position the figure saved meanwhile.
    writes.push(
      patch({
        ...mockPet,
        desktopPet: { enabled: true, clickThrough: false, size: 200, position: { x: 1, y: 2 } },
      })
    )
  },
}))
const bones = generateBones("install-1")
let mockLook: { bones: typeof bones; selection: PetSkinSelection } | null = {
  bones,
  selection: { skinId: "svg" },
}
let overridden = false
let diagnostics: PetAssetDiagnostic[] = []
let requested: PetSkinSelection | undefined
jest.mock("@/hooks/pet/use-pet-look", () => ({
  usePetLook: () => ({
    look: mockLook,
    overridden,
    diagnostics,
    requestedSkinId: requested?.skinId ?? mockPet.skinId,
    preferred: requested ?? mockLook?.selection ?? { skinId: "svg" },
  }),
}))
const runtime = {
  subscribe: () => () => {},
  snapshotRevision: () => 0,
  assetDiagnostic: jest.fn((): unknown => undefined),
  overlayDiagnostic: jest.fn((): unknown => undefined),
  retryAssetEverywhere: jest.fn(),
  hasRenderedAsset: jest.fn(() => true),
  hasOverlayRenderedAsset: jest.fn(() => false),
}
jest.mock("@/lib/pet/skin-runtime", () => ({ getPetSkinRuntime: () => runtime }))
const rendered = jest.fn()
jest.mock("@/components/pet/pet-renderer", () => ({
  PetRenderer: (props: Record<string, unknown>) => {
    rendered(props)
    return <div data-testid="stub-renderer" />
  },
}))
jest.mock("@/components/pet/settings/pet-appearance-controls", () => ({
  PetAppearanceControls: ({ patch }: { patch: (next: Partial<PetSettings>) => void }) => (
    <button type="button" onClick={() => patch({ skinId: "live2d" })}>
      stub-appearance-controls
    </button>
  ),
}))
jest.mock("@/components/pet/settings/pet-binding-editor", () => ({
  PetBindingEditor: () => <div data-testid="stub-binding-editor" />,
}))
jest.mock("@/components/pet/settings/pet-live2d-look-controls", () => ({
  PetLive2dLookControls: () => <div data-testid="stub-live2d-look" />,
}))
const status = jest.fn()
jest.mock("@/components/pet/settings/pet-skin-status", () => ({
  PetSkinStatus: (props: Record<string, unknown>) => {
    status(props)
    return <div data-testid="stub-skin-status" />
  },
}))

import { PetAppearancePane } from "./pet-appearance-pane"

beforeEach(() => {
  mockPet = { enabled: true, motion: "auto", skinId: "svg" }
  mockLook = { bones, selection: { skinId: "svg" } }
  overridden = false
  requested = undefined
  diagnostics = []
  writes.length = 0
  rendered.mockClear()
  status.mockClear()
  runtime.assetDiagnostic.mockReset().mockReturnValue(undefined)
  runtime.overlayDiagnostic.mockReset().mockReturnValue(undefined)
  runtime.retryAssetEverywhere.mockReset()
})

describe("PetAppearancePane", () => {
  it("previews the figure's look with the effective skin, and lists each character's look", () => {
    render(<PetAppearancePane />)
    expect(rendered).toHaveBeenLastCalledWith(
      expect.objectContaining({ bones, selection: { skinId: "svg" }, state: "idle" })
    )
    expect(screen.getByTestId("stub-binding-editor")).toBeInTheDocument()
    const pane = screen.getByTestId("pet-appearance-pane")
    expect(pane.parentElement).toHaveClass("@container/pet-appearance")
    expect(pane).toHaveClass("@4xl/pet-appearance:grid-cols-[minmax(0,1fr)_19rem]")
    expect(screen.queryByTestId("stub-live2d-look")).toBeNull()
  })

  it("merges a skin pick into the persisted record, never this render's copy", () => {
    render(<PetAppearancePane />)
    fireEvent.click(screen.getByRole("button", { name: "stub-appearance-controls" }))
    expect(writes.at(-1)).toMatchObject({
      skinId: "live2d",
      desktopPet: { position: { x: 1, y: 2 } },
    })
  })

  it("offers the Live2D look block for the Live2D skin, and says what actually renders", () => {
    mockPet = { enabled: true, motion: "auto", skinId: "live2d" }
    render(<PetAppearancePane />)
    expect(screen.getByTestId("stub-live2d-look")).toBeInTheDocument()
    // No active model: the requested Live2D skin degrades to the mascot.
    expect(status).toHaveBeenLastCalledWith(
      expect.objectContaining({ requestedSkinId: "live2d", effectiveSkinId: "svg" })
    )
  })

  it("surfaces a runtime asset failure with a retry", () => {
    mockPet = { enabled: true, motion: "auto", skinId: "live2d", activeLive2dModelId: "m1" }
    requested = { skinId: "live2d", modelId: "m1" }
    mockLook = { bones, selection: requested }
    const failure = { code: "renderFailed", severity: "error", recoverable: true }
    runtime.assetDiagnostic.mockReturnValue(failure)
    render(<PetAppearancePane />)
    const props = status.mock.calls.at(-1)?.[0] as {
      diagnostics: unknown[]
      onRetry?: () => void
    }
    expect(props.diagnostics).toContainEqual(failure)
    props.onRetry?.()
    expect(runtime.retryAssetEverywhere).toHaveBeenCalledWith("live2d:m1")
  })

  it("says the skin files travel with a full backup, and links to it", () => {
    render(<PetAppearancePane />)
    expect(screen.getByRole("link", { name: "Open Backup & restore" })).toHaveAttribute(
      "href",
      "/settings?section=data&dataTab=backup"
    )
  })

  it("explains the missing preview before the account seeds a look", () => {
    mockLook = null
    render(<PetAppearancePane />)
    expect(screen.queryByTestId("stub-renderer")).toBeNull()
    expect(
      screen.getByText("The preview appears once your account has loaded.")
    ).toBeInTheDocument()
  })
})

it.each([
  ["sprite-v2", { skinId: "svg" }],
  ["svg", { skinId: "sprite-v2", packId: "nia" }],
] as const)(
  "uses the character override instead of the global %s and respects reduced motion",
  (skinId, selection) => {
    mockPet = { enabled: true, motion: "reduced", skinId, activeSpritePackId: "nia" }
    overridden = true
    requested = selection
    mockLook = { bones, selection }
    render(<PetAppearancePane />)
    expect(rendered).toHaveBeenLastCalledWith(
      expect.objectContaining({
        selection,
        skinId: selection.skinId,
        reducedMotion: true,
      })
    )
    expect(screen.getByText(/using this character/i)).toBeVisible()
  }
)

it("reports a desktop fallback separately from a working preview and retries both windows", () => {
  requested = { skinId: "media", packId: "mp_ocean" }
  mockLook = { bones, selection: requested }
  runtime.overlayDiagnostic.mockReturnValue({
    code: "renderFailed",
    severity: "error",
    recoverable: true,
  })
  render(<PetAppearancePane />)
  const props = status.mock.calls.at(-1)?.[0]
  expect(props).toMatchObject({
    requestedSkinId: "media",
    effectiveSkinId: "media",
    previewSkinId: "media",
    overlaySkinId: "svg",
  })
  props.onRetry()
  expect(runtime.retryAssetEverywhere).toHaveBeenCalledWith("media:mp_ocean")
})

it("allows a failed core probe to retry before a canvas has mounted", () => {
  requested = { skinId: "live2d", modelId: "model" }
  diagnostics = [{ code: "runtimeUnavailable", severity: "error", recoverable: true }]
  render(<PetAppearancePane />)
  status.mock.calls.at(-1)?.[0].onRetry()
  expect(runtime.retryAssetEverywhere).toHaveBeenCalledWith("live2d:model")
})
