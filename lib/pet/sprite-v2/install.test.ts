const addPetSpritePack = jest.fn()
const listPetSpritePacks = jest.fn()

jest.mock("@/lib/db/pet-sprite-packs", () => ({
  addPetSpritePack: (...args: unknown[]) => addPetSpritePack(...args),
  listPetSpritePacks: () => listPetSpritePacks(),
}))

import { installSpritePack, readImageDimensions } from "./install"
import { SpriteV2ImportError } from "./import"

const sheetLabels = { fallbackName: "Imported pet", description: "From a sheet." }
let bitmapSize = { width: 1536, height: 2288 }
const close = jest.fn()

beforeEach(() => {
  addPetSpritePack.mockReset().mockImplementation(async (payload: { id: string }) => ({
    ...payload,
    createdAt: 1,
  }))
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

describe("readImageDimensions", () => {
  it("reports the decoded size and releases the bitmap", async () => {
    bitmapSize = { width: 10, height: 20 }
    expect(await readImageDimensions(new Blob(["x"]))).toEqual({ width: 10, height: 20 })
    expect(close).toHaveBeenCalledTimes(1)
  })
})
