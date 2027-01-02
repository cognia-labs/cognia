import {
  activateAccountDatabase,
  clearAccountDatabaseSelection,
  DatabaseScopeChangedError,
} from "@/lib/db/schema"
import { SpriteV2ImportError } from "@/lib/pet/sprite-v2/import"
import {
  HatchImportError,
  MAX_HATCH_ATLAS_READ_BYTES,
  MAX_HATCH_MANIFEST_BYTES,
  importHatchOutput,
  type ImportHatchOutputDeps,
} from "./import-hatch-output"

const output = { dir: "/pets/fox", manifestName: "pet.json", atlasName: "spritesheet.png" }
const labels = { fallbackName: "Imported pet", description: "From a sheet." }
const toBase64 = (text: string) => Buffer.from(text, "utf8").toString("base64")

function deps(
  overrides: Partial<ImportHatchOutputDeps> = {}
): jest.Mocked<Required<ImportHatchOutputDeps>> {
  return {
    readBase64: jest.fn(async (_root: string, relPath: string) =>
      toBase64(relPath === "pet.json" ? '{"id":"fox"}' : "PNGDATA")
    ),
    install: jest.fn(async () => ({ id: "fox", displayName: "Fox" }) as never),
    activate: jest.fn(async () => true),
    ...overrides,
  } as jest.Mocked<Required<ImportHatchOutputDeps>>
}

describe("importHatchOutput", () => {
  it("reads both files inside the reported directory, installs them and selects the pack", async () => {
    const d = deps()
    const installed = await importHatchOutput(output, labels, d)
    expect(installed).toMatchObject({ id: "fox", applied: true })
    expect(d.readBase64).toHaveBeenCalledWith("/pets/fox", "pet.json", MAX_HATCH_MANIFEST_BYTES)
    expect(d.readBase64).toHaveBeenCalledWith(
      "/pets/fox",
      "spritesheet.png",
      MAX_HATCH_ATLAS_READ_BYTES
    )
    const files = d.install.mock.calls[0]![0]
    expect(files.manifestText).toBe('{"id":"fox"}')
    expect(files.spritesheet.name).toBe("spritesheet.png")
    expect(files.spritesheet.type).toBe("image/png")
    expect(Buffer.from(await files.spritesheet.arrayBuffer()).toString()).toBe("PNGDATA")
    expect(files.sheetLabels).toBe(labels)
    expect(d.activate).toHaveBeenCalledWith("fox")
  })

  it("says the files are unreadable when this device cannot read them, installing nothing", async () => {
    const d = deps({
      readBase64: jest.fn(async () => {
        throw new Error("canonicalize root /pets/fox: No such file or directory")
      }),
    })
    const error = await importHatchOutput(output, labels, d).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(HatchImportError)
    expect((error as HatchImportError).failure).toEqual({ code: "unreadable" })
    expect(d.install).not.toHaveBeenCalled()
    expect(d.activate).not.toHaveBeenCalled()
  })

  it("passes on the importer's reason, and an unknown failure as invalid", async () => {
    const refused = deps({
      install: jest.fn(async () => {
        throw new SpriteV2ImportError("already-installed", "dup")
      }),
    })
    await expect(importHatchOutput(output, labels, refused)).rejects.toMatchObject({
      failure: { code: "already-installed" },
    })
    expect(refused.activate).not.toHaveBeenCalled()

    const broken = deps({
      install: jest.fn(async () => {
        throw new Error("db closed")
      }),
    })
    await expect(importHatchOutput(output, labels, broken)).rejects.toMatchObject({
      failure: { code: "invalid" },
    })
  })

  it("types a WebP atlas as WebP", async () => {
    const d = deps()
    await importHatchOutput({ ...output, atlasName: "spritesheet.webp" }, labels, d)
    expect(d.install.mock.calls[0]![0].spritesheet.type).toBe("image/webp")
  })
})

it("keeps the installation result distinct from a failed selection", async () => {
  const d = deps()
  d.activate.mockRejectedValueOnce(new Error("Quota exceeded"))
  await expect(importHatchOutput(output, labels, d)).resolves.toMatchObject({
    id: "fox",
    displayName: "Fox",
    applied: false,
  })
  expect(d.install).toHaveBeenCalledTimes(1)
})

it.each(["read", "install"])("does not carry a delayed %s into another account", async (step) => {
  const d = deps()
  if (step === "read")
    d.readBase64.mockImplementationOnce(async () => {
      activateAccountDatabase("acct_hatch_other")
      return toBase64('{"id":"fox"}')
    })
  else
    d.install.mockImplementationOnce(async () => {
      activateAccountDatabase("acct_hatch_other")
      return { id: "fox" } as never
    })
  try {
    await expect(importHatchOutput(output, labels, d)).rejects.toBeInstanceOf(
      DatabaseScopeChangedError
    )
    if (step === "read") expect(d.install).not.toHaveBeenCalled()
    expect(d.activate).not.toHaveBeenCalled()
  } finally {
    clearAccountDatabaseSelection()
  }
})
