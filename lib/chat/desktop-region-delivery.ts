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
 */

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
export function regionCaptureFileName(meta: Pick<RegionPickerResultMeta, "capturedAt" | "mime">): string {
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

export async function deliverRegionPickResult(
  resultId: string,
  deps: RegionDeliveryDeps
): Promise<RegionDeliveryOutcome> {
  let meta: RegionPickerResultMeta
  let bytes: ArrayBuffer
  try {
    meta = await getRegionPickerResult(resultId)
    bytes = await takeRegionPickerResult(resultId)
  } catch (error) {
    if (isGone(error)) return { kind: "gone" }
    throw error
  }
  const file = new File([bytes], regionCaptureFileName(meta), {
    type: meta.mime,
    lastModified: meta.capturedAt,
  })
  const reference = meta.element ? desktopElementSelection(meta.resultId, meta.element) : null

  const destination = resolveComposerDestination()
  if (destination) {
    const sessionId = composerDestinationSession(destination)
    // The reference is staged whatever the gate decides about the image: it
    // is what the user asked for, and the image only illustrates it.
    if (reference) useChatStore.getState().addContextSelection(reference, sessionId)
    const accepted = await destination.acceptFiles([file])
    return accepted.length > 0 ? { kind: "staged", sessionId } : { kind: "refused", sessionId }
  }

  const sessionId = useChatStore.getState().activeSessionId ?? (await startNewSession()).id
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
