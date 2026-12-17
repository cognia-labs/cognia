import { readFileSync } from "node:fs"
import nia from "@/public/pets/nia/pet.json"
import {
  isNiaAtlas,
  bareSpritesheetManifest,
  MAX_SPRITE_V2_ATLAS_BYTES,
  SPRITE_V1_ATLAS_HEIGHT,
  SPRITE_V2_ATLAS_HEIGHT,
  SPRITE_V2_ATLAS_WIDTH,
  validateSpriteV2Import,
} from "./import"

const validManifest = {
  id: "momo-v2",
  displayName: "Momo",
  description: "A cheerful pet.",
  spriteVersionNumber: 2,
  spritesheetPath: "spritesheet.webp",
}

function webp(): Blob {
  return new Blob(["sprite-bytes"], { type: "image/webp" })
}

const readValidDimensions = jest.fn(async () => ({
  width: SPRITE_V2_ATLAS_WIDTH,
  height: SPRITE_V2_ATLAS_HEIGHT,
}))

it("recognizes the shipped artwork but not a lookalike id or a different atlas", async () => {
  const pack = {
    id: nia.id,
    spriteVersionNumber: 2 as const,
    spritesheet: new Blob([readFileSync("public/pets/nia/spritesheet.webp")]),
  }
  await expect(isNiaAtlas(pack)).resolves.toBe(true)
  await expect(isNiaAtlas({ ...pack, spritesheet: webp() })).resolves.toBe(false)
  await expect(isNiaAtlas({ ...pack, id: "other" })).resolves.toBe(false)
  await expect(isNiaAtlas(undefined)).resolves.toBe(false)
})

describe("validateSpriteV2Import", () => {
  beforeEach(() => {
    readValidDimensions.mockClear()
  })

  it("returns a normalized install payload for a valid v2 pack", async () => {
    const spritesheet = webp()

    await expect(
      validateSpriteV2Import({
        manifest: validManifest,
        spritesheet,
        readImageDimensions: readValidDimensions,
      })
    ).resolves.toEqual({
      id: "momo-v2",
      displayName: "Momo",
      description: "A cheerful pet.",
      spriteVersionNumber: 2,
      spritesheet,
    })
    expect(readValidDimensions).toHaveBeenCalledWith(spritesheet)
  })

  it("accepts a 1536x1872 v1 pet, with or without spriteVersionNumber 1 (F36)", async () => {
    const spritesheet = webp()
    const readNineRow = jest.fn(async () => ({
      width: SPRITE_V2_ATLAS_WIDTH,
      height: SPRITE_V1_ATLAS_HEIGHT,
    }))
    // OpenAI's hatch-pet packager writes v1 manifests without the field.
    const { spriteVersionNumber: _omitted, ...hatchPetV1Manifest } = validManifest

    await expect(
      validateSpriteV2Import({
        manifest: { ...hatchPetV1Manifest, id: "hatch-pet-v1" },
        spritesheet,
        readImageDimensions: readNineRow,
      })
    ).resolves.toEqual({
      id: "hatch-pet-v1",
      displayName: "Momo",
      description: "A cheerful pet.",
      spriteVersionNumber: 1,
      spritesheet,
    })

    await expect(
      validateSpriteV2Import({
        manifest: { ...validManifest, id: "explicit-v1", spriteVersionNumber: 1 },
        spritesheet,
        readImageDimensions: readNineRow,
      })
    ).resolves.toMatchObject({ id: "explicit-v1", spriteVersionNumber: 1 })
  })

  it("refuses a manifest whose version disagrees with the atlas size (F36)", async () => {
    const readNineRow = jest.fn(async () => ({
      width: SPRITE_V2_ATLAS_WIDTH,
      height: SPRITE_V1_ATLAS_HEIGHT,
    }))
    // A v2 manifest promises look-direction rows a 9-row image does not have.
    await expect(
      validateSpriteV2Import({
        manifest: validManifest,
        spritesheet: webp(),
        readImageDimensions: readNineRow,
      })
    ).rejects.toMatchObject({ code: "bad-dimensions" })
    // A v1 manifest (explicit or omitted) cannot claim an 11-row atlas.
    const { spriteVersionNumber: _omitted, ...hatchPetV1Manifest } = validManifest
    for (const manifest of [{ ...validManifest, spriteVersionNumber: 1 }, hatchPetV1Manifest]) {
      await expect(
        validateSpriteV2Import({
          manifest,
          spritesheet: webp(),
          readImageDimensions: readValidDimensions,
        })
      ).rejects.toMatchObject({ code: "bad-dimensions" })
    }
  })

  it.each([
    ["missing manifest", undefined, "manifest must be an object"],
    ["invalid id", { ...validManifest, id: "../Momo" }, "manifest.id"],
    ["blank display name", { ...validManifest, displayName: "  " }, "manifest.displayName"],
    ["missing description", { ...validManifest, description: undefined }, "manifest.description"],
    ["wrong version", { ...validManifest, spriteVersionNumber: 3 }, "spriteVersionNumber"],
    [
      "unsafe path",
      { ...validManifest, spritesheetPath: "../spritesheet.webp" },
      "spritesheetPath",
    ],
    [
      "wrong extension",
      { ...validManifest, spritesheetPath: "spritesheet.gif" },
      "spritesheetPath",
    ],
  ])("rejects %s", async (_label, manifest, expectedMessage) => {
    await expect(
      validateSpriteV2Import({
        manifest,
        spritesheet: webp(),
        readImageDimensions: readValidDimensions,
      })
    ).rejects.toThrow(expectedMessage)
    expect(readValidDimensions).not.toHaveBeenCalled()
  })

  it.each(["", "image/gif", "application/octet-stream"])(
    "rejects an unsupported spritesheet MIME type %p",
    async (type) => {
      await expect(
        validateSpriteV2Import({
          manifest: validManifest,
          spritesheet: new Blob(["sprite"], { type }),
          readImageDimensions: readValidDimensions,
        })
      ).rejects.toThrow("spritesheet MIME type")
      expect(readValidDimensions).not.toHaveBeenCalled()
    }
  )

  it("requires the manifest extension to agree with the MIME type", async () => {
    await expect(
      validateSpriteV2Import({
        manifest: { ...validManifest, spritesheetPath: "spritesheet.png" },
        spritesheet: webp(),
        readImageDimensions: readValidDimensions,
      })
    ).rejects.toThrow("does not match")
  })

  it("rejects an empty spritesheet", async () => {
    await expect(
      validateSpriteV2Import({
        manifest: validManifest,
        spritesheet: new Blob([], { type: "image/webp" }),
        readImageDimensions: readValidDimensions,
      })
    ).rejects.toThrow("must not be empty")
    expect(readValidDimensions).not.toHaveBeenCalled()
  })

  it("rejects a spritesheet larger than 25 MiB before decoding", async () => {
    const spritesheet = webp()
    Object.defineProperty(spritesheet, "size", { value: MAX_SPRITE_V2_ATLAS_BYTES + 1 })

    await expect(
      validateSpriteV2Import({
        manifest: validManifest,
        spritesheet,
        readImageDimensions: readValidDimensions,
      })
    ).rejects.toThrow("exceeds the 25 MiB limit")
    expect(readValidDimensions).not.toHaveBeenCalled()
  })

  it("rejects an id already installed", async () => {
    await expect(
      validateSpriteV2Import({
        manifest: validManifest,
        spritesheet: webp(),
        existingIds: new Set(["other", "momo-v2"]),
        readImageDimensions: readValidDimensions,
      })
    ).rejects.toThrow("already installed")
    expect(readValidDimensions).not.toHaveBeenCalled()
  })

  it.each([
    [{ width: 1535, height: 2288 }, "1535x2288"],
    [{ width: 1536, height: 2287 }, "1536x2287"],
    [{ width: Number.NaN, height: 2288 }, "invalid dimensions"],
  ])("rejects invalid atlas dimensions %#", async (dimensions, expectedMessage) => {
    await expect(
      validateSpriteV2Import({
        manifest: validManifest,
        spritesheet: webp(),
        readImageDimensions: async () => dimensions,
      })
    ).rejects.toThrow(expectedMessage)
  })

  it("wraps image decoding failures with import context", async () => {
    await expect(
      validateSpriteV2Import({
        manifest: validManifest,
        spritesheet: webp(),
        readImageDimensions: async () => {
          throw new Error("decoder failed")
        },
      })
    ).rejects.toThrow("Unable to read spritesheet dimensions: decoder failed")
  })

  it("tags each failure with a typed code the UI can translate", async () => {
    await expect(
      validateSpriteV2Import({
        manifest: undefined,
        spritesheet: webp(),
        readImageDimensions: readValidDimensions,
      })
    ).rejects.toMatchObject({ code: "bad-manifest" })

    await expect(
      validateSpriteV2Import({
        manifest: validManifest,
        spritesheet: new Blob(["x"], { type: "image/gif" }),
        readImageDimensions: readValidDimensions,
      })
    ).rejects.toMatchObject({ code: "bad-format" })

    await expect(
      validateSpriteV2Import({
        manifest: validManifest,
        spritesheet: webp(),
        existingIds: new Set(["momo-v2"]),
        readImageDimensions: readValidDimensions,
      })
    ).rejects.toMatchObject({ code: "already-installed" })

    await expect(
      validateSpriteV2Import({
        manifest: validManifest,
        spritesheet: webp(),
        readImageDimensions: async () => ({ width: 10, height: 10 }),
      })
    ).rejects.toMatchObject({ code: "bad-dimensions" })

    const bigSheet = webp()
    Object.defineProperty(bigSheet, "size", { value: MAX_SPRITE_V2_ATLAS_BYTES + 1 })
    await expect(
      validateSpriteV2Import({
        manifest: validManifest,
        spritesheet: bigSheet,
        readImageDimensions: readValidDimensions,
      })
    ).rejects.toMatchObject({ code: "too-large" })
  })
})

describe("bareSpritesheetManifest", () => {
  const base = {
    mimeType: "image/webp",
    existingIds: [] as string[],
    fallbackName: "Imported pet",
    description: "Imported from a sprite sheet.",
  }

  it("names a lone sheet after its file and reads it as a v1 pet (F36)", () => {
    expect(bareSpritesheetManifest({ ...base, fileName: "My_Clay Fox.webp" })).toEqual({
      id: "my-clay-fox",
      displayName: "My Clay Fox",
      description: "Imported from a sprite sheet.",
      spriteVersionNumber: 1,
      spritesheetPath: "spritesheet.webp",
    })
    expect(
      bareSpritesheetManifest({ ...base, fileName: "pet.png", mimeType: "image/png" })
        .spritesheetPath
    ).toBe("spritesheet.png")
  })

  it("never collides with an installed id and falls back for an unusable name", () => {
    expect(
      bareSpritesheetManifest({ ...base, fileName: "momo.webp", existingIds: ["momo", "momo-2"] })
        .id
    ).toBe("momo-3")
    expect(bareSpritesheetManifest({ ...base, fileName: "宠物.webp" })).toMatchObject({
      id: "pet",
      displayName: "宠物",
    })
    expect(bareSpritesheetManifest({ ...base, fileName: "---.webp" })).toMatchObject({
      id: "pet",
      displayName: "Imported pet",
    })
  })

  it("installs only through the v1 size check", async () => {
    const sheet = new Blob(["sheet"], { type: "image/webp" })
    const manifest = bareSpritesheetManifest({ ...base, fileName: "pebble.webp" })
    await expect(
      validateSpriteV2Import({
        manifest,
        spritesheet: sheet,
        readImageDimensions: async () => ({
          width: SPRITE_V2_ATLAS_WIDTH,
          height: SPRITE_V1_ATLAS_HEIGHT,
        }),
      })
    ).resolves.toMatchObject({ id: "pebble", spriteVersionNumber: 1 })
    // A lone 1536x2288 sheet is a v2 export missing its manifest, not a v1 pet.
    await expect(
      validateSpriteV2Import({
        manifest,
        spritesheet: sheet,
        readImageDimensions: readValidDimensions,
      })
    ).rejects.toMatchObject({ code: "bad-dimensions" })
  })
})
