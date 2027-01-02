import { z } from "zod"

export const MAX_MEDIA_PACK_BYTES = 128 * 1024 * 1024
export const MAX_MEDIA_PACK_FILES = 5000
export const MAX_MEDIA_FRAMES = 5000

export const mediaPathSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (path) =>
      !path.startsWith("/") &&
      !path.includes("\\") &&
      !path.includes(":") &&
      !path.includes("\0") &&
      !path.split("/").some((part) => part === ".." || part === "." || !part)
  )
const ratio = z.number().min(0).max(1)
const region = z
  .tuple([ratio, ratio, ratio, ratio])
  .refine(([x, y, right, bottom]) => x < right && y < bottom)
export const hitRegionsSchema = z.object({
  head: region.optional(),
  belly: region.optional(),
  tail: region.optional(),
})
const interval = z.number().int().min(250).max(3600000)
const intervalRange = z.tuple([interval, interval]).refine(([min, max]) => min <= max)
const clipBase = { loop: z.boolean(), noMirror: z.boolean().optional() }
const timedClip = {
  ...clipBase,
  stillFrame: z.number().int().nonnegative().optional(),
  frameDurationsMs: z.array(z.number().min(16).max(60000)).max(MAX_MEDIA_FRAMES).optional(),
}
export const mediaClipSchema = z
  .discriminatedUnion("kind", [
    z.object({ ...clipBase, kind: z.literal("video"), file: mediaPathSchema }),
    z.object({
      ...timedClip,
      kind: z.literal("frames"),
      frames: z.array(mediaPathSchema).min(1).max(MAX_MEDIA_FRAMES),
      frameMs: z.number().min(16).max(2000),
    }),
    z.object({
      ...timedClip,
      kind: z.literal("atlas"),
      file: mediaPathSchema,
      frameWidth: z.number().int().min(1).max(1024),
      frameHeight: z.number().int().min(1).max(1024),
      columns: z.number().int().min(1).max(32),
      frameCount: z.number().int().min(1).max(360),
      frameMs: z.number().min(16).max(2000),
    }),
  ])
  .refine((clip) => {
    if (clip.kind === "video") return true
    const count = clip.kind === "frames" ? clip.frames.length : clip.frameCount
    return (
      (clip.stillFrame ?? 0) < count &&
      (!clip.frameDurationsMs || clip.frameDurationsMs.length === count)
    )
  }, "Timing must match the frame count")
export const mediaManifestSchema = z
  .object({
    version: z.literal(1),
    displayName: z.string().min(1).max(200),
    width: z.number().int().min(1).max(4096),
    height: z.number().int().min(1).max(4096),
    source: z.enum(["dsh-video", "dsh-frames", "cognia"]),
    clips: z
      .record(z.string().min(1).max(256), mediaClipSchema)
      .refine((clips) => Object.keys(clips).length > 0 && Object.keys(clips).length <= 256),
    states: z.record(z.string().max(64), z.array(z.string().max(256)).min(1).max(256)),
    hitZones: hitRegionsSchema.optional(),
    interactionCooldownMs: z.number().int().min(0).max(60000).optional(),
    idleMicroIntervalsMs: z
      .object({
        normal: intervalRange,
        quiet: intervalRange.optional(),
        lively: intervalRange.optional(),
      })
      .optional(),
    ambientWeights: z.array(z.number().min(0).max(1000000)).max(256).optional(),
    ambient: z.array(z.string().max(256)).max(256).default([]),
  })
  .superRefine((value, ctx) => {
    if (value.ambientWeights && value.ambientWeights.length !== value.ambient.length)
      ctx.addIssue({ code: "custom", message: "Expected a weight per ambient animation" })
    if (!value.states.idle?.length)
      ctx.addIssue({ code: "custom", message: "Missing idle animation" })
    for (const id of [...Object.values(value.states).flat(), ...value.ambient])
      if (!Object.hasOwn(value.clips, id))
        ctx.addIssue({ code: "custom", message: "Unknown animation" })
  })

export type MediaClip = z.infer<typeof mediaClipSchema>
export type MediaPackManifest = z.infer<typeof mediaManifestSchema>
export interface MediaFileEntry {
  path: string
  blob: Blob
}
export interface MediaPackAsset {
  id: string
  manifest: MediaPackManifest
  entries: MediaFileEntry[]
  totalBytes: number
  createdAt: number
}

export function clipFiles(clip: MediaClip): string[] {
  return clip.kind === "frames" ? clip.frames : [clip.file]
}

export function referencedMediaFiles(manifest: MediaPackManifest): string[] {
  return [...new Set(Object.values(manifest.clips).flatMap(clipFiles))]
}

export function validateMediaAsset(value: unknown): value is MediaPackAsset {
  if (!value || typeof value !== "object") return false
  const asset = value as MediaPackAsset
  const parsed = mediaManifestSchema.safeParse(asset.manifest)
  if (
    !parsed.success ||
    !/^mp_[a-zA-Z0-9_-]{1,100}$/.test(asset.id) ||
    !Array.isArray(asset.entries) ||
    asset.entries.length > MAX_MEDIA_PACK_FILES
  )
    return false
  const paths = new Set<string>()
  let bytes = 0
  for (const entry of asset.entries) {
    if (
      !entry ||
      typeof entry !== "object" ||
      !mediaPathSchema.safeParse(entry.path).success ||
      !(entry.blob instanceof Blob) ||
      paths.has(entry.path)
    )
      return false
    paths.add(entry.path)
    bytes += entry.blob.size
    if (bytes > MAX_MEDIA_PACK_BYTES) return false
  }
  return (
    bytes === asset.totalBytes &&
    Number.isFinite(asset.createdAt) &&
    referencedMediaFiles(parsed.data).every((path) => paths.has(path))
  )
}
