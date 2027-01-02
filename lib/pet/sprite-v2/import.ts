import { sha256Hex } from "@/lib/perf/digest"
import catalog from "@/public/pets/catalog.json"
import type { PetHitRegions } from "@/lib/pet/interaction/hit-zones"

// Codex pet atlases are 8 columns of 192×208 cells. A v1 pet (OpenAI's
// `hatch-pet` contract, whose `pet.json` omits `spriteVersionNumber`) has the
// nine state rows idle, running-right, running-left, waving, jumping, failed,
// waiting, running and review: 1536×1872, the size ChatGPT web also takes. A v2
// pet keeps those nine rows and adds two rows of sixteen look directions, and
// says so with `spriteVersionNumber: 2`: 1536×2288. The version decides the row
// count, so a manifest and an image that disagree are refused.
export const SPRITE_V2_ATLAS_WIDTH = 1536
export const SPRITE_V2_ATLAS_HEIGHT = 2288
export const SPRITE_V1_ATLAS_HEIGHT = 1872
export const MAX_SPRITE_V2_ATLAS_BYTES = 25 * 1024 * 1024

export type SpriteVersionNumber = 1 | 2
export type SpriteAtlasRows = 9 | 11

/** The atlas rows a pack of `version` carries: 9 state rows, plus 2 look rows in v2. */
export function spriteAtlasRowsFor(version: SpriteVersionNumber): SpriteAtlasRows {
  return version === 1 ? 9 : 11
}

const ATLAS_HEIGHT_BY_VERSION: Record<SpriteVersionNumber, number> = {
  1: SPRITE_V1_ATLAS_HEIGHT,
  2: SPRITE_V2_ATLAS_HEIGHT,
}

const MAX_ID_LENGTH = 64
const MAX_DISPLAY_NAME_LENGTH = 100
const MAX_DESCRIPTION_LENGTH = 500
const SPRITESHEET_MIME_BY_PATH = {
  "spritesheet.png": "image/png",
  "spritesheet.webp": "image/webp",
} as const

/** Distinct, user-actionable reasons an import can fail. */
export type SpriteV2ImportErrorCode =
  "bad-manifest" | "bad-format" | "too-large" | "already-installed" | "bad-dimensions" | "storage"

/**
 * Typed import failure carrying a stable `code`, so the import UI can surface a
 * specific translated reason instead of collapsing every failure into one
 * generic message. The `message` stays developer-facing (English, for logs).
 */
export class SpriteV2ImportError extends Error {
  constructor(
    readonly code: SpriteV2ImportErrorCode,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options)
    this.name = "SpriteV2ImportError"
  }
}

export interface SpriteV2Manifest {
  id: string
  displayName: string
  description: string
  spriteVersionNumber: SpriteVersionNumber
  spritesheetPath: keyof typeof SPRITESHEET_MIME_BY_PATH
}

export interface SpriteV2InstallPayload {
  id: string
  displayName: string
  description: string
  spriteVersionNumber: SpriteVersionNumber
  spritesheet: Blob
}

export interface SpriteAnimation {
  row: number
  durations: readonly number[]
  frames?: readonly number[]
  fixedFrame?: number
  stillFrame?: number
}

export interface SpriteProfile {
  id: string
  folder: string
  displayName: string
  description: string
  spritesheetPath: string
  spriteVersionNumber: number
  sha256: string
  hitZones: PetHitRegions
  animations: Partial<Record<string, SpriteAnimation>>
}

export const BUILTIN_SPRITES: readonly SpriteProfile[] = catalog.sprites

/** An arbitrary imported slug alone never opts into extra atlas cells. */
export async function resolveSpriteProfile(
  pack: Pick<SpriteV2InstallPayload, "id" | "spriteVersionNumber" | "spritesheet"> | undefined
): Promise<SpriteProfile | undefined> {
  if (!pack) return
  const profile = BUILTIN_SPRITES.find(
    (entry) => entry.id === pack.id && entry.spriteVersionNumber === pack.spriteVersionNumber
  )
  if (!profile) return
  const bytes = new Uint8Array(await pack.spritesheet.arrayBuffer())
  if ((await sha256Hex(bytes)) === profile.sha256) return profile
}

/** A ZIP is just a transport for the same manifest/sheet pair the picker takes. */
export async function spriteFilesFromZip(archive: Blob): Promise<File[]> {
  const { extractMediaPackZip } = await import("@/lib/pet/media-packs/import")
  const entries = await extractMediaPackZip(archive)
  const manifests = entries.filter((e) => /(?:^|\/)pet\.json$/i.test(e.path))
  if (manifests.length !== 1) throw new SpriteV2ImportError("bad-manifest", "Expected one pet.json")
  const folder = manifests[0].path.slice(0, -"pet.json".length)
  const sheets = entries.filter(
    (e) =>
      e.path.startsWith(folder) && /^spritesheet\.(png|webp)$/i.test(e.path.slice(folder.length))
  )
  if (sheets.length !== 1)
    throw new SpriteV2ImportError("bad-manifest", "Expected one sheet next to pet.json")
  const sheet = sheets[0]
  const name = sheet.path.slice(folder.length)
  return [
    new File([manifests[0].blob], "pet.json", { type: "application/json" }),
    new File([sheet.blob], name, { type: /\.webp$/i.test(name) ? "image/webp" : "image/png" }),
  ]
}

export type ImageDimensionReader = (image: Blob) => Promise<{ width: number; height: number }>

export interface ValidateSpriteV2ImportOptions {
  manifest: unknown
  spritesheet: Blob
  readImageDimensions: ImageDimensionReader
  existingIds?: Iterable<string>
}

/** IDs are filesystem-safe slugs and stay stable across storage and settings. */
export function isValidSpritePackId(id: string): boolean {
  return id.length <= MAX_ID_LENGTH && /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/.test(id)
}

const SPRITESHEET_PATH_BY_MIME: Record<string, SpriteV2Manifest["spritesheetPath"]> = {
  "image/png": "spritesheet.png",
  "image/webp": "spritesheet.webp",
}

export interface BareSpritesheetManifestInput {
  /** The picked file's name, e.g. `Pebble.webp`; it names the pack. */
  fileName: string
  /** The picked file's MIME type; it picks `spritesheetPath`. */
  mimeType: string
  /** Installed pack ids, so the derived id never collides. */
  existingIds: Iterable<string>
  /** Display name when the file name yields none (translated by the caller). */
  fallbackName: string
  /** The pack description, which a bare sheet does not carry (translated by the caller). */
  description: string
}

/**
 * The manifest a sprite sheet picked WITHOUT a `pet.json` installs under: a
 * single image, as ChatGPT web takes and hands back, read as a v1 pet (OpenAI's
 * 8×9 `hatch-pet` layout, the only one published for that size). The result
 * goes through `validateSpriteV2Import` like any other manifest, so the image
 * must still be exactly 1536×1872.
 */
export function bareSpritesheetManifest(input: BareSpritesheetManifestInput): SpriteV2Manifest {
  const stem = input.fileName.replace(/\.[^.]*$/, "")
  const base =
    stem
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, MAX_ID_LENGTH - 4)
      .replace(/-+$/, "") || "pet"
  const taken = new Set(input.existingIds)
  let id = base
  for (let n = 2; taken.has(id); n += 1) id = `${base}-${n}`
  const displayName =
    stem.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_DISPLAY_NAME_LENGTH) ||
    input.fallbackName
  return {
    id,
    displayName,
    description: input.description.slice(0, MAX_DESCRIPTION_LENGTH),
    spriteVersionNumber: 1,
    // An unsupported type maps to the PNG path, and validation then refuses it
    // as `bad-format` with the same message a mismatched package gets.
    spritesheetPath: SPRITESHEET_PATH_BY_MIME[input.mimeType] ?? "spritesheet.png",
  }
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new SpriteV2ImportError("bad-manifest", "Pet sprite manifest must be an object")
  }
  return value as Record<string, unknown>
}

function boundedText(
  value: unknown,
  field: "displayName" | "description",
  maxLength: number
): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maxLength) {
    throw new SpriteV2ImportError("bad-manifest", `Invalid manifest.${field}`)
  }
  return value.trim()
}

function parseManifest(value: unknown): SpriteV2Manifest {
  const raw = record(value)
  if (typeof raw.id !== "string" || !isValidSpritePackId(raw.id)) {
    throw new SpriteV2ImportError(
      "bad-manifest",
      "Invalid manifest.id: use a lowercase slug up to 64 characters"
    )
  }
  const displayName = boundedText(raw.displayName, "displayName", MAX_DISPLAY_NAME_LENGTH)
  const description = boundedText(raw.description, "description", MAX_DESCRIPTION_LENGTH)
  // v1 packages written by OpenAI's `hatch-pet` skill carry no version field.
  const spriteVersionNumber = raw.spriteVersionNumber ?? 1
  if (spriteVersionNumber !== 1 && spriteVersionNumber !== 2) {
    throw new SpriteV2ImportError(
      "bad-manifest",
      "Invalid manifest.spriteVersionNumber: expected 1, 2 or omitted"
    )
  }
  if (raw.spritesheetPath !== "spritesheet.png" && raw.spritesheetPath !== "spritesheet.webp") {
    throw new SpriteV2ImportError(
      "bad-manifest",
      "Invalid manifest.spritesheetPath: expected spritesheet.png or spritesheet.webp"
    )
  }
  return {
    id: raw.id,
    displayName,
    description,
    spriteVersionNumber,
    spritesheetPath: raw.spritesheetPath,
  }
}

/**
 * Validate untrusted Codex pet files before they cross the persistence boundary.
 * Image decoding is injected so browser, Tauri, and tests can provide their own
 * safe decoder without coupling this pure validation module to DOM APIs.
 */
export async function validateSpriteV2Import(
  options: ValidateSpriteV2ImportOptions
): Promise<SpriteV2InstallPayload> {
  const manifest = parseManifest(options.manifest)
  const expectedMime = SPRITESHEET_MIME_BY_PATH[manifest.spritesheetPath]
  if (options.spritesheet.type !== "image/png" && options.spritesheet.type !== "image/webp") {
    throw new SpriteV2ImportError(
      "bad-format",
      "Unsupported spritesheet MIME type: expected image/png or image/webp"
    )
  }
  if (options.spritesheet.type !== expectedMime) {
    throw new SpriteV2ImportError(
      "bad-format",
      "Spritesheet MIME type does not match manifest.spritesheetPath"
    )
  }
  if (options.spritesheet.size === 0) {
    throw new SpriteV2ImportError("bad-format", "Spritesheet must not be empty")
  }
  if (options.spritesheet.size > MAX_SPRITE_V2_ATLAS_BYTES) {
    throw new SpriteV2ImportError("too-large", "Spritesheet exceeds the 25 MiB limit")
  }
  if (options.existingIds && new Set(options.existingIds).has(manifest.id)) {
    throw new SpriteV2ImportError(
      "already-installed",
      `Pet sprite pack '${manifest.id}' is already installed`
    )
  }

  let dimensions: { width: number; height: number }
  try {
    dimensions = await options.readImageDimensions(options.spritesheet)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new SpriteV2ImportError(
      "bad-dimensions",
      `Unable to read spritesheet dimensions: ${detail}`
    )
  }
  if (!Number.isFinite(dimensions.width) || !Number.isFinite(dimensions.height)) {
    throw new SpriteV2ImportError(
      "bad-dimensions",
      "Spritesheet decoder returned invalid dimensions"
    )
  }
  const expectedHeight = ATLAS_HEIGHT_BY_VERSION[manifest.spriteVersionNumber]
  if (dimensions.width !== SPRITE_V2_ATLAS_WIDTH || dimensions.height !== expectedHeight) {
    throw new SpriteV2ImportError(
      "bad-dimensions",
      `Invalid spritesheet dimensions ${dimensions.width}x${dimensions.height}; a v${manifest.spriteVersionNumber} pet expects ${SPRITE_V2_ATLAS_WIDTH}x${expectedHeight}`
    )
  }

  return {
    id: manifest.id,
    displayName: manifest.displayName,
    description: manifest.description,
    spriteVersionNumber: manifest.spriteVersionNumber,
    spritesheet: options.spritesheet,
  }
}
