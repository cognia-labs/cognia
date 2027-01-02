import { readFileSync } from "node:fs"
const addPetSpritePack = jest.fn()
const listPetSpritePacks = jest.fn()
const getPetSpritePack = jest.fn()

jest.mock("@/lib/db/pet-sprite-packs", () => ({
  addPetSpritePack: (...args: unknown[]) => addPetSpritePack(...args),
  listPetSpritePacks: () => listPetSpritePacks(),
  getPetSpritePack: (id: string) => getPetSpritePack(id),
}))

import { installCatalogSprite, installSpritePack, readImageDimensions } from "./install"
import { BUILTIN_SPRITES, SpriteV2ImportError } from "./import"

const sheetLabels = { fallbackName: "Imported pet", description: "From a sheet." }
let bitmapSize = { width: 1536, height: 2288 }
const close = jest.fn()

beforeEach(() => {
  addPetSpritePack.mockReset().mockImplementation(async (payload: { id: string }) => ({
    ...payload,
    createdAt: 1,
  }))
  getPetSpritePack.mockReset().mockResolvedValue(undefined)
  listPetSpritePacks.mockReset().mockResolvedValue([])
  close.mockReset()
  bitmapSize = { width: 1536, height: 2288 }
  Object.defineProperty(globalThis, "createImageBitmap", {
    configurable: true,
    value: jest.fn(async () => ({ ...bitmapSize, close })),
  })
})

const manifest = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    id: "momo",
    displayName: "Momo",
    description: "Clay fox",
    spriteVersionNumber: 2,
    spritesheetPath: "spritesheet.webp",
    ...overrides,
  })

const atlas = (name = "spritesheet.webp", type = "image/webp") =>
  new File([new Uint8Array(64)], name, { type })

it("distinguishes a storage failure from invalid artwork", async () => {
  const cause = new DOMException("could not write Blob", "UnknownError")
  addPetSpritePack.mockRejectedValueOnce(cause)
  await expect(
    installSpritePack({ manifestText: manifest(), spritesheet: atlas(), sheetLabels })
  ).rejects.toMatchObject({ code: "storage", cause })
})

describe("installSpritePack", () => {
  it("validates a pet.json package and stores it", async () => {
    const installed = await installSpritePack({
      manifestText: manifest(),
      spritesheet: atlas(),
      sheetLabels,
    })
    expect(installed).toMatchObject({ id: "momo", displayName: "Momo", spriteVersionNumber: 2 })
    expect(addPetSpritePack).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalled()
  })

  it("reads a bare 1536×1872 sheet as a v1 pet named after its file", async () => {
    bitmapSize = { width: 1536, height: 1872 }
    listPetSpritePacks.mockResolvedValue([{ id: "pebble" }])
    const installed = await installSpritePack({
      spritesheet: atlas("Pebble.webp"),
      sheetLabels,
    })
    expect(installed).toMatchObject({
      id: "pebble-2",
      displayName: "Pebble",
      spriteVersionNumber: 1,
    })
  })

  it("refuses a pet.json that is not JSON as a bad manifest", async () => {
    await expect(
      installSpritePack({ manifestText: "{not json", spritesheet: atlas(), sheetLabels })
    ).rejects.toMatchObject({ code: "bad-manifest" })
    expect(addPetSpritePack).not.toHaveBeenCalled()
  })

  it("refuses an id already installed, using the ids it is given", async () => {
    const error = await installSpritePack({
      manifestText: manifest(),
      spritesheet: atlas(),
      sheetLabels,
      existingIds: ["momo"],
    }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SpriteV2ImportError)
    expect(error).toMatchObject({ code: "already-installed" })
    expect(listPetSpritePacks).not.toHaveBeenCalled()
  })

  it("refuses an atlas whose size does not match the manifest version", async () => {
    bitmapSize = { width: 1536, height: 1872 }
    await expect(
      installSpritePack({ manifestText: manifest(), spritesheet: atlas(), sheetLabels })
    ).rejects.toMatchObject({ code: "bad-dimensions" })
  })
})

describe("installCatalogSprite", () => {
  const nia = BUILTIN_SPRITES.find((sprite) => sprite.id === "cognia-nia")!
  const savedFetch = globalThis.fetch
  const file = new Blob([readFileSync("public/pets/nia/spritesheet.webp")], { type: "image/webp" })
  beforeEach(() => {
    globalThis.fetch = jest.fn().mockResolvedValue({ ok: true, blob: async () => file })
  })
  afterEach(() => {
    globalThis.fetch = savedFetch
  })

  it("validates the bundled atlas before storing a localized pack", async () => {
    const pack = await installCatalogSprite(nia, "Stargazer")
    expect(getPetSpritePack).toHaveBeenCalledWith("cognia-nia")
    expect(listPetSpritePacks).not.toHaveBeenCalled()
    expect(globalThis.fetch).toHaveBeenCalledWith("/pets/nia/spritesheet.webp")
    expect(pack).toMatchObject({
      id: "cognia-nia",
      displayName: "Nia",
      description: "Stargazer",
      spriteVersionNumber: 2,
    })
    expect(close).toHaveBeenCalledTimes(1)
    bitmapSize.height = 1872
    await expect(installCatalogSprite(nia, "Stargazer")).rejects.toMatchObject({
      code: "bad-dimensions",
    })
    expect(addPetSpritePack).toHaveBeenCalledTimes(1)
  })

  it("reuses an identical pack and refuses to replace a different one with the same id", async () => {
    const existing = { id: "cognia-nia", spriteVersionNumber: 2, spritesheet: file }
    getPetSpritePack.mockResolvedValue(existing)
    await expect(installCatalogSprite(nia, "Stargazer")).resolves.toBe(existing)
    getPetSpritePack.mockResolvedValue({ ...existing, spritesheet: new Blob(["other"]) })
    await expect(installCatalogSprite(nia, "Stargazer")).rejects.toMatchObject({
      code: "already-installed",
    })
    expect(addPetSpritePack).not.toHaveBeenCalled()
  })

  it("refuses an unexpected atlas even with the right dimensions", async () => {
    jest.mocked(globalThis.fetch).mockResolvedValueOnce(new Response("wrong file"))
    await expect(installCatalogSprite(nia, "Stargazer")).rejects.toMatchObject({
      code: "bad-format",
    })
    expect(addPetSpritePack).not.toHaveBeenCalled()
  })

  it("does not write on a failed request", async () => {
    jest.mocked(globalThis.fetch).mockResolvedValueOnce({ ok: false, status: 404 } as Response)
    await expect(installCatalogSprite(nia, "Stargazer")).rejects.toMatchObject({
      code: "bad-format",
    })
    expect(addPetSpritePack).not.toHaveBeenCalled()
  })
})

describe("readImageDimensions", () => {
  it("reports the decoded size and releases the bitmap", async () => {
    bitmapSize = { width: 10, height: 20 }
    expect(await readImageDimensions(new Blob(["x"]))).toEqual({ width: 10, height: 20 })
    expect(close).toHaveBeenCalledTimes(1)
  })
})

it("rejects an atlas decoded for a retired account, even after switching back", async () => {
  const { activateAccountDatabase, clearAccountDatabaseSelection } = await import("@/lib/db/schema")
  const gate = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  jest.mocked(globalThis.createImageBitmap).mockImplementationOnce(async () => {
    started.resolve()
    await gate.promise
    return { width: 1536, height: 2288, close } as ImageBitmap
  })
  const pending = installSpritePack({
    manifestText: manifest(),
    spritesheet: atlas(),
    sheetLabels,
    existingIds: [],
  })
  await started.promise
  activateAccountDatabase("acct_pet_install_other")
  clearAccountDatabaseSelection()
  gate.resolve()
  await expect(pending).rejects.toMatchObject({ code: "database_scope_changed" })
  expect(addPetSpritePack).not.toHaveBeenCalled()
})
