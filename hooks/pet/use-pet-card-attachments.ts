"use client"

/**
 * The files staged in the pet card's composer (ADR-0273 §5, plan §4.2). The
 * card gates them as the main composer does, then hands each to the main
 * window, whose attachment pipeline prepares it. A file is kept here until the
 * main window took the message that carries it, so a refused send keeps it
 * and a restarted main window is handed it again.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { OutboundAttachmentRefusal } from "@/lib/chat/attachments/prepare-outbound"
import {
  audioMediaTypeOf,
  COMPOSER_MAX_ATTACHMENTS,
  COMPOSER_MAX_ATTACHMENT_BYTES,
  COMPOSER_VIDEO_SOURCE_MAX_BYTES,
  getOriginalComposerAttachment,
  prepareComposerAttachments,
} from "@/lib/chat/attachments/prepare"
import type { PetCardSession } from "@/hooks/pet/use-pet-card-session"
import { uploadPetCardAttachment } from "@/lib/pet/card/upload-client"

/** Where a staged file stands, as its tile shows it. `failed` can be retried. */
export type PetCardAttachmentPhase =
  | { status: "uploading"; progress: number }
  | { status: "preparing"; progress?: number }
  | { status: "ready" }
  | { status: "rejected"; reason: OutboundAttachmentRefusal }
  | { status: "failed" }

export interface PetCardAttachment {
  id: string
  filename: string
  mediaType: string
  /** A `blob:` URL for an image's thumbnail. */
  previewUrl?: string
  phase: PetCardAttachmentPhase
}

/** What the intake gate turned away, for the notices the main composer shows. */
export interface PetCardIntakeRefusals {
  unsupported: number
  tooLarge: number
  videoTooLarge: number
  audio: number
  /** Large images shrunk for the model rather than refused. */
  optimized: number
  overLimit: boolean
}

export interface PetCardAttachments {
  items: PetCardAttachment[]
  add(files: readonly File[]): Promise<PetCardIntakeRefusals>
  remove(id: string): void
  /** Hand a `failed` file over again. */
  retry(id: string): void
  /**
   * Hand these files over again after the main window said it does not hold
   * them, and wait like `settle`.
   */
  resend(ids: readonly string[]): Promise<PetCardAttachment[]>
  /** The files of `ids` still staged, once none of them is on its way. */
  settle(ids: readonly string[]): Promise<PetCardAttachment[]>
  /** The main window took the message that carried these. */
  sent(ids: readonly string[]): void
}

interface Staged extends PetCardAttachment {
  file: File
}

function newId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID()
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

const isMoving = (phase: PetCardAttachmentPhase) =>
  phase.status === "uploading" || phase.status === "preparing"

export function usePetCardAttachments({
  conversationId,
  request,
  subscribeAttachments,
}: Pick<PetCardSession, "request" | "subscribeAttachments"> & {
  conversationId: string
}): PetCardAttachments {
  // The list lives in a ref because uploads finish between renders and a send
  // must see where they stand now; `items` mirrors it for drawing.
  const stagedRef = useRef<Staged[]>([])
  const runsRef = useRef(new Map<string, AbortController>())
  const waitersRef = useRef(new Set<() => void>())
  const [items, setItems] = useState<PetCardAttachment[]>([])

  const commit = useCallback((next: Staged[]) => {
    stagedRef.current = next
    setItems(next)
    for (const wake of [...waitersRef.current]) wake()
  }, [])

  const setPhase = useCallback(
    (id: string, phase: PetCardAttachmentPhase) => {
      if (!stagedRef.current.some((entry) => entry.id === id)) return
      commit(stagedRef.current.map((entry) => (entry.id === id ? { ...entry, phase } : entry)))
    },
    [commit]
  )

  const start = useCallback(
    (id: string) => {
      const entry = stagedRef.current.find((candidate) => candidate.id === id)
      if (!entry) return
      runsRef.current.get(id)?.abort()
      const run = new AbortController()
      runsRef.current.set(id, run)
      setPhase(id, { status: "uploading", progress: 0 })
      const isUploading = () =>
        stagedRef.current.find((candidate) => candidate.id === id)?.phase.status === "uploading"
      void uploadPetCardAttachment({
        request,
        conversationId,
        uploadId: id,
        file: entry.file,
        signal: run.signal,
        onProgress: (progress) => {
          if (!run.signal.aborted) setPhase(id, { status: "uploading", progress })
        },
      }).then(
        (state) => {
          // The pipeline's own word may have overtaken the last chunk's answer.
          if (!run.signal.aborted && isUploading()) setPhase(id, state)
        },
        (error: unknown) => {
          if (run.signal.aborted) return
          console.warn("the pet card could not hand a file over", error)
          setPhase(id, { status: "failed" })
        }
      )
    },
    [conversationId, request, setPhase]
  )

  useEffect(
    () =>
      subscribeAttachments((event) => {
        if (event.event === "attachment") {
          if (event.state.status !== "receiving") setPhase(event.uploadId, event.state)
          return
        }
        // The main window restarted and holds nothing: hand every file that
        // was in, or on its way, over again.
        for (const entry of stagedRef.current) {
          if (entry.phase.status !== "rejected") start(entry.id)
        }
      }),
    [setPhase, start, subscribeAttachments]
  )

  useEffect(() => {
    const runs = runsRef.current
    const waiters = waitersRef.current
    return () => {
      for (const run of runs.values()) run.abort()
      runs.clear()
      for (const entry of stagedRef.current) {
        if (entry.previewUrl) URL.revokeObjectURL(entry.previewUrl)
      }
      stagedRef.current = []
      // A send still waiting for its files must not go out without them.
      waiters.clear()
    }
  }, [])

  const drop = useCallback(
    (ids: readonly string[]) => {
      const gone = new Set(ids)
      for (const entry of stagedRef.current) {
        if (!gone.has(entry.id)) continue
        runsRef.current.get(entry.id)?.abort()
        runsRef.current.delete(entry.id)
        if (entry.previewUrl) URL.revokeObjectURL(entry.previewUrl)
      }
      commit(stagedRef.current.filter((entry) => !gone.has(entry.id)))
    },
    [commit]
  )

  const add = useCallback(
    async (files: readonly File[]): Promise<PetCardIntakeRefusals> => {
      const isAudio = (file: File) =>
        audioMediaTypeOf({ name: file.name, mediaType: file.type }) !== null
      const prepared = await prepareComposerAttachments(
        files.filter((file) => !isAudio(file)),
        {
          maxFileSize: COMPOSER_MAX_ATTACHMENT_BYTES,
          motion: { maxSourceBytes: COMPOSER_VIDEO_SOURCE_MAX_BYTES },
        }
      )
      // Nothing to hand over: an empty file has no chunk, and no content.
      const usable = prepared.files.filter((file) => file.size > 0)
      const room = Math.max(0, COMPOSER_MAX_ATTACHMENTS - stagedRef.current.length)
      const taken = usable.slice(0, room).map((file): Staged => {
        const mediaType = file.type
        return {
          id: newId(),
          filename: file.name,
          mediaType,
          ...(mediaType.startsWith("image/") ? { previewUrl: URL.createObjectURL(file) } : {}),
          phase: { status: "uploading", progress: 0 },
          // The main window runs the same gate and keeps the original with the
          // conversation, so it gets the file as picked, not the shrunk one.
          file: getOriginalComposerAttachment(file),
        }
      })
      if (taken.length > 0) {
        commit([...stagedRef.current, ...taken])
        for (const entry of taken) start(entry.id)
      }
      return {
        unsupported: prepared.unsupportedCount + (prepared.files.length - usable.length),
        tooLarge: prepared.tooLargeCount,
        videoTooLarge: prepared.motionTooLargeCount,
        audio: files.filter(isAudio).length,
        optimized: prepared.optimizedCount,
        overLimit: usable.length > room,
      }
    },
    [commit, start]
  )

  const remove = useCallback(
    (id: string) => {
      drop([id])
      // Best effort: what the main window keeps goes with the card's lease.
      void request("attachmentDiscard", { uploadId: id }).catch(() => {})
    },
    [drop, request]
  )

  const settle = useCallback(
    (ids: readonly string[]) =>
      new Promise<PetCardAttachment[]>((resolve) => {
        const check = () => {
          const mine = stagedRef.current.filter((entry) => ids.includes(entry.id))
          if (mine.some((entry) => isMoving(entry.phase))) return
          waitersRef.current.delete(check)
          resolve(mine)
        }
        waitersRef.current.add(check)
        check()
      }),
    []
  )

  const resend = useCallback(
    (ids: readonly string[]) => {
      for (const id of ids) start(id)
      return settle(ids)
    },
    [settle, start]
  )

  return useMemo(
    () => ({ items, add, remove, retry: start, resend, settle, sent: drop }),
    [items, add, remove, start, resend, settle, drop]
  )
}
