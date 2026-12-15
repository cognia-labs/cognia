"use client"

import { useEffect, useRef } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { useCameraRecovery } from "@/hooks/use-camera-recovery"
import { getDraft, waitForDraftAttachments } from "@/lib/db/chat-drafts"

import type { useAttachmentIntake } from "./use-attachment-intake"

export interface ComposerCameraRecoveryInput {
  /**
   * The mobile composer's `attachmentToFiles`. Passed in so this hook does not
   * import the mobile shell; the composer already does.
   */
  attachmentToFiles: (
    attachment:
      | { kind: "photo"; base64?: string; uri?: string; mime: string }
      | { kind: "photos"; items: Array<{ uri: string; mime: string }> },
    options?: { receiptId?: string; onUnreadable?: (count: number) => void }
  ) => Promise<File[]>
  sessionId: string | null
  persistDrafts: boolean
  draftHydratedFor: string | null
  acceptFiles: ReturnType<typeof useAttachmentIntake>["acceptFiles"]
}

/**
 * Stages the photos a camera capture returned after the app was backgrounded
 * (and possibly killed) while the camera was open. Subscribes only once this
 * conversation's draft has hydrated (when drafts persist), so the recovered
 * photos land in the restored draft.
 *
 * The receipt is acknowledged only once the photos are as durable as the rest
 * of the draft: with drafts persisting, that is when a committed draft row
 * holds them with their bytes (`waitForDraftAttachments`). Staging alone is
 * memory, and the draft saves on a debounce, so acknowledging at staging lost
 * the photo to a process kill inside that window.
 *
 * A URI the OS no longer serves is reported once and settled: retrying it on
 * every mount only repeats the failure, and in a multi-pick it used to cost the
 * user the photos that were still readable too.
 */
export function useComposerCameraRecovery({
  attachmentToFiles,
  sessionId,
  persistDrafts,
  draftHydratedFor,
  acceptFiles,
}: ComposerCameraRecoveryInput): void {
  const t = useTranslations("mobile.composerPlus")
  // Aborted when this conversation's composer goes away (unmount or switch):
  // a durability wait then judges the row the last save left.
  const leaveRef = useRef<AbortController | null>(null)
  useEffect(() => {
    const leave = new AbortController()
    leaveRef.current = leave
    return () => leave.abort()
  }, [sessionId])

  useCameraRecovery(
    sessionId && (!persistDrafts || draftHydratedFor === sessionId)
      ? { kind: "chat", id: sessionId }
      : null,
    async (result, isCurrent, receiptId) => {
      let unreadable = 0
      let files: File[]
      try {
        files = await attachmentToFiles(
          result.kind === "photo"
            ? { kind: "photo", ...result.photo, mime: `image/${result.photo.format}` }
            : {
                kind: "photos",
                items: result.photos.map((photo) => ({
                  uri: photo.uri,
                  mime: `image/${photo.format}`,
                })),
              },
          {
            receiptId,
            onUnreadable: (count) => {
              unreadable = count
            },
          }
        )
      } catch {
        // A single restored photo whose cache entry is gone.
        if (!isCurrent()) return false
        toast.error(t("photosUnreadable", { count: 1 }))
        return true
      }
      if (!isCurrent()) return false
      if (unreadable > 0) toast.error(t("photosUnreadable", { count: unreadable }))
      if (files.length === 0) return true
      // The process can stop between committing the draft and removing its
      // receipt. Only the files still missing from that receipt need staging.
      if (persistDrafts && sessionId) {
        const draft = await getDraft(sessionId)
        if (!isCurrent()) return false
        const stored = new Set(
          draft?.attachments?.filter((item) => item.bytes).map((item) => item.name)
        )
        files = files.filter((file) => !stored.has(file.name))
        if (!files.length) return true
      }
      const leave = leaveRef.current?.signal ?? new AbortController().signal
      const accepted = await acceptFiles(files, { isCurrent })
      if (!isCurrent() || accepted.length === 0) return false
      if (!persistDrafts || !sessionId) return true
      // Subscribed in this same continuation, before the composer can render
      // and save, so no commit of these files can slip past the wait.
      return waitForDraftAttachments(
        sessionId,
        accepted.map((file) => file.name),
        leave
      )
    }
  )
}
