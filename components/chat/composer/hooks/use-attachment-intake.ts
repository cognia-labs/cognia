"use client"

/**
 * Everything that gets bytes and folded text INTO the composer.
 *
 * Extracted verbatim from `components/chat/composer.tsx`, where these handlers
 * were spread across ~250 lines of a 3k-line component. They form one concern:
 * a file arrives (paperclip, mobile "+", paste, drop, smart snapshot, or a
 * remote doc pick) and has to pass the same size / count / type gate before it
 * becomes a staged attachment. Keeping them together is what makes that gate
 * provably single-source — `acceptFiles` is the only path to `attachments.add`.
 *
 * Oversized TEXT pastes ride along here too: they are an intake path as well,
 * just one that folds into a `[Pasted N lines #id]` placeholder instead of an
 * attachment. The pure fold/expand logic lives in `@/lib/paste-collapse` and is
 * shared with the CLI TUI input; only the React state for the folded bodies is
 * held here.
 */

import { onComposerDocumentRequest } from "@/lib/chat/composer-document-request"
import { rememberRemoteDocument } from "@/lib/chat/attachments/remote-document"
import type { RemoteDocumentProvenanceV1 } from "@/lib/docs-providers/document-provenance"
import { useCallback, useEffect, useRef, useState } from "react"
import type { ChangeEvent, ClipboardEvent as ReactClipboardEvent, DragEvent } from "react"
import { toast } from "sonner"
import { loggers } from "@cognia/logging"

import {
  COMPOSER_MAX_ATTACHMENTS,
  COMPOSER_MAX_ATTACHMENT_BYTES,
  COMPOSER_VIDEO_SOURCE_MAX_BYTES,
  prepareComposerAttachments,
} from "@/lib/chat/attachments/prepare"
import { captureSmartSnapshotFiles } from "@/lib/chat/smart-snapshot"
import { registerSmartSnapshotCommand } from "@/lib/chat/smart-snapshot-command"
import { registerComposerDestination } from "@/lib/chat/composer-destinations"
import { collectDroppedFiles, MAX_DROPPED_DIR_FILES } from "@/lib/chat/drop-entries"
import { collapsePaste, findPastePlaceholders } from "@/lib/paste-collapse"
import { spliceToken } from "@/components/chat/composer-trigger"
import { useRemoteDocStaging, type RemoteDocStagingItem } from "@/hooks/chat/use-remote-doc-staging"
import type { AttachmentCitations } from "@/lib/chat/mentions/attachment-citations"
import type { ContextRef } from "@/lib/chat/mentions/types"
import { showMainWindow } from "@/lib/tauri/overlay-windows"
import {
  attachmentToFiles,
  type ComposerAttachment,
} from "@/components/mobile/chat/composer-attachment"

/** Shared with the Host attachment-upload manifest so a remote client is held
 *  to the same ceiling as the desktop paperclip. */
const MAX_FILES = COMPOSER_MAX_ATTACHMENTS
const MAX_FILE_SIZE = COMPOSER_MAX_ATTACHMENT_BYTES

/** The slice of `usePromptInputAttachments()` this hook needs. */
interface AttachmentsApi {
  files: readonly unknown[]
  add: (files: File[]) => void
}

/** The slice of `usePromptInputController()` this hook needs. */
interface TextInputApi {
  value: string
  setInput: (next: string) => void
}

export interface AcceptFilesOptions {
  /**
   * Prevent async preparation from staging files after the destination leaves.
   * Defaults to the composer destination at the moment `acceptFiles` is
   * called; a caller whose own wait began earlier passes the check it
   * captured then.
   */
  isCurrent?: () => boolean
  /** Last authoritative identity check; no await follows it before add(). */
  beforeCommit?: () => Promise<boolean>
  /** Called when intake aborted because the destination switched or unmounted mid-flight. */
  onStale?: () => void
  /**
   * Citations carried by particular files: a picked remote document cites the
   * document it was fetched from. Keyed by the `File` handed in, so only a file
   * that preparation passes through unchanged can carry one. Every document
   * does; only an oversized image is re-encoded.
   */
  citations?: ReadonlyMap<File, ContextRef>
  provenance?: ReadonlyMap<File, RemoteDocumentProvenanceV1>
}

export interface UseAttachmentIntakeOptions {
  destinationKey?: string
  attachments: AttachmentsApi
  /**
   * Where a staged file's citation is announced, immediately before
   * `attachments.add`. The provider mints the attachment id inside `add` and
   * returns nothing, so announcing it any later could miss the id.
   */
  attachmentCitations: Pick<AttachmentCitations, "expect">

  textInput: TextInputApi
  textareaRef: React.RefObject<HTMLTextAreaElement | null>
  /** Moves the composer's caret model after a splice. */
  setCaret: (caret: number) => void
  isDesktop: boolean
  /**
   * Accept videos and animated GIFs for on-device preprocessing. Off in an IM
   * platform conversation, whose files go to a person rather than a model.
   */
  acceptMotion: boolean
  /** Preserve arbitrary files for a native platform recipient. */
  originalFiles?: boolean
  /** `useTranslations("chat.composer")` — smart-snapshot copy. */
  t: (key: string, values?: Record<string, string | number | Date>) => string
  /** `useTranslations("chat.composer.attachments")` — gate copy. */
  tAttach: (key: string, values?: Record<string, string | number | Date>) => string
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

export function useAttachmentIntake({
  destinationKey,
  attachments,
  attachmentCitations,
  textInput,
  textareaRef,
  setCaret,
  isDesktop,
  acceptMotion,
  originalFiles,
  t,
  tAttach,
}: UseAttachmentIntakeOptions) {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const attachmentPrepareCountRef = useRef(0)
  const [attachmentPrepareCount, setAttachmentPrepareCount] = useState(0)
  const isPreparingAttachments = attachmentPrepareCount > 0
  // Tracked separately from the batch count above because only images get a
  // placeholder chip: their decode/downscale is the slow path, and the chip's
  // scan animation would misdescribe a document.
  const [preparingImageCount, setPreparingImageCount] = useState(0)
  const attachmentFileCountRef = useRef(attachments.files.length)
  const destinationGeneration = useRef(0)
  useEffect(() => {
    destinationGeneration.current += 1
    return () => {
      destinationGeneration.current += 1
    }
  }, [destinationKey])
  const captureDestination = useCallback(() => {
    const generation = destinationGeneration.current
    const textarea = textareaRef.current
    const root = textarea?.closest("[data-composer-root]")
    const session = root?.getAttribute("data-composer-session")
    return () =>
      destinationGeneration.current === generation &&
      textareaRef.current === textarea &&
      root?.getAttribute("data-composer-session") === session
  }, [textareaRef])
  useEffect(() => {
    attachmentFileCountRef.current = attachments.files.length
  }, [attachments.files])

  const [dragDepth, setDragDepth] = useState(0)
  // Oversized text pastes are folded into a `[Pasted N lines #id]` placeholder
  // (mirrors the CLI's paste-collapse): the full body is held aside, keyed by
  // its placeholder, and re-expanded at send time. Removable chips above the
  // textarea show what was folded. `pasteSeq` keeps ids stable + unique.
  const [pastedBlocks, setPastedBlocks] = useState<Record<string, string>>({})
  const pasteSeq = useRef(0)

  /**
   * Resolves to the files actually staged. A file the gate refused (type, size,
   * count headroom) is absent, and its toast has already said why, so a caller
   * that promised the user an attachment can tell whether it delivered one.
   */
  const acceptFiles = useCallback(
    async (files: FileList | File[], options: AcceptFilesOptions = {}): Promise<File[]> => {
      // Every intake is pinned to the conversation it was made in: preparation
      // is async (image downscale, video probe), and a file that finished
      // after the user switched used to be staged in the next conversation.
      const isCurrent = options.isCurrent ?? captureDestination()
      const abortStale = (): File[] => {
        options.onStale?.()
        return []
      }
      if (!isCurrent()) return abortStale()
      const list = [...files]
      const imageCount = list.filter((f) => (f.type ?? "").startsWith("image/")).length
      attachmentPrepareCountRef.current += 1
      setAttachmentPrepareCount((count) => count + 1)
      if (imageCount > 0) setPreparingImageCount((count) => count + imageCount)
      try {
        const prepared = await prepareComposerAttachments(list, {
          maxFileSize: MAX_FILE_SIZE,
          audio: acceptMotion,
          originalFiles,
          ...(acceptMotion ? { motion: { maxSourceBytes: COMPOSER_VIDEO_SOURCE_MAX_BYTES } } : {}),
        })
        if (!isCurrent()) return abortStale()
        if (options.beforeCommit && !(await options.beforeCommit())) return []
        if (!isCurrent()) return abortStale()
        if (prepared.unsupportedCount > 0) {
          toast.warning(tAttach("unsupported", { count: prepared.unsupportedCount }))
        }
        if (prepared.tooLargeCount > 0) {
          toast.warning(
            tAttach("fileSizeExceeded", {
              count: prepared.tooLargeCount,
              max: MAX_FILE_SIZE / (1024 * 1024),
            })
          )
        }
        if (prepared.motionTooLargeCount > 0) {
          toast.warning(
            tAttach("videoSizeExceeded", {
              count: prepared.motionTooLargeCount,
              max: COMPOSER_VIDEO_SOURCE_MAX_BYTES / (1024 * 1024),
            })
          )
        }
        if (prepared.optimizedCount > 0) {
          toast.success(tAttach("optimized", { count: prepared.optimizedCount }))
        }
        // Preparation is async for oversized images. Track the latest staged
        // list in a ref so two concurrent pick/drop operations cannot both see
        // stale headroom and exceed MAX_FILES.
        const headroom = Math.max(0, MAX_FILES - attachmentFileCountRef.current)
        const take = prepared.files.slice(0, headroom)
        if (prepared.files.length > headroom) {
          toast.warning(tAttach("countLimit", { max: MAX_FILES }))
        }
        if (take.length > 0) {
          attachmentFileCountRef.current += take.length
          for (const staged of take) {
            const citation = options.citations?.get(staged)
            if (citation) attachmentCitations.expect(staged, citation)
            const provenance = options.provenance?.get(staged)
            if (provenance) rememberRemoteDocument(staged, provenance)
          }
          attachments.add(take)
        }
        return take
      } finally {
        attachmentPrepareCountRef.current = Math.max(0, attachmentPrepareCountRef.current - 1)
        setAttachmentPrepareCount((count) => Math.max(0, count - 1))
        if (imageCount > 0) setPreparingImageCount((count) => Math.max(0, count - imageCount))
      }
    },
    [acceptMotion, originalFiles, attachmentCitations, attachments, tAttach, captureDestination]
  )

  const [smartSnapshotPending, setSmartSnapshotPending] = useState(false)
  const snapshotGenerationRef = useRef(0)
  const pendingSnapshotRef = useRef<symbol | null>(null)
  useEffect(
    () => () => {
      snapshotGenerationRef.current += 1
      pendingSnapshotRef.current = null
    },
    []
  )
  const captureSmartSnapshot = useCallback(
    async (options: { delayMs?: number; switchPrompt?: boolean } = {}) => {
      if (!isDesktop || pendingSnapshotRef.current) return
      const pending = Symbol()
      pendingSnapshotRef.current = pending
      const generation = snapshotGenerationRef.current
      const textarea = textareaRef.current
      const sessionId = textarea
        ?.closest("[data-composer-root]")
        ?.getAttribute("data-composer-session")
      const isCurrent = () =>
        snapshotGenerationRef.current === generation &&
        textareaRef.current === textarea &&
        textarea?.closest("[data-composer-root]")?.getAttribute("data-composer-session") ===
          sessionId
      setSmartSnapshotPending(true)
      try {
        if (options.switchPrompt) {
          toast.message(t("smartSnapshot.switchPrompt"))
        }
        const delayMs = Math.max(0, options.delayMs ?? 0)
        if (delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, delayMs))
        }
        if (!isCurrent()) return
        const result = await captureSmartSnapshotFiles()
        if (!isCurrent()) return
        // Through the same gate as every other file: a full composer or an
        // oversized capture is refused with its reason, never staged past it.
        const accepted = await acceptFiles(result.files, { isCurrent })
        if (!isCurrent()) return
        if (accepted.length > 0) {
          toast.success(t("smartSnapshot.captured", { appName: result.appName }))
        }
        // A global shortcut runs while another application is focused. Capture
        // first, then raise Cognia so the staged attachments (or the reason
        // they were refused) are visible.
        void showMainWindow()
      } catch (err) {
        if (isCurrent()) {
          toast.error(err instanceof Error ? err.message : t("smartSnapshot.captureFailed"))
        }
      } finally {
        if (pendingSnapshotRef.current === pending) {
          pendingSnapshotRef.current = null
          if (snapshotGenerationRef.current === generation) setSmartSnapshotPending(false)
        }
      }
    },
    [acceptFiles, isDesktop, t, textareaRef]
  )

  const captureSmartSnapshotRef = useRef(captureSmartSnapshot)
  useEffect(() => {
    captureSmartSnapshotRef.current = captureSmartSnapshot
  }, [captureSmartSnapshot])

  const acceptFilesRef = useRef(acceptFiles)
  useEffect(() => {
    acceptFilesRef.current = acceptFiles
  }, [acceptFiles])

  // Captures from outside the chat (the smart snapshot, the desktop region
  // picker) resolve to one of the mounted composers; this one offers itself.
  useEffect(() => {
    if (!isDesktop) return
    const disposeDestination = registerComposerDestination({
      textarea: () => textareaRef.current,
      acceptFiles: (files, options) => {
        const isCurrent = captureDestination()
        return acceptFilesRef.current(files, {
          ...options,
          isCurrent: () => isCurrent() && (options?.isCurrent ? options.isCurrent() : true),
        })
      },
      captureSmartSnapshot: () => captureSmartSnapshotRef.current(),
    })
    const disposeCommand = registerSmartSnapshotCommand(t("smartSnapshot.captureTooltip"))
    return () => {
      disposeCommand()
      disposeDestination()
    }
  }, [isDesktop, t, textareaRef, captureDestination])

  const stageRemoteDoc = useRemoteDocStaging({ acceptFiles, captureDestination })
  useEffect(
    () =>
      onComposerDocumentRequest(destinationKey, (doc) => {
        void stageRemoteDoc({
          providerId: doc.providerId,
          accountId: doc.accountBinding!.accountId,
          doc,
        })
      }),
    [destinationKey, stageRemoteDoc]
  )

  // Mobile "+" menu → fold every pick (camera / album multi-pick / files)
  // into the same acceptFiles gate the paperclip input uses, so the size /
  // count / type limits and their toasts stay single-source.
  const onPlusAttach = useCallback(
    (attachment: ComposerAttachment) => {
      // Reading a camera or album pick is async: pin it to this conversation
      // now, not to whichever one is showing when the bytes arrive.
      const isCurrent = captureDestination()
      // A multi-pick keeps the photos it can still read; the ones the OS no
      // longer serves are reported once instead of failing the whole batch.
      void attachmentToFiles(attachment, {
        onUnreadable: (count) => {
          if (isCurrent()) toast.error(tAttach("photosUnreadable", { count }))
        },
      })
        .then((files) => {
          if (files.length > 0) void acceptFiles(files, { isCurrent })
        })
        .catch((err: unknown) => {
          loggers.chat.warn("plus-menu attach failed", {
            err: err instanceof Error ? err.message : String(err),
          })
          toast.error(err instanceof Error ? err.message : String(err))
        })
    },
    [acceptFiles, captureDestination, tAttach]
  )

  // Mirrors `pastedBlocks` for the paste handler, which numbers a new
  // placeholder above every one already in use: a restored draft brings its
  // own `#0`, and a fresh `#0` of the same line count would overwrite its body.
  const pastedBlocksRef = useRef(pastedBlocks)
  useEffect(() => {
    pastedBlocksRef.current = pastedBlocks
  }, [pastedBlocks])

  const onPaste = useCallback(
    (e: ReactClipboardEvent<HTMLTextAreaElement>) => {
      const items = e.clipboardData?.items
      if (!items) return
      const files: File[] = []
      for (const it of items) {
        if (it.kind === "file") {
          const f = it.getAsFile()
          if (f) files.push(f)
        }
      }
      const text = e.clipboardData?.getData("text") ?? ""
      // A copied file usually brings its own name (or path, or file URL) along
      // as text; anything else on the clipboard is text the user copied with it.
      const namesFile = (line: string) =>
        files.some((file) => {
          const name = file.name
          if (!name) return false
          const decoded = safeDecode(line)
          return decoded === name || decoded.endsWith(`/${name}`) || decoded.endsWith(`\\${name}`)
        })
      const independentText =
        files.length > 0 &&
        text
          .split(/\r?\n/)
          .map((line) => line.trim())
          .some((line) => line.length > 0 && !namesFile(line))
      if (files.length > 0) {
        void acceptFiles(files)
        // The files used to take the whole paste: text copied together with
        // them never reached the box, even when every file was then refused.
        if (!independentText) {
          e.preventDefault()
          return
        }
      }
      // Fold an oversized text paste into a `[Pasted N lines #id]` placeholder
      // rather than flooding the textarea. Small pastes fall through to the
      // browser's native insert — except beside files, whose paste was
      // already claimed above, so the text is inserted here instead. The full
      // body is held in `pastedBlocks` and re-expanded on send.
      if (!text) return
      const cur = textInput.value
      const inUse = [...findPastePlaceholders(cur), ...Object.keys(pastedBlocksRef.current)]
      const nextId = Math.max(
        pasteSeq.current,
        ...inUse.map((placeholder) => Number(/#(\d+)\]$/.exec(placeholder)?.[1] ?? -1) + 1)
      )
      const folded = collapsePaste(text, nextId)
      if (!folded.isLarge && files.length === 0) return
      e.preventDefault()
      if (folded.isLarge) pasteSeq.current = nextId + 1
      const ta = textareaRef.current
      const start = ta?.selectionStart ?? cur.length
      const end = ta?.selectionEnd ?? cur.length
      // A placeholder is a token (a space after it to keep typing); text
      // inserted beside files goes in exactly as copied, as a native paste would.
      const result = folded.isLarge
        ? spliceToken(cur, start, end, folded.display)
        : { value: cur.slice(0, start) + text + cur.slice(end), caret: start + text.length }
      textInput.setInput(result.value)
      setCaret(result.caret)
      if (folded.isLarge) {
        setPastedBlocks((prev) => ({ ...prev, [folded.display]: folded.stored }))
      }
      requestAnimationFrame(() => {
        const ta2 = textareaRef.current
        if (ta2) {
          ta2.setSelectionRange(result.caret, result.caret)
          ta2.focus()
        }
      })
    },
    [acceptFiles, textInput, setCaret, textareaRef]
  )

  // Drop a folded paste: remove its placeholder from the text and forget the
  // stored body (chip "×" or editing the placeholder out by hand).
  const removePastedBlock = useCallback(
    (placeholder: string) => {
      setPastedBlocks((prev) => {
        if (!(placeholder in prev)) return prev
        const next = { ...prev }
        delete next[placeholder]
        return next
      })
      const cur = textInput.value
      if (cur.includes(placeholder)) {
        textInput.setInput(cur.split(placeholder).join(""))
      }
    },
    [textInput]
  )

  const onDragEnter = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.types?.includes("Files")) return
    setDragDepth((d) => d + 1)
  }, [])
  const onDragOver = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (e.dataTransfer?.types?.includes("Files")) e.preventDefault()
  }, [])
  const onDragLeave = useCallback((e: DragEvent<HTMLDivElement>) => {
    // Symmetric with onDragEnter: only file drags incremented the depth, so
    // only file drags may decrement it. An interleaved non-file dragleave would
    // otherwise prematurely drop the counter and flicker the overlay off.
    if (!e.dataTransfer?.types?.includes("Files")) return
    setDragDepth((d) => Math.max(0, d - 1))
  }, [])
  // Drops are resolved generically: plain files and whole directories arrive
  // through the same handler, and a dropped folder is flattened into its files
  // rather than staging one junk zero-byte attachment. (A dropped directory
  // carries no absolute path, so it cannot take the reference path the attach
  // menu's native folder picker uses — see lib/chat/drop-entries.ts.)
  const onDrop = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      setDragDepth(0)
      const dataTransfer = e.dataTransfer
      // Only a drag that carries files is ours. Dragged text has `items` too,
      // and cancelling its default insert while collecting no file from it
      // made the text vanish.
      if (!dataTransfer?.types?.includes("Files")) return
      e.preventDefault()
      const isCurrent = captureDestination()
      // Walking a dropped folder is async and can take a while; the send
      // guard counts it as preparation so Enter cannot go out without the
      // files still being read.
      attachmentPrepareCountRef.current += 1
      setAttachmentPrepareCount((count) => count + 1)
      void collectDroppedFiles(dataTransfer)
        .then((dropped) => {
          if (!isCurrent()) return
          if (dropped.truncated) {
            toast.warning(tAttach("folderTruncated", { max: MAX_DROPPED_DIR_FILES }))
          }
          if (dropped.files.length > 0) return acceptFiles(dropped.files, { isCurrent })
          if (dropped.directories > 0) toast.warning(tAttach("folderEmpty"))
        })
        .catch((err: unknown) => {
          loggers.chat.warn("drop resolution failed", {
            err: err instanceof Error ? err.message : String(err),
          })
        })
        .finally(() => {
          attachmentPrepareCountRef.current = Math.max(0, attachmentPrepareCountRef.current - 1)
          setAttachmentPrepareCount((count) => Math.max(0, count - 1))
        })
    },
    [acceptFiles, captureDestination, tAttach]
  )

  /**
   * Count `work` as preparation until it settles, so the send guard holds Enter
   * while it runs.
   *
   * For the picks that read their body asynchronously before anything is staged
   * — a referenced record (`@msg:`, `@issue:`, …) or a cloud document being
   * fetched. Sent before that read lands, the message went out without what was
   * picked for it, and the chip then appeared under the NEXT message.
   */
  const trackPreparation = useCallback(<T>(work: Promise<T>): Promise<T> => {
    attachmentPrepareCountRef.current += 1
    setAttachmentPrepareCount((count) => count + 1)
    return work.finally(() => {
      attachmentPrepareCountRef.current = Math.max(0, attachmentPrepareCountRef.current - 1)
      setAttachmentPrepareCount((count) => Math.max(0, count - 1))
    })
  }, [])

  const onFilePick = useCallback(
    (e: ChangeEvent<HTMLInputElement>) => {
      if (e.target.files) void acceptFiles([...e.target.files])
      e.target.value = ""
    },
    [acceptFiles]
  )

  const openFileDialog = useCallback(() => {
    fileInputRef.current?.click()
  }, [])

  return {
    fileInputRef,
    acceptFiles,
    /** Synchronous in-flight count. The send guard must read the LATEST value
     *  (not the render-time state) so a fast Enter during preparation is
     *  rejected rather than sending an incomplete turn. */
    attachmentPrepareCountRef,
    trackPreparation,
    /** Raw setter: the send path clears the folded bodies optimistically and
     *  restores the saved map if the send fails, and draft restore drops them. */
    setPastedBlocks,
    onPlusAttach,
    onPaste,
    onFilePick,
    openFileDialog,
    onDragEnter,
    onDragOver,
    onDragLeave,
    onDrop,
    isDragging: dragDepth > 0,
    pastedBlocks,
    removePastedBlock,
    attachmentPrepareCount,
    isPreparingAttachments,
    preparingImageCount,
    captureSmartSnapshot,
    smartSnapshotPending,
    stageRemoteDoc,
  }
}

export type { RemoteDocStagingItem }
