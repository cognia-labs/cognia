import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("dexie-react-hooks", () => ({ useLiveQuery: jest.fn() }))
jest.mock("@/lib/pet/settings", () => ({
  usePetSettingsView: (select: (settings: unknown) => unknown) =>
    select({ installUuid: "account-1" }),
}))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
const upsertPetBinding = jest.fn()
const deletePetBinding = jest.fn()
jest.mock("@/lib/db/pet", () => ({
  listPetBindingsWithCharacters: jest.fn(),
  upsertPetBinding: (...a: unknown[]) => upsertPetBinding(...a),
  deletePetBinding: (...a: unknown[]) => deletePetBinding(...a),
}))
jest.mock("@/lib/db/pet-models", () => ({ listPetModels: jest.fn() }))
jest.mock("@/lib/db/pet-sprite-packs", () => ({ listPetSpritePacks: jest.fn() }))
jest.mock("@/lib/db/pet-media-packs", () => ({ listPetMediaPacks: jest.fn() }))

import { useLiveQuery } from "dexie-react-hooks"
import { toast } from "sonner"
import { PetBindingEditor } from "./pet-binding-editor"

const liveQuery = useLiveQuery as jest.Mock

beforeEach(() => {
  liveQuery.mockReset()
  upsertPetBinding.mockReset().mockResolvedValue(undefined)
  deletePetBinding.mockReset().mockResolvedValue(undefined)
  ;(toast.error as jest.Mock).mockClear()
  ;(toast.success as jest.Mock).mockClear()
})

/** Route each live query by the loader it closes over, on every render. */
function mockQueries(
  characters: unknown[] | undefined,
  bindings: unknown[] = [],
  models: unknown[] | undefined = [],
  packs: unknown[] | undefined = [],
  mediaPacks: unknown[] | undefined = []
) {
  liveQuery.mockImplementation((fn: () => unknown) => {
    const src = String(fn)
    if (src.includes("listPetBindingsWithCharacters")) {
      return characters === undefined ? undefined : { characters, bindings }
    }
    if (src.includes("listPetModels")) return models
    if (src.includes("listPetMediaPacks")) return mediaPacks
    return packs
  })
}

describe("PetBindingEditor", () => {
  it("saves an imported animation pack as a character override", async () => {
    mockQueries(
      [{ id: "c1", name: "Coder" }],
      [],
      [],
      [],
      [{ id: "mp_whale", displayName: "Whale" }]
    )
    const user = userEvent.setup()
    render(<PetBindingEditor />)
    await user.click(screen.getByRole("combobox", { name: /skin.*coder/i }))
    await user.click(screen.getByRole("option", { name: /Whale/i }))
    expect(upsertPetBinding).toHaveBeenCalledWith(
      expect.objectContaining({ characterId: "c1", skin: { skinId: "media", packId: "mp_whale" } })
    )
  })
  it("shows a placeholder, not the empty state, while loading", () => {
    mockQueries(undefined)
    render(<PetBindingEditor />)
    expect(screen.getByTestId("pet-binding-loading")).toBeInTheDocument()
    expect(screen.queryByTestId("pet-binding-empty")).toBeNull()
  })

  it("shows an empty state when there are no characters", () => {
    mockQueries([])
    render(<PetBindingEditor />)
    expect(screen.getByTestId("pet-binding-empty")).toBeInTheDocument()
  })

  it("lists characters and writes a binding on species select", async () => {
    const user = userEvent.setup()
    mockQueries([{ id: "c1", name: "Coder" }])
    render(<PetBindingEditor />)
    const select = screen.getByRole("combobox", { name: /species.*coder/i })
    await user.click(select)
    await user.click(screen.getByRole("option", { name: /owl/i }))
    expect(upsertPetBinding).toHaveBeenCalledWith(
      expect.objectContaining({ characterId: "c1", species: "owl" })
    )
  })

  it("clears a binding when 'Default species' is chosen", async () => {
    const user = userEvent.setup()
    mockQueries(
      [{ id: "c1", name: "Coder" }],
      [{ characterId: "c1", species: "owl", updatedAt: "" }]
    )
    render(<PetBindingEditor />)
    await user.click(screen.getByRole("combobox", { name: /species.*coder/i }))
    await user.click(screen.getByRole("option", { name: /default species/i }))
    expect(deletePetBinding).toHaveBeenCalledWith("c1")
  })

  it("offers SVG, Live2D, and Sprite overrides and preserves the species binding", async () => {
    const user = userEvent.setup()
    mockQueries(
      [{ id: "c1", name: "Coder" }],
      [{ characterId: "c1", species: "owl", updatedAt: "old" }],
      [{ id: "hiyori", name: "Hiyori" }],
      [{ id: "momo", displayName: "Momo" }]
    )
    render(<PetBindingEditor />)

    const skinSelect = screen.getByRole("combobox", { name: /skin.*coder/i })
    await user.click(skinSelect)
    expect(screen.getByRole("option", { name: /Hiyori/i })).toBeInTheDocument()
    expect(screen.getByRole("option", { name: /Momo/i })).toBeInTheDocument()
    await user.click(screen.getByRole("option", { name: /Hiyori/i }))

    expect(upsertPetBinding).toHaveBeenCalledWith(
      expect.objectContaining({
        characterId: "c1",
        species: "owl",
        skin: { skinId: "live2d", modelId: "hiyori" },
      })
    )
  })

  it("clears only the skin override when the character still overrides species", async () => {
    const user = userEvent.setup()
    mockQueries(
      [{ id: "c1", name: "Coder" }],
      [
        {
          characterId: "c1",
          species: "owl",
          skin: { skinId: "sprite-v2", packId: "momo" },
          updatedAt: "old",
        },
      ],
      [],
      [{ id: "momo", displayName: "Momo" }]
    )
    render(<PetBindingEditor />)

    await user.click(screen.getByRole("combobox", { name: /skin.*coder/i }))
    await user.click(screen.getByRole("option", { name: /default appearance/i }))
    expect(upsertPetBinding).toHaveBeenCalledWith(
      expect.objectContaining({ characterId: "c1", species: "owl", skin: undefined })
    )
    expect(deletePetBinding).not.toHaveBeenCalled()
  })

  it("asks before clearing a character's whole binding", async () => {
    const user = userEvent.setup()
    mockQueries(
      [{ id: "c1", name: "Coder" }],
      [{ characterId: "c1", species: "owl", updatedAt: "" }]
    )
    render(<PetBindingEditor />)
    await user.click(screen.getByRole("button", { name: /clear/i }))
    expect(deletePetBinding).not.toHaveBeenCalled()
    const dialog = await screen.findByRole("alertdialog")
    expect(dialog).toHaveTextContent("Coder")
    await user.click(screen.getByRole("button", { name: /^clear binding$/i }))
    expect(deletePetBinding).toHaveBeenCalledWith("c1")
    expect(toast.success).toHaveBeenCalled()
  })

  it("reports a failed write instead of swallowing it", async () => {
    const user = userEvent.setup()
    upsertPetBinding.mockRejectedValue(new Error("quota"))
    mockQueries([{ id: "c1", name: "Coder" }])
    render(<PetBindingEditor />)
    await user.click(screen.getByRole("combobox", { name: /species.*coder/i }))
    await user.click(screen.getByRole("option", { name: /owl/i }))
    expect(toast.error).toHaveBeenCalled()
  })

  it("locks a character's controls while its write is in flight", async () => {
    const user = userEvent.setup()
    let finish: () => void = () => {}
    upsertPetBinding.mockImplementation(
      () => new Promise<void>((resolve) => (finish = () => resolve()))
    )
    mockQueries(
      [
        { id: "c1", name: "Coder" },
        { id: "c2", name: "Writer" },
      ],
      [{ characterId: "c1", species: "owl", updatedAt: "" }]
    )
    render(<PetBindingEditor />)
    await user.click(screen.getByRole("combobox", { name: /species.*coder/i }))
    await user.click(screen.getByRole("option", { name: /cat/i }))
    expect(upsertPetBinding).toHaveBeenCalledTimes(1)

    // A second pick before the first lands would race it; every control on
    // the row waits.
    expect(screen.getByRole("combobox", { name: /species.*coder/i })).toBeDisabled()
    // The Base UI combobox marks its input rather than setting `disabled`.
    expect(screen.getByRole("combobox", { name: /skin.*coder/i })).toHaveAttribute("data-disabled")
    expect(screen.getByRole("button", { name: /clear/i })).toBeDisabled()
    // Other characters stay editable.
    expect(screen.getByRole("combobox", { name: /species.*writer/i })).toBeEnabled()

    await act(async () => finish())
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: /species.*coder/i })).toBeEnabled()
    )
    expect(screen.getByRole("combobox", { name: /skin.*coder/i })).not.toHaveAttribute(
      "data-disabled"
    )
    expect(screen.getByRole("button", { name: /clear/i })).toBeEnabled()
  })
})

describe("skin search", () => {
  const character = { id: "c1", name: "Coder" }
  const sprite = { skinId: "sprite-v2", packId: "cognia-nia" }
  const packs = [{ id: sprite.packId, displayName: "Nia" }]
  const input = () => screen.getByRole("combobox", { name: /skin.*coder/i })

  it.each([undefined, "owl"])(
    "does not write on backspace, query, Escape or blur with species %s",
    async (species) => {
      const user = userEvent.setup()
      mockQueries([character], [{ characterId: character.id, skin: sprite, species }], [], packs)
      render(<PetBindingEditor />)
      await user.click(input())
      await user.keyboard("{Control>}a{/Control}{Backspace}")
      expect(deletePetBinding).not.toHaveBeenCalled()
      expect(upsertPetBinding).not.toHaveBeenCalled()
      await user.keyboard("nia")
      expect(input()).toHaveValue("nia")
      expect(screen.getAllByRole("option")).toHaveLength(1)
      await user.keyboard("{Escape}")
      expect(input()).toHaveValue("Sprite · Nia")
      await user.clear(input())
      await user.type(input(), "owl")
      await user.tab()
      expect(input()).toHaveValue("Sprite · Nia")
      expect(deletePetBinding).not.toHaveBeenCalled()
      expect(upsertPetBinding).not.toHaveBeenCalled()
    }
  )

  it("replaces the saved label when typing again directly after Escape", async () => {
    const user = userEvent.setup()
    mockQueries([character], [{ characterId: character.id, skin: sprite }], [], packs)
    render(<PetBindingEditor />)
    await user.click(input())
    await user.keyboard("missing{Escape}")
    expect(input()).toHaveValue("Sprite · Nia")
    expect(input()).toHaveFocus()
    await user.keyboard("nia")
    expect(input()).toHaveValue("nia")
    expect(screen.getByRole("option", { name: "Sprite · Nia" })).toBeVisible()
    expect(upsertPetBinding).not.toHaveBeenCalled()
    expect(deletePetBinding).not.toHaveBeenCalled()
  })

  it("starts a fresh query when reopening with the pointer after dismissing the trigger", async () => {
    const user = userEvent.setup()
    mockQueries([character], [{ characterId: character.id, skin: sprite }], [], packs, [
      { id: "mp_luma", displayName: "Luma" },
    ])
    render(<PetBindingEditor />)
    await user.click(screen.getByRole("button", { name: /show skins.*coder/i }))
    await waitFor(() => expect(input()).toHaveAttribute("aria-expanded", "true"))
    expect(input()).toHaveValue("")
    expect(input()).toHaveAttribute("placeholder", "Sprite · Nia")
    await user.keyboard("{Escape}")
    expect(input()).toHaveValue("Sprite · Nia")
    await user.click(input())
    await user.keyboard("luma")
    expect(input()).toHaveValue("luma")
    expect(screen.getAllByRole("option")).toHaveLength(1)
    expect(screen.getByRole("option", { name: /Luma/ })).toBeVisible()
    expect(upsertPetBinding).not.toHaveBeenCalled()
    expect(deletePetBinding).not.toHaveBeenCalled()
  })

  it("shows localized labels, filters by type and name, and persists only an explicit selection", async () => {
    const user = userEvent.setup()
    const models = [{ id: "model-1", name: "Hiyori" }]
    mockQueries([character], [], models, packs)
    const { rerender } = render(<PetBindingEditor />)
    expect(input()).toHaveValue("Use the default appearance")
    expect(screen.getByRole("button", { name: /show skins.*coder/i })).toBeEnabled()
    await user.click(input())
    await user.keyboard("spRiTe")
    expect(screen.getAllByRole("option")).toHaveLength(1)
    expect(screen.getByRole("option", { name: "Sprite · Nia" })).toBeVisible()
    await user.clear(input())
    await user.keyboard("hIyo")
    expect(screen.getAllByRole("option")).toHaveLength(1)
    expect(upsertPetBinding).not.toHaveBeenCalled()
    await user.keyboard("{ArrowDown}{Enter}")
    expect(upsertPetBinding).toHaveBeenCalledWith(
      expect.objectContaining({
        characterId: character.id,
        skin: { skinId: "live2d", modelId: "model-1" },
      })
    )
    mockQueries([character], [upsertPetBinding.mock.calls[0][0]], models, packs)
    rerender(<PetBindingEditor />)
    expect(input()).toHaveValue("Live2D · Hiyori")
    await user.click(input())
    await user.click(screen.getByRole("option", { name: /default appearance/i }))
    expect(deletePetBinding).toHaveBeenCalledWith(character.id)
  })
})

it("saves vector styling per character, keeps it when changing skin and resets individual fields", async () => {
  const user = userEvent.setup()
  const character = { id: "coder", name: "Ada" }
  const original = { characterId: "coder", species: "owl", live2dModelId: "old", updatedAt: "old" }
  const models = [{ id: "old", name: "Hiyori" }]
  mockQueries([character], [original], models)
  const { rerender } = render(<PetBindingEditor />)
  await user.click(screen.getByRole("button", { name: /style.*Ada/i }))
  await user.click(screen.getByRole("combobox", { name: /eyes/i }))
  await user.click(screen.getByRole("option", { name: /star/i }))
  await user.click(screen.getByRole("button", { name: /save/i }))
  expect(upsertPetBinding).toHaveBeenCalledWith(
    expect.objectContaining({
      characterId: "coder",
      species: "owl",
      live2dModelId: "old",
      eyes: "star",
    })
  )
  mockQueries([character], [upsertPetBinding.mock.calls[0][0]], models)
  rerender(<PetBindingEditor />)
  await user.click(screen.getByRole("combobox", { name: /skin.*Ada/i }))
  await user.click(screen.getByRole("option", { name: /built-in vector/i }))
  expect(upsertPetBinding).toHaveBeenLastCalledWith(
    expect.objectContaining({
      characterId: "coder",
      species: "owl",
      live2dModelId: undefined,
      skin: { skinId: "svg" },
      eyes: "star",
    })
  )
  mockQueries([character], [upsertPetBinding.mock.calls[1][0]], models)
  rerender(<PetBindingEditor />)
  await user.click(screen.getByRole("button", { name: /style.*Ada/i }))
  await user.click(screen.getByRole("combobox", { name: /eyes/i }))
  await user.click(screen.getByRole("option", { name: /default/i }))
  await user.click(screen.getByRole("button", { name: /save/i }))
  expect(upsertPetBinding).toHaveBeenLastCalledWith(
    expect.objectContaining({
      characterId: "coder",
      species: "owl",
      skin: { skinId: "svg" },
      eyes: undefined,
    })
  )
})
