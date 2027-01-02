/**
 * `find_text` / `click_text` — OCR-assisted screen interaction (ADR-0020 ⇄
 * ADR-0024 bridge). Read a frame through the gated automation pipeline, run it
 * through OCR (which returns per-block bounding boxes), then either report the
 * matching blocks with their coordinates (`findScreenText`) or click the one
 * block the caller named (`clickScreenText`).
 *
 * Finding is generous and lists every candidate. Clicking is not: a block has
 * to read exactly the text asked for, and several such blocks need an explicit
 * `occurrence`. A partial match can be the opposite of what was meant ("Send"
 * in "Don't Send"), and a line that contains the word among others gives no
 * position for the word itself.
 */

import { OcrError } from "@cognia/ocr/errors"
import { requireSentAction } from "./action-outcome"
import { desktop, type CallContext } from "./client"
import { extractWithOcrPort } from "./ocr-screen"
import type { Screenshot, ScreenshotOpts } from "./types"
import type { OcrInput, OcrResult } from "@cognia/plugin-contract/types/ocr/index"
import {
  publishComputerUseActivity,
  publishComputerUsePipFrame,
  suppressComputerUsePipForCapture,
} from "./computer-use-pip"
import type {
  AppOcrState,
  ClickScreenTextResult,
  FindScreenTextResult,
  ScreenTextMatch,
} from "@cognia/plugin-contract/lib/automation/ocr-click"
export type {
  AppOcrState,
  ClickScreenTextResult,
  FindScreenTextResult,
  ScreenTextMatch,
} from "@cognia/plugin-contract/lib/automation/ocr-click"

export interface OcrClickDeps {
  screenshot: typeof desktop.screenshot
  extract: (input: OcrInput) => Promise<OcrResult>
  zoom?: typeof desktop.zoom
  performAction?: typeof desktop.performAction
}

export interface FindScreenTextArgs {
  /** App-bound OCR uses the host-held revision frame and canonical pixel actions. */
  state?: AppOcrState
  /** Substring to locate (case-insensitive, whitespace-collapsed). Omit to list all blocks. */
  query?: string
  ctx?: CallContext
  signal?: AbortSignal
  languages?: string[]
  opts?: ScreenshotOpts
}

export interface ClickScreenTextArgs {
  /** The revision whose host-held frame is read, and that the click is bound to. */
  state: AppOcrState
  /** The text one block reads exactly (case-insensitive, whitespace-collapsed). */
  query: string
  /** 1-based match in reading order; required when several blocks read the same. */
  occurrence?: number
  button?: "left" | "right" | "middle"
  doubleClick?: boolean
  ctx?: CallContext
  signal?: AbortSignal
  languages?: string[]
}

function checkCancelled(signal?: AbortSignal) {
  if (signal?.aborted) throw new OcrError("aborted", "ocr-click", "Screen OCR cancelled.")
}

function mimeForFormat(format: Screenshot["format"]): string {
  return format === "jpeg" ? "image/jpeg" : "image/png"
}

/** Collapse whitespace + lowercase for forgiving substring matching. */
function norm(value: string): string {
  return value.replace(/\s+/g, " ").trim().toLowerCase()
}

/**
 * The first page's blocks, scaled by `fx` and `fy`. The center names the pixel
 * that contains it, so a block at the right or bottom edge stays inside.
 */
function scaleBlocks(result: OcrResult, fx: number, fy: number): ScreenTextMatch[] {
  return (result.pages[0]?.blocks ?? []).flatMap((block) => {
    if (!block.bbox) return []
    const x = block.bbox.x * fx
    const y = block.bbox.y * fy
    const width = block.bbox.width * fx
    const height = block.bbox.height * fy
    return {
      text: block.text,
      bbox: {
        x: Math.round(x),
        y: Math.round(y),
        width: Math.round(width),
        height: Math.round(height),
      },
      center: { x: Math.floor(x + width / 2), y: Math.floor(y + height / 2) },
      confidence: block.confidence,
    }
  })
}

/**
 * Map the first OCR page's blocks into screen-space matches. The scale accounts
 * for both provider-side rasterization and the Rust screenshot downscale.
 */
export function blocksToScreenMatches(result: OcrResult, shot: Screenshot): ScreenTextMatch[] {
  const page = result.pages[0]
  return scaleBlocks(
    result,
    (shot.sourceWidth ?? shot.width) / (page?.width || shot.width || 1),
    (shot.sourceHeight ?? shot.height) / (page?.height || shot.height || 1)
  )
}

/**
 * Rank matches for `query`: exact > prefix > substring, then reading order
 * (top-to-bottom, left-to-right). Non-matching blocks drop. How sure the OCR is
 * of a text says nothing about which of two equal texts is meant.
 */
export function rankMatches(blocks: ScreenTextMatch[], query: string): ScreenTextMatch[] {
  const q = norm(query)
  if (!q) return blocks
  const scored: Array<{ block: ScreenTextMatch; score: number }> = []
  for (const block of blocks) {
    const t = norm(block.text)
    let score = -1
    if (t === q) score = 3
    else if (t.startsWith(q)) score = 2
    else if (t.includes(q)) score = 1
    if (score < 0) continue
    scored.push({ block, score })
  }
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.block.center.y - b.block.center.y ||
      a.block.center.x - b.block.center.x
  )
  return scored.map((s) => s.block)
}

interface ScreenTextRead {
  providerId: string
  blocks: ScreenTextMatch[]
  /** Blocks whose center lies outside the app's frame: readable, not usable. */
  offFrame: ScreenTextMatch[]
  capture: FindScreenTextResult["capture"]
}

/** Capture (or take the revision's frame), OCR, and map every block. */
async function readScreenText(
  deps: OcrClickDeps,
  args: FindScreenTextArgs,
  ctx: CallContext
): Promise<ScreenTextRead> {
  checkCancelled(args.signal)
  let shot: Screenshot
  let frame: Awaited<ReturnType<typeof desktop.zoom>> | undefined
  if (args.state) {
    if (!deps.zoom || args.opts?.region || args.opts?.monitorId) {
      throw new OcrError(
        "invalid_input",
        "ocr-click",
        "App OCR requires a revision frame without monitor/crop overrides"
      )
    }
    const state = args.state
    const zoomed = await deps.zoom(
      state,
      { x: 0, y: 0, width: state.surface.pixelWidth, height: state.surface.pixelHeight },
      ctx,
      args.signal
    )
    if (
      zoomed.sessionId !== state.sessionId ||
      zoomed.lineageId !== state.lineageId ||
      zoomed.revision !== state.revision ||
      !Number.isFinite(zoomed.scale) ||
      zoomed.scale <= 0
    ) {
      throw new OcrError(
        "invalid_input",
        "ocr-click",
        "OCR frame does not match the requested app revision"
      )
    }
    if (
      !zoomed.surface ||
      zoomed.surface.pixelWidth !== state.surface.pixelWidth ||
      zoomed.surface.pixelHeight !== state.surface.pixelHeight ||
      zoomed.region.x !== 0 ||
      zoomed.region.y !== 0 ||
      zoomed.region.width !== zoomed.surface.pixelWidth ||
      zoomed.region.height !== zoomed.surface.pixelHeight
    ) {
      throw new OcrError(
        "invalid_input",
        "ocr-click",
        "Host OCR frame geometry is missing or mismatched"
      )
    }
    frame = zoomed
    shot = { ...zoomed.screenshot, sourceWidth: undefined, sourceHeight: undefined }
  } else {
    // Compatibility path for explicit legacy API callers. Model-facing tools
    // require state and never enter whole-monitor capture.
    shot = await deps.screenshot(args.opts ?? {}, ctx, args.signal)
  }
  checkCancelled(args.signal)
  const mimeType = mimeForFormat(shot.format)
  const result = await deps.extract({
    source: { kind: "data-url", dataUrl: `data:${mimeType};base64,${shot.bytes}`, mimeType },
    languages: args.languages,
    ...(args.signal ? { signal: args.signal } : {}),
  })
  checkCancelled(args.signal)
  const surface = frame?.surface
  const page = result.pages[0]
  const located = surface
    ? scaleBlocks(
        result,
        surface.pixelWidth / (page?.width || shot.width || 1),
        surface.pixelHeight / (page?.height || shot.height || 1)
      )
    : blocksToScreenMatches(result, shot)
  if (located.length === 0) {
    throw new OcrError(
      "provider_failed",
      "ocr-click",
      "the OCR provider returned no block geometry — pick a provider with bounding boxes (e.g. tesseract / windows-ocr) under Settings → OCR to use find_text/click_text"
    )
  }
  const inFrame = ({ center }: ScreenTextMatch) =>
    !surface ||
    (center.x >= 0 &&
      center.y >= 0 &&
      center.x < surface.pixelWidth &&
      center.y < surface.pixelHeight)
  // The point the host clicks for this pixel (`session::pixel_to_global_point`):
  // the one under the pixel's centre.
  const along = (origin: number, length: number, pixel: number, pixels: number) =>
    origin + Math.floor(((2 * pixel + 1) * length) / (2 * pixels))
  return {
    providerId: result.providerId,
    blocks: located.filter(inFrame).map((match) =>
      surface
        ? {
            ...match,
            desktopCenter: {
              x: along(
                surface.logicalBounds.x,
                surface.logicalBounds.width,
                match.center.x,
                surface.pixelWidth
              ),
              y: along(
                surface.logicalBounds.y,
                surface.logicalBounds.height,
                match.center.y,
                surface.pixelHeight
              ),
            },
          }
        : match
    ),
    offFrame: located.filter((match) => !inFrame(match)),
    capture: {
      width: args.state?.surface.pixelWidth ?? shot.width,
      height: args.state?.surface.pixelHeight ?? shot.height,
      coordinateSpace: args.state ? "screenshotPixels" : "desktop",
    },
  }
}

/** DI core — list the blocks, ranked when a query is given. */
export async function findScreenTextWith(
  deps: OcrClickDeps,
  args: FindScreenTextArgs = {}
): Promise<FindScreenTextResult> {
  const read = await readScreenText(deps, args, args.ctx ?? { surface: "computerUse" })
  return {
    ok: true,
    providerId: read.providerId,
    matches: args.query ? rankMatches(read.blocks, args.query) : read.blocks,
    capture: read.capture,
  }
}

/** Candidates as the caller can tell them apart: by their text and position. */
function describeMatches(matches: readonly ScreenTextMatch[]): string {
  const shown = matches
    .slice(0, 8)
    .map(({ text, center }) => `${JSON.stringify(text)} at (${center.x}, ${center.y})`)
  return `${shown.join(", ")}${matches.length > shown.length ? ", …" : ""}`
}

/** The one block a click may go to. Anything less certain is an error, never a guess. */
function clickTarget(read: ScreenTextRead, query: string, occurrence?: number): ScreenTextMatch {
  const invalid = (message: string) => new OcrError("invalid_input", "ocr-click", message)
  const wanted = JSON.stringify(query)
  const readsExactly = (match: ScreenTextMatch) => norm(match.text) === norm(query)
  const ranked = rankMatches(read.blocks, query)
  const exact = ranked.filter(readsExactly)
  if (exact.length === 0) {
    if (read.offFrame.some(readsExactly))
      throw invalid(`OCR match for ${wanted} is outside the app frame`)
    throw invalid(
      ranked.length === 0
        ? `no on-screen text matched ${wanted}`
        : `no text block reads exactly ${wanted}. Blocks that contain it: ${describeMatches(ranked)}. ` +
            "Give the whole text of the block to click, or click a point with perform_action."
    )
  }
  if (occurrence === undefined && exact.length > 1)
    throw invalid(
      `${exact.length} blocks read ${wanted}: ${describeMatches(exact)}. ` +
        "Say which one with occurrence (1-based, in this order)."
    )
  const target = exact[(occurrence ?? 1) - 1]
  if (!target)
    throw invalid(
      `there is no match #${occurrence} for ${wanted} (${exact.length} found: ${describeMatches(exact)})`
    )
  return target
}

/** DI core — find the block that reads `query` and click its center. */
export async function clickScreenTextWith(
  deps: OcrClickDeps,
  args: ClickScreenTextArgs
): Promise<ClickScreenTextResult> {
  const ctx = args.ctx ?? { surface: "computerUse" as const }
  if (!norm(args.query))
    throw new OcrError("invalid_input", "ocr-click", "click_text requires a non-empty target")
  if (!deps.performAction)
    throw new OcrError("invalid_input", "ocr-click", "App OCR requires canonical action delivery")
  const { state } = args
  const read = await readScreenText(deps, args, ctx)
  checkCancelled(args.signal)
  const target = clickTarget(read, args.query, args.occurrence)
  // Stamp the resolved coordinate into the CallContext so the per-action policy
  // (ADR-0028 / T5 `clickX`/`clickY`) and audit can see where the click landed.
  const result = await deps.performAction(
    {
      turnToken: state.turnToken,
      strategy: "pixel",
      target: {
        kind: "pixel",
        target: {
          sessionId: state.sessionId,
          lineageId: state.lineageId,
          revision: state.revision,
          point: target.center,
          screenshotWidth: state.surface.pixelWidth,
          screenshotHeight: state.surface.pixelHeight,
        },
      },
      action: { kind: "click", button: args.button, count: args.doubleClick ? 2 : 1 },
    },
    { ...ctx, clickX: target.desktopCenter!.x, clickY: target.desktopCenter!.y },
    args.signal
  )
  return { ok: true, clicked: target, outcome: requireSentAction(result) }
}

const productionDeps = (): OcrClickDeps => ({
  screenshot: (opts, ctx, signal) => desktop.screenshot(opts, ctx, signal),
  extract: extractWithOcrPort,
  zoom: (state, region, ctx, signal) => desktop.zoom(state, region, ctx, signal),
  performAction: (request, ctx, signal) => desktop.performAction(request, ctx, signal),
})

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function pipAwareProductionDeps(
  action: "find_text" | "click_text",
  ctx: CallContext,
  sourceActivityId?: number | null
): { deps: OcrClickDeps; activityId: number | null } {
  const activityId =
    sourceActivityId !== undefined
      ? sourceActivityId
      : publishComputerUseActivity(
          ctx.sessionKey,
          action,
          undefined,
          undefined,
          ctx.sandboxConnectionId ?? null
        )
  const base = productionDeps()
  return {
    activityId,
    deps: {
      ...base,
      screenshot: async (opts, callCtx = ctx, signal) => {
        const release = await suppressComputerUsePipForCapture(
          callCtx.sessionKey,
          callCtx.sandboxConnectionId ? "none" : "local-desktop"
        )
        try {
          const captured = await desktop.screenshot(opts, callCtx, signal)
          publishComputerUsePipFrame(
            callCtx.sessionKey,
            {
              output: captured.bytes,
              width: captured.width,
              height: captured.height,
              capturedAt: captured.capturedAt,
              format: captured.format,
              targetConnectionId: callCtx.sandboxConnectionId ?? null,
            },
            activityId
          )
          return captured
        } finally {
          release()
        }
      },
    },
  }
}

/** Production entry: real gated frame + keyring-backed OCR. */
export async function findScreenText(
  args: FindScreenTextArgs = {},
  sourceActivityId?: number | null
): Promise<FindScreenTextResult> {
  const ctx = args.ctx ?? { surface: "computerUse" as const }
  const { deps, activityId } = pipAwareProductionDeps("find_text", ctx, sourceActivityId)
  try {
    const result = await findScreenTextWith(deps, { ...args, ctx })
    publishComputerUseActivity(ctx.sessionKey, "find_text", { ok: true }, activityId)
    return result
  } catch (error) {
    publishComputerUseActivity(
      ctx.sessionKey,
      "find_text",
      { ok: false, error: errorMessage(error) },
      activityId
    )
    throw error
  }
}

export async function clickScreenText(
  args: ClickScreenTextArgs,
  sourceActivityId?: number | null
): Promise<ClickScreenTextResult> {
  const ctx = args.ctx ?? { surface: "computerUse" as const }
  const { deps, activityId } = pipAwareProductionDeps("click_text", ctx, sourceActivityId)
  try {
    const result = await clickScreenTextWith(deps, { ...args, ctx })
    publishComputerUseActivity(ctx.sessionKey, "click_text", { ok: true }, activityId)
    return result
  } catch (error) {
    publishComputerUseActivity(
      ctx.sessionKey,
      "click_text",
      { ok: false, error: errorMessage(error) },
      activityId
    )
    throw error
  }
}
