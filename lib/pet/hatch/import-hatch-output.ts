// Import the sprite pet a `$hatch-pet` agent produced (ADR-0058 D21): read
// its two files from the directory the agent reported, install them through
// the same importer the appearance settings use, and make the pack the pet's
// look.
//
// The files are read through the root-confined workspace read: the reported
// directory is the root and each file a plain name inside it, so nothing
// outside that directory, and no name but the two found, is ever read. When
// the agent ran on another machine the directory is not on this one; the read
// fails and the person imports the files by hand.

import { readWorkspaceFileBase64 } from "@/lib/files/workspace-fs"
import type { PetSpritePackRow } from "@/lib/db/pet-sprite-packs"
import { updatePetSettings } from "@/lib/pet/settings-sync"
import { SpriteV2ImportError, type SpriteV2ImportErrorCode } from "@/lib/pet/sprite-v2/import"
import { installSpritePack, type SpritePackFiles } from "@/lib/pet/sprite-v2/install"
import type { HatchOutput } from "./hatch-output"

/** `pet.json` is a few lines of metadata. */
export const MAX_HATCH_MANIFEST_BYTES = 64 * 1024
/**
 * The host's own read cap. Read up to it rather than to the 25 MiB atlas limit,
 * so an atlas slightly over that limit is refused by the importer as
 * `too-large` instead of reading as unreadable.
 */
export const MAX_HATCH_ATLAS_READ_BYTES = 32 * 1024 * 1024

export type HatchImportFailure =
  /** The files could not be read on this device. */
  | { code: "unreadable" }
  /** The importer refused them. */
  | { code: SpriteV2ImportErrorCode }
  /** Anything else went wrong while installing. */
  | { code: "invalid" }

export class HatchImportError extends Error {
  constructor(
    readonly failure: HatchImportFailure,
    options?: { cause?: unknown }
  ) {
    super(`hatch import failed: ${failure.code}`, options)
    this.name = "HatchImportError"
  }
}

export interface ImportHatchOutputDeps {
  readBase64: (root: string, relPath: string, maxBytes: number) => Promise<string>
  install: (files: SpritePackFiles) => Promise<PetSpritePackRow>
  activate: (packId: string) => Promise<unknown>
}

const DEFAULT_DEPS: ImportHatchOutputDeps = {
  readBase64: (root, relPath, maxBytes) => readWorkspaceFileBase64(root, relPath, maxBytes),
  install: installSpritePack,
  activate: (packId) =>
    updatePetSettings((latest) => ({ ...latest, skinId: "sprite-v2", activeSpritePackId: packId })),
}

function decodeBase64(data: string): Uint8Array<ArrayBuffer> {
  const binary = atob(data)
  const bytes = new Uint8Array(new ArrayBuffer(binary.length))
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

function atlasMime(name: string): string {
  return /\.png$/i.test(name) ? "image/png" : "image/webp"
}

/**
 * Install the hatched pet and select it. Throws `HatchImportError`; nothing
 * is installed unless both files read and validate.
 */
export async function importHatchOutput(
  output: HatchOutput,
  sheetLabels: SpritePackFiles["sheetLabels"],
  deps: ImportHatchOutputDeps = DEFAULT_DEPS
): Promise<PetSpritePackRow> {
  let manifestText: string
  let atlasBytes: Uint8Array<ArrayBuffer>
  try {
    manifestText = new TextDecoder().decode(
      decodeBase64(await deps.readBase64(output.dir, output.manifestName, MAX_HATCH_MANIFEST_BYTES))
    )
    atlasBytes = decodeBase64(
      await deps.readBase64(output.dir, output.atlasName, MAX_HATCH_ATLAS_READ_BYTES)
    )
  } catch (error) {
    throw new HatchImportError({ code: "unreadable" }, { cause: error })
  }
  let installed: PetSpritePackRow
  try {
    installed = await deps.install({
      manifestText,
      spritesheet: new File([atlasBytes], output.atlasName, { type: atlasMime(output.atlasName) }),
      sheetLabels,
    })
  } catch (error) {
    throw new HatchImportError(
      error instanceof SpriteV2ImportError ? { code: error.code } : { code: "invalid" },
      { cause: error }
    )
  }
  await deps.activate(installed.id)
  return installed
}
