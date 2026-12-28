/**
 * Turning selected frames into skill resources, and linking them from the body.
 *
 * The naming is `assets/recording-step-###.png`, three-digit zero-padded so a
 * directory listing sorts in step order past 99. The prefix distinguishes these
 * from resources a user added by hand — deleting a recording's frames should not
 * take their screenshots with it.
 *
 * Links are inserted **under the step they belong to** rather than appended in a
 * block: a skill body where every image sits at the bottom tells the reader
 * nothing about which step it illustrates.
 */

import type { SkillResourceDraft } from "@/lib/db/skill-resources"

import { includedSteps, type RecordedStepView } from "./step-model"

export const MAX_PROMOTED_SCREENSHOTS = 24
export const ASSET_PREFIX = "recording-step"

export type ScreenshotResourceDraft = Omit<SkillResourceDraft, "skillId"> & PromotedAsset

export interface PromotedAsset {
  /** The step whose frame this is. */
  seq: number
  stepIndex: number
  assetId: string
  path: string
  name: string
}

export function assetFileName(index: number): string {
  return `${ASSET_PREFIX}-${String(index + 1).padStart(3, "0")}.png`
}

/**
 * Which frames to promote, in timeline order.
 *
 * Capped: a 400-step recording would otherwise put hundreds of megabytes of
 * base64 into IndexedDB, and a skill nobody can open is not a useful artifact.
 * The cap is reported so the UI can say what was left out.
 *
 * `numbered` are the steps the draft numbers, in its order. The timeline may
 * have changed since it was written, and a frame next to another step's text
 * is worse than none.
 */
export function planPromotion(
  views: readonly RecordedStepView[],
  max: number = MAX_PROMOTED_SCREENSHOTS,
  numbered: readonly number[] = includedSteps(views).map((view) => view.seq)
): { assets: PromotedAsset[]; skipped: number } {
  const assets: PromotedAsset[] = []
  let skipped = 0
  for (const view of includedSteps(views)) {
    const assetId = view.captured?.assetId
    if (!view.screenshotSelected || !assetId) continue
    const stepIndex = numbered.indexOf(view.seq)
    if (stepIndex === -1 || assets.length >= max) {
      skipped++
      continue
    }
    const name = assetFileName(stepIndex)
    assets.push({ seq: view.seq, stepIndex, assetId, name, path: `assets/${name}` })
  }
  return { assets, skipped }
}

/** Pair each planned asset with its base64 bytes, fetched by the caller. */
export function buildResourceDrafts(
  assets: readonly PromotedAsset[],
  bytesById: ReadonlyMap<string, string>
): ScreenshotResourceDraft[] {
  const drafts: ScreenshotResourceDraft[] = []
  for (const asset of assets) {
    const content = bytesById.get(asset.assetId)
    // A frame we could not read is skipped rather than written empty: an
    // `<img>` pointing at a zero-byte resource is worse than no image.
    if (!content) continue
    drafts.push({
      kind: "asset",
      ...asset,
      content,
      encoding: "base64",
      mimeType: "image/png",
    })
  }
  return drafts
}

const STEP_LINE = /^([ \t]*)(\d+)[.)]\s+/
const RECORDED_IMAGE = /^[ \t]*!\[[^\]]*\]\(assets\/recording-step-\d{3,}\.png\)[ \t]*$/

/**
 * Insert relative image links under the numbered steps in `## Steps`.
 *
 * Matching is positional — the Nth numbered line gets the asset planned for the
 * Nth included step — because the model rewrites step text freely but preserves
 * the ordering it was given. Anything beyond the assets we have is left alone.
 */
export function injectImageLinks<T extends PromotedAsset>(
  markdown: string,
  assets: readonly T[],
  altFor: (index: number) => string,
  onLinked?: (asset: T) => void
): string {
  const eol = markdown.includes("\r\n") ? "\r\n" : "\n"
  const lines = markdown.split(/\r?\n/)
  const out: string[] = []
  const byStep = new Map(assets.map((asset) => [asset.stepIndex, asset]))
  let inSteps = false
  let indent: string | undefined
  let stepIndex = 0
  let fence: string | undefined

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const marker = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence || marker) {
      if (!fence) fence = marker?.[1]
      else if (marker?.[1].startsWith(fence) && !marker[2].trim()) fence = undefined
      out.push(line)
      continue
    }
    if (line === "" && lines[i + 2] === "" && RECORDED_IMAGE.test(lines[i + 1])) {
      i += 2
      continue
    }
    if (RECORDED_IMAGE.test(line)) continue
    if (/^##?\s+/.test(line)) {
      // `## Steps` is the only section whose numbered lines are steps; the same
      // pattern in `## Verify` is a checklist.
      inSteps = /^##\s+(?:steps|步骤)\s*$/i.test(line)
      out.push(line)
      continue
    }
    out.push(line)
    if (!inSteps) continue
    const match = STEP_LINE.exec(line)
    if (!match) continue
    indent ??= match[1]
    if (match[1] !== indent) continue
    const padding = " ".repeat(match[2].length + 2)
    const asset = byStep.get(stepIndex++)
    if (!asset) continue
    out.push("", `${indent}${padding}![${altFor(asset.stepIndex)}](${asset.path})`, "")
    onLinked?.(asset)
  }
  return out.join(eol)
}
