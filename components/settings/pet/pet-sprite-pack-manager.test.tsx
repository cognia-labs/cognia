import { fireEvent, render, screen, waitFor } from "@testing-library/react"

const listPetSpritePacks = jest.fn()
const addPetSpritePack = jest.fn()
const deletePetSpritePack = jest.fn()
const listSkills = jest.fn()
const validateSpriteV2Import = jest.fn()
const seedHatchChatMock = jest.fn()
const rememberHatchSession = jest.fn()
const push = jest.fn()

jest.mock("@/lib/pet/settings-sync", () => ({
  removePetSkinAsset: (remove: () => Promise<void>) => remove(),
}))
jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: (query: () => unknown) =>
    String(query).includes("listPetBindingsWithCharacters")
      ? { characters: [], bindings: [] }
      : listPetSpritePacks(),
}))
jest.mock("@/lib/db/pet-sprite-packs", () => ({
  listPetSpritePacks: () => listPetSpritePacks(),
  addPetSpritePack: (...args: unknown[]) => addPetSpritePack(...args),
  deletePetSpritePack: (...args: unknown[]) => deletePetSpritePack(...args),
}))
jest.mock("@/lib/db/skills", () => ({
  listSkills: () => listSkills(),
}))
jest.mock("@/lib/pet/sprite-v2/import", () => ({
  ...jest.requireActual("@/lib/pet/sprite-v2/import"),
  validateSpriteV2Import: (...args: unknown[]) => validateSpriteV2Import(...args),
}))
jest.mock("@/lib/pet/hatch/seed-hatch-chat", () => ({
  seedHatchChat: (...args: unknown[]) => seedHatchChatMock(...args),
}))
jest.mock("@/lib/pet/hatch/hatch-sessions", () => ({
  rememberHatchSession: (...args: unknown[]) => rememberHatchSession(...args),
}))
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: { concept?: string }) => {
    if (key === "agentPrompt.instruction") return "Use $hatch-pet."
    if (key === "agentPrompt.concept") return `Pet concept: ${values?.concept}`
    return key
  },
}))
jest.mock("next/navigation", () => ({ useRouter: () => ({ push }) }))
jest.mock("@/lib/platform/detect", () => ({ isTauri: jest.fn(() => true) }))

import { isTauri } from "@/lib/platform/detect"
import { SpriteV2ImportError } from "@/lib/pet/sprite-v2/import"
import { PetSpritePackManager } from "./pet-sprite-pack-manager"

const mockIsTauri = jest.mocked(isTauri)

describe("PetSpritePackManager", () => {
  beforeEach(() => {
    listPetSpritePacks.mockReset().mockReturnValue([])
    addPetSpritePack.mockReset()
    deletePetSpritePack.mockReset()
    listSkills.mockReset().mockResolvedValue([])
    validateSpriteV2Import.mockReset()
    seedHatchChatMock.mockReset().mockResolvedValue("session-1")
    rememberHatchSession.mockReset()
    push.mockReset()
    mockIsTauri.mockReset().mockReturnValue(true)
    Object.defineProperty(globalThis, "createImageBitmap", {
      configurable: true,
      value: jest.fn().mockResolvedValue({ width: 1536, height: 2288, close: jest.fn() }),
    })
  })

  it("validates and installs a selected manifest plus atlas, then activates it", async () => {
    const patch = jest.fn()
    const manifest = {
      name: "pet.json",
      type: "application/json",
      text: () => Promise.resolve(JSON.stringify({ id: "momo" })),
    } as File
    const atlas = new File(["atlas"], "spritesheet.webp", { type: "image/webp" })
    const payload = { id: "momo", displayName: "Momo", spritesheet: atlas }
    validateSpriteV2Import.mockImplementation(
      async ({
        readImageDimensions,
      }: {
        readImageDimensions: (image: Blob) => Promise<unknown>
      }) => {
        await readImageDimensions(atlas)
        return payload
      }
    )
    addPetSpritePack.mockResolvedValue(payload)

    render(<PetSpritePackManager settings={{} as never} onPatch={patch} />)
    fireEvent.change(screen.getByLabelText("import"), {
      target: { files: [manifest, atlas] },
    })

    await waitFor(() => expect(addPetSpritePack).toHaveBeenCalledWith(payload))
    expect(patch).toHaveBeenCalledWith({ skinId: "sprite-v2", activeSpritePackId: "momo" })
    expect(createImageBitmap).toHaveBeenCalledWith(atlas)
  })

  it("opens a real chat draft for the hatch-pet skill", async () => {
    render(<PetSpritePackManager settings={{} as never} onPatch={jest.fn()} />)
    fireEvent.change(screen.getByLabelText("conceptLabel"), {
      target: { value: "a paperclip dragon" },
    })
    fireEvent.click(screen.getByRole("button", { name: "create" }))

    await waitFor(() => expect(seedHatchChatMock).toHaveBeenCalledTimes(1))
    expect(seedHatchChatMock.mock.calls[0][0]).toContain("$hatch-pet")
    expect(seedHatchChatMock.mock.calls[0][0]).toContain("a paperclip dragon")
    // The chat it opens offers to import what the agent hatches (ADR-0058 D21).
    expect(rememberHatchSession).toHaveBeenCalledWith("session-1")
    expect(push).toHaveBeenCalledWith("/")
  })

  it("rejects an incomplete package before validation", async () => {
    const manifest = {
      name: "pet.json",
      type: "application/json",
      text: () => Promise.resolve("{}"),
    } as File
    const { unmount } = render(<PetSpritePackManager settings={{} as never} onPatch={jest.fn()} />)
    // pet.json without its spritesheet.
    fireEvent.change(screen.getByLabelText("import"), { target: { files: [manifest] } })
    expect(screen.getByRole("alert")).toHaveTextContent("error.incomplete")
    unmount()

    // Two images and no pet.json: neither is a bare sheet.
    render(<PetSpritePackManager settings={{} as never} onPatch={jest.fn()} />)
    fireEvent.change(screen.getByLabelText("import"), {
      target: {
        files: [
          new File(["a"], "a.webp", { type: "image/webp" }),
          new File(["b"], "b.png", { type: "image/png" }),
        ],
      },
    })
    expect(screen.getByRole("alert")).toHaveTextContent("error.incomplete")
    await screen.findByRole("status")
    expect(validateSpriteV2Import).not.toHaveBeenCalled()
  })

  it("installs a lone sprite sheet as a v1 pet named after its file (F36)", async () => {
    const patch = jest.fn()
    listPetSpritePacks.mockReturnValue([{ id: "pebble" }])
    const sheet = new File(["sheet"], "Pebble.webp", { type: "image/webp" })
    const payload = { id: "pebble-2", displayName: "Pebble", spritesheet: sheet }
    validateSpriteV2Import.mockResolvedValue(payload)
    addPetSpritePack.mockResolvedValue(payload)

    render(<PetSpritePackManager settings={{} as never} onPatch={patch} />)
    fireEvent.change(screen.getByLabelText("import"), { target: { files: [sheet] } })

    await waitFor(() => expect(addPetSpritePack).toHaveBeenCalledWith(payload))
    expect(validateSpriteV2Import).toHaveBeenCalledWith(
      expect.objectContaining({
        spritesheet: sheet,
        existingIds: ["pebble"],
        manifest: {
          id: "pebble-2",
          displayName: "Pebble",
          description: "sheetDescription",
          spriteVersionNumber: 1,
          spritesheetPath: "spritesheet.webp",
        },
      })
    )
    expect(patch).toHaveBeenCalledWith({ skinId: "sprite-v2", activeSpritePackId: "pebble-2" })
  })

  it("names the v1 size when a lone sprite sheet has the wrong dimensions (F36)", async () => {
    validateSpriteV2Import.mockRejectedValue(
      new SpriteV2ImportError("bad-dimensions", "a v1 pet expects 1536x1872")
    )
    render(<PetSpritePackManager settings={{} as never} onPatch={jest.fn()} />)
    fireEvent.change(screen.getByLabelText("import"), {
      target: { files: [new File(["sheet"], "big.png", { type: "image/png" })] },
    })
    expect(await screen.findByRole("alert")).toHaveTextContent("error.badSheetDimensions")
  })

  it("surfaces a specific message for a typed validator error code", async () => {
    validateSpriteV2Import.mockRejectedValue(
      new SpriteV2ImportError("too-large", "Spritesheet exceeds the 25 MiB limit")
    )
    const manifest = {
      name: "pet.json",
      type: "application/json",
      text: () => Promise.resolve("{}"),
    } as File
    const atlas = new File(["atlas"], "spritesheet.webp", { type: "image/webp" })
    render(<PetSpritePackManager settings={{} as never} onPatch={jest.fn()} />)
    fireEvent.change(screen.getByLabelText("import"), { target: { files: [manifest, atlas] } })
    expect(await screen.findByRole("alert")).toHaveTextContent("error.tooLarge")
  })

  it("falls back to the generic message for an unexpected error", async () => {
    validateSpriteV2Import.mockRejectedValue(new Error("boom"))
    const manifest = {
      name: "pet.json",
      type: "application/json",
      text: () => Promise.resolve("{}"),
    } as File
    const atlas = new File(["atlas"], "spritesheet.webp", { type: "image/webp" })
    render(<PetSpritePackManager settings={{} as never} onPatch={jest.fn()} />)
    fireEvent.change(screen.getByLabelText("import"), { target: { files: [manifest, atlas] } })
    expect(await screen.findByRole("alert")).toHaveTextContent("error.invalid")
  })

  it("leaves the fallback decision to the confirmed deletion transaction", async () => {
    const patch = jest.fn()
    listPetSpritePacks.mockReturnValue([
      { id: "momo", displayName: "Momo", description: "Clay fox" },
    ])
    deletePetSpritePack.mockResolvedValue(undefined)
    render(
      <PetSpritePackManager settings={{ activeSpritePackId: "momo" } as never} onPatch={patch} />
    )

    fireEvent.click(screen.getByRole("button", { name: "delete" }))
    expect(deletePetSpritePack).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "confirm" }))
    await waitFor(() => expect(deletePetSpritePack).toHaveBeenCalledWith("momo"))
    expect(patch).not.toHaveBeenCalled()
  })

  it("preserves an active media skin when deleting a remembered sprite pack (F31)", async () => {
    const patch = jest.fn()
    listPetSpritePacks.mockReturnValue([
      { id: "momo", displayName: "Momo", description: "Clay fox" },
    ])
    deletePetSpritePack.mockResolvedValue(undefined)
    render(
      <PetSpritePackManager
        settings={
          { skinId: "media", activeSpritePackId: "momo", activeMediaPackId: "mp1" } as never
        }
        onPatch={patch}
      />
    )

    fireEvent.click(screen.getByRole("button", { name: "delete" }))
    expect(deletePetSpritePack).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "confirm" }))
    await waitFor(() => expect(deletePetSpritePack).toHaveBeenCalledWith("momo"))
    expect(patch).not.toHaveBeenCalled()
  })

  it("keeps a later selection while an earlier atlas is still decoding", async () => {
    const gate = Promise.withResolvers<{ id: string }>()
    const patch = jest.fn()
    listPetSpritePacks.mockReturnValue([{ id: "next", displayName: "Next", totalBytes: 3 }])
    validateSpriteV2Import.mockReturnValue(gate.promise)
    addPetSpritePack.mockResolvedValue({ id: "slow" })
    render(<PetSpritePackManager settings={{} as never} onPatch={patch} />)
    fireEvent.change(screen.getByLabelText("import"), {
      target: { files: [new File(["sheet"], "slow.webp", { type: "image/webp" })] },
    })
    await waitFor(() => expect(validateSpriteV2Import).toHaveBeenCalled())
    fireEvent.click(screen.getByRole("button", { name: "activate" }))
    gate.resolve({ id: "slow" })
    await waitFor(() => expect(addPetSpritePack).toHaveBeenCalled())
    expect(patch).toHaveBeenCalledTimes(1)
    expect(patch).toHaveBeenCalledWith({ skinId: "sprite-v2", activeSpritePackId: "next" })
  })

  it("activates an installed inactive pack", async () => {
    const patch = jest.fn()
    listPetSpritePacks.mockReturnValue([
      { id: "momo", displayName: "Momo", description: "Clay fox" },
    ])
    render(<PetSpritePackManager settings={{} as never} onPatch={patch} />)
    await screen.findByRole("status")
    fireEvent.click(screen.getByRole("button", { name: "activate" }))
    expect(patch).toHaveBeenCalledWith({ skinId: "sprite-v2", activeSpritePackId: "momo" })
  })

  it("keeps the selected skin when deleting an inactive pack", async () => {
    const patch = jest.fn()
    listPetSpritePacks.mockReturnValue([
      { id: "momo", displayName: "Momo", description: "Clay fox" },
    ])
    deletePetSpritePack.mockResolvedValue(undefined)
    render(
      <PetSpritePackManager settings={{ activeSpritePackId: "other" } as never} onPatch={patch} />
    )
    fireEvent.click(screen.getByRole("button", { name: "delete" }))
    expect(deletePetSpritePack).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "confirm" }))
    await waitFor(() => expect(deletePetSpritePack).toHaveBeenCalledWith("momo"))
    expect(patch).not.toHaveBeenCalled()
  })

  it("hides the local agent launcher outside Tauri", () => {
    mockIsTauri.mockReturnValue(false)
    render(<PetSpritePackManager settings={{} as never} onPatch={jest.fn()} />)
    expect(screen.queryByLabelText("conceptLabel")).toBeNull()
    expect(screen.getByLabelText("import")).toBeInTheDocument()
  })

  it("recognizes a legacy hatch skill with no status", async () => {
    listSkills.mockResolvedValueOnce([{ name: "Hatch-Pet" }])
    render(<PetSpritePackManager settings={{} as never} onPatch={jest.fn()} />)
    expect(await screen.findByRole("status")).toHaveTextContent("hatchSkillReady")
  })

  it.each(["disabled", "error", "loading"])(
    "does not advertise a %s hatch skill as ready",
    async (status) => {
      listSkills.mockResolvedValueOnce([
        { id: "skill_builtin_hatch_pet", slug: "hatch-pet", status },
      ])
      render(<PetSpritePackManager settings={{} as never} onPatch={jest.fn()} />)
      expect(await screen.findByRole("status")).toHaveTextContent("hatchSkillMissing")
    }
  )

  it("reports whether the local hatch-pet skill is installed before launching chat (F12)", async () => {
    listSkills.mockResolvedValueOnce([])
    const { unmount } = render(<PetSpritePackManager settings={{} as never} onPatch={jest.fn()} />)
    expect(await screen.findByTestId("pet-hatch-skill-status")).toHaveTextContent(
      "hatchSkillMissing"
    )
    unmount()

    listSkills.mockResolvedValueOnce([
      { id: "s1", slug: "hatch-pet", name: "hatch-pet", status: "enabled" },
    ])
    render(<PetSpritePackManager settings={{} as never} onPatch={jest.fn()} />)
    expect(await screen.findByTestId("pet-hatch-skill-status")).toHaveTextContent("hatchSkillReady")
  })
})
