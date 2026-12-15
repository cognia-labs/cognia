"use client"

/**
 * Hand a confirmed region picker result to the chat (region picker plan §1
 * step 5, D5/D6).
 *
 * The image goes through the composer's own attachment gate (`acceptFiles`),
 * into the composer `resolveComposerDestination` picks — the one being typed
 * in, else the one used last in this conversation, else the active
 * conversation's. With no composer mounted it is staged for the active (or a
 * new) conversation, whose composer runs the same gate when it mounts. A
 * control reference becomes a `desktopElement` chip in the same draft.
 *
 * The result is taken from the host exactly once; a result that is already
 * gone (taken by a racing delivery, expired, revoked by the kill switch or an
 * account switch) is reported as such and nothing is staged.
 *
 * Each delivery logs how long it took from the stored result to the draft
 * (plan §6 诊断, numbers only; the crop before it is the host's `confirm_ms`). In development builds the image is also
 * read back for the hand-test fixture's calibration card (plan §7 A5).
 */

import { loggers } from "@cognia/logging"

import { captureDatabaseScope } from "@/lib/db/schema"
import { useAccountStore } from "@/stores/account/account-store"
import { useChatStore } from "@/stores/chat"
import { useComposerIntentStore } from "@/stores/chat/composer-intent-store"
import {
  asRegionPickError,
  getRegionPickerResult,
  startRegionPicker,
  takeRegionPickerResult,
  type RegionPickerResultMeta,
} from "@/lib/tauri/region-picker"

import { composerDestinationSession, resolveComposerDestination } from "./composer-destinations"
import { desktopElementSelection } from "./desktop-element-selection"
import {
  checkFixtureCaptureBytes,
  fixtureMismatchTotal,
  type FixtureReport,
} from "./region-capture-fixture-check"
import { startNewSession } from "./start-session"

export type RegionDeliveryOutcome =
  /** A mounted composer staged the image. */
  | { kind: "staged"; sessionId: string | null }
  /** A mounted composer's gate refused it; its toast already said why. */
  | { kind: "refused"; sessionId: string | null }
  /** No composer was mounted: staged for this conversation's composer. */
  | { kind: "queued"; sessionId: string }
  /** The result was already taken, expired or revoked. */
  | { kind: "gone" }

/** The command the attach menu, the shortcut and the palette all run. */
export const CAPTURE_DESKTOP_REGION_COMMAND_ID = "chat.captureDesktopRegion"

/**
 * Open the picker from the main window. When the main window has focus the
 * user is in Cognia and means to capture something behind it, so the window
 * steps aside (`composer`); from a global shortcut pressed over another app,
 * nothing is hidden (`shortcut`). A refusal arrives as the host's end notice,
 * which `RegionCaptureInitializer` reports; the promise is not where it is
 * surfaced.
 */
export function startDesktopRegionCapture(): void {
  const source = document.hasFocus() ? "composer" : "shortcut"
  void startRegionPicker(source).catch(() => {})
}

export interface RegionDeliveryDeps {
  /** Show the chat route, so the conversation's composer mounts. */
  navigateToChat: () => void
  /** The clock for the confirm-to-draft figure; `Date.now` by default. */
  now?: () => number
  /**
   * Authoritative account-owner predicate supplied by the caller. Checked
   * across every async boundary so a result taken from the host can never land
   * in a different account after an account switch or lock.
   */
  isOwnerActive?: () => boolean
  /**
   * Development builds only: told what the hand-test fixture's calibration
   * card says about the image (`pnpm smoke:region-picker:fixture`). Without
   * it the image is never read back, which is the case in production builds
   * (`RegionCaptureInitializer` passes it only outside them, and its test
   * pins that). Not called for images without the card.
   */
  onFixtureReport?: (report: FixtureReport) => void
  /**
   * Optional result loader seam (used by build-gated E2E harnesses that inject
   * a synthetic crop without a real desktop pointer gesture). Defaults to
   * reading from the Tauri host via `getRegionPickerResult` +
   * `takeRegionPickerResult`.
   */
  loadResult?: (resultId: string) => Promise<{ meta: RegionPickerResultMeta; bytes: ArrayBuffer }>
}

const EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
}

function pad(value: number): string {
  return String(value).padStart(2, "0")
}

/** `screen-region-2026-11-28-14-03-22.png`, in local time. */
export function regionCaptureFileName(
  meta: Pick<RegionPickerResultMeta, "capturedAt" | "mime">
): string {
  const at = new Date(meta.capturedAt)
  const stamp = [
    at.getFullYear(),
    pad(at.getMonth() + 1),
    pad(at.getDate()),
    pad(at.getHours()),
    pad(at.getMinutes()),
    pad(at.getSeconds()),
  ].join("-")
  return `screen-region-${stamp}.${EXTENSIONS[meta.mime] ?? "png"}`
}

function toBase64(bytes: ArrayBuffer): string {
  const view = new Uint8Array(bytes)
  let binary = ""
  const chunk = 0x8000
  for (let offset = 0; offset < view.length; offset += chunk) {
    binary += String.fromCharCode(...view.subarray(offset, offset + chunk))
  }
  return btoa(binary)
}

/** `stale`: taken already, expired, revoked, or minted under another account. */
function isGone(error: unknown): boolean {
  return asRegionPickError(error)?.code === "stale"
}

/** Read the image back for the fixture card, off the delivery's path. */
function readFixtureCard(
  bytes: ArrayBuffer,
  mime: string,
  onReport: (report: FixtureReport) => void
): void {
  void checkFixtureCaptureBytes(bytes, mime)
    .then((report) => {
      if (!report) return
      loggers.chat.info("region picker: fixture card", {
        verdict: report.verdict,
        scale: report.scale,
        cardX: report.cardX,
        cardY: report.cardY,
        mismatched: fixtureMismatchTotal(report),
        ...report.mismatches,
        colorDrift: report.colorDrift,
        clipped: report.clippedSides.join(","),
      })
      onReport(report)
    })
    .catch((error: unknown) => {
      loggers.chat.warn("region picker: the fixture card could not be read", {
        error: error instanceof Error ? error.name : "unknown",
      })
    })
}

export async function deliverRegionPickResult(
  resultId: string,
  deps: RegionDeliveryDeps
): Promise<RegionDeliveryOutcome> {
  const initialAccount = useAccountStore.getState()
  const dbScope = captureDatabaseScope()
  const isCurrentOwner = () => {
    const current = useAccountStore.getState()
    return (
      dbScope.isActive() &&
      !current.locked &&
      current.unlockedAccountId === initialAccount.unlockedAccountId &&
      current.accountRevision === initialAccount.accountRevision &&
      (deps.isOwnerActive ? deps.isOwnerActive() : true)
    )
  }
  if (!isCurrentOwner()) {
    loggers.chat.info("region picker: result delivered", { outcome: "gone" })
    return { kind: "gone" }
  }

  let meta: RegionPickerResultMeta
  let bytes: ArrayBuffer
  try {
    if (deps.loadResult) {
      const loaded = await deps.loadResult(resultId)
      meta = loaded.meta
      bytes = loaded.bytes
    } else {
      meta = await getRegionPickerResult(resultId)
      if (!isCurrentOwner()) {
        loggers.chat.info("region picker: result delivered", { outcome: "gone" })
        return { kind: "gone" }
      }
      bytes = await takeRegionPickerResult(resultId)
    }
  } catch (error) {
    if (isGone(error)) {
      loggers.chat.info("region picker: result delivered", { outcome: "gone" })
      return { kind: "gone" }
    }
    throw error
  }
  if (!isCurrentOwner()) {
    loggers.chat.info("region picker: result delivered", { outcome: "gone" })
    return { kind: "gone" }
  }
  if (deps.onFixtureReport) readFixtureCard(bytes, meta.mime, deps.onFixtureReport)
  const outcome = await stage(meta, bytes, deps, isCurrentOwner)
  const now = deps.now ?? Date.now
  loggers.chat.info("region picker: result delivered", {
    outcome: outcome.kind,
    // `capturedAt` is when the host stored the confirmed crop (wall clock);
    // the host's end line has the crop itself as `confirm_ms`.
    confirmToDraftMs: Math.max(0, now() - meta.capturedAt),
  })
  return outcome
}

async function queueForSession(
  targetSessionId: string | null,
  meta: RegionPickerResultMeta,
  bytes: ArrayBuffer,
  reference: ReturnType<typeof desktopElementSelection> | null,
  deps: RegionDeliveryDeps,
  isCurrentOwner: () => boolean,
  options: { forceNewSession?: boolean } = {}
): Promise<RegionDeliveryOutcome> {
  if (!isCurrentOwner()) return { kind: "gone" }
  const sessionId =
    targetSessionId ??
    (options.forceNewSession ? null : useChatStore.getState().activeSessionId) ??
    (await startNewSession(options.forceNewSession ? { activate: false } : undefined)).id
  if (!isCurrentOwner()) return { kind: "gone" }
  if (reference) useChatStore.getState().addContextSelection(reference, sessionId)
  useComposerIntentStore.getState().stage(sessionId, {
    candidateId: `region-picker:${meta.resultId}`,
    prompt: null,
    mode: "append",
    images: [{ data: toBase64(bytes), mimeType: meta.mime }],
  })
  if (useChatStore.getState().activeSessionId === sessionId) deps.navigateToChat()
  return { kind: "queued", sessionId }
}

async function stage(
  meta: RegionPickerResultMeta,
  bytes: ArrayBuffer,
  deps: RegionDeliveryDeps,
  isCurrentOwner: () => boolean
): Promise<RegionDeliveryOutcome> {
  if (!isCurrentOwner()) return { kind: "gone" }
  const file = new File([bytes], regionCaptureFileName(meta), {
    type: meta.mime,
    lastModified: meta.capturedAt,
  })
  const reference = meta.element ? desktopElementSelection(meta.resultId, meta.element) : null

  const destination = resolveComposerDestination()
  if (destination) {
    const sessionId = composerDestinationSession(destination)
    let destinationStale = false
    const accepted = await destination.acceptFiles([file], {
      beforeCommit: async () => isCurrentOwner(),
      onStale: () => {
        destinationStale = true
      },
    })
    if (!isCurrentOwner()) return { kind: "gone" }
    if (accepted.length > 0) {
      if (reference) useChatStore.getState().addContextSelection(reference, sessionId)
      return { kind: "staged", sessionId }
    }
    if (destinationStale) {
      // The image was already taken one-shot from the host, and the composer
      // moved to another conversation while attachment prep was running. Queue
      // the image alongside its control reference on the original session (or a
      // dedicated new session when the original was the welcome composer so we
      // never misroute into the newly opened unrelated conversation) (#15).
      return queueForSession(sessionId, meta, bytes, reference, deps, isCurrentOwner, {
        forceNewSession: sessionId === null,
      })
    }
    // Genuine gate refusal (size/count/type): its toast already said why.
    // Still stage the requested control reference in the same draft.
    if (reference) useChatStore.getState().addContextSelection(reference, sessionId)
    return { kind: "refused", sessionId }
  }

  return queueForSession(null, meta, bytes, reference, deps, isCurrentOwner)
}
