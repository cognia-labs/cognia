"use client"

/**
 * Remote Session Control — the composer on the mobile session detail view.
 *
 * Split out of `remote-session-detail.tsx` when attachments arrived: the detail
 * view is a transcript with three tabs, and the composer is now a small state
 * machine of its own (staged files, per-file upload progress, a send that must
 * not clear anything until the Host has durably accepted it).
 *
 * The attachment path deliberately borrows the desktop's decisions rather than
 * making its own:
 *
 *  - **which files may be staged** is `prepareComposerAttachments`, the same
 *    gate the paperclip on the desktop runs — including its oversized-image
 *    rescue, so a 12 MB photo is downscaled instead of refused.
 *  - **how many, and how large** come from the Host feature manifest, which
 *    publishes the same constants the desktop composer enforces. A phone that
 *    guessed would stage six files and be refused one upload at a time.
 *  - **whether the paperclip exists at all** is `session.attachment-upload` in
 *    that manifest. An older Host has nowhere to put the bytes, and a picker
 *    that stages a file the Host will drop is worse than no picker.
 *
 * Sending clears the composer only after `onSend` resolves. A failed upload, a
 * lost control lease, or a rejected `message.enqueue` therefore leaves the text
 * AND the files exactly where they were — the one thing a user cannot recover
 * from is a composer that emptied itself for a message that never arrived.
 *
 * And it clears only what that send took. A send can resolve after its
 * composer is gone — the user went back to the list and reopened the session,
 * which mounts a new composer (the detail keys it by session) that restored the
 * same draft and may have been edited since. The stored draft is therefore
 * settled with `settleSentDraft`, never cleared, and every mounted composer of
 * the session drops exactly the sent text and files when it hears the settle.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { ListEndIcon, PaperclipIcon, SendIcon, SquareIcon, XIcon } from "lucide-react"
import { toast } from "sonner"
import type { FileUIPart } from "ai"

import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { Progress } from "@/components/ui/progress"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import {
  Attachment,
  AttachmentInfo,
  AttachmentRemove,
  Attachments,
} from "@/components/ai-elements/attachments"
import { useCommandHistory, handleHistoryArrowKey } from "@/hooks/use-command-history"
import {
  getDraft,
  onDraftSettled,
  setDraftDebounced,
  settleSentDraft,
  type DraftAttachmentMeta,
  type SentDraftAttachment,
  type SentDraftContent,
} from "@/lib/db/chat-drafts"
import { hostStateEnqueueAfterTurnNegotiatedIn } from "@/lib/db/mobile-outbound-queue"
import { activeDatabaseName } from "@/lib/db/schema"
import { readStoredBytes } from "@/lib/db/stored-bytes"
import { sha256Bytes } from "@/lib/utils/hash"
import {
  COMPOSER_MAX_ATTACHMENTS,
  COMPOSER_MAX_ATTACHMENT_BYTES,
  prepareComposerAttachments,
} from "@/lib/chat/attachments/prepare"
import { useStableCallback } from "@/hooks/ui/use-stable-callback"
import { useRuntimeSnapshot } from "@/hooks/use-runtime-snapshot"
import {
  abortSessionAttachmentUpload,
  type UploadableAttachment,
} from "@/lib/companion/attachment-upload-client"
import type { RemoteSendOptions } from "@/hooks/data/use-remote-session-stream"
import {
  CompanionFusionModePicker,
  type CompanionComposerMode,
} from "@/components/router-fusion/companion/companion-fusion-mode-picker"
import {
  COMPOSER_APPEND_EVENT,
  composerAppendHasContent,
  type ComposerAppendDetail,
} from "@/lib/chat/composer-append"
import { computeCodeRanges } from "@/lib/chat/template/code-ranges"
import { listParamTokens } from "@/lib/chat/template/param-segments"
import { findPastePlaceholders } from "@/lib/paste-collapse"
import { isImeComposing } from "@/lib/ui/ime"
import { FollowUpSendButton } from "@/components/chat/composer/follow-up-send-button"
import { useLatestTextInput } from "@/components/chat/composer/hooks/use-latest-text-input"
import { VoiceTranscriptionBridge } from "@/components/chat/composer/voice-transcription-bridge"
import {
  effectiveFollowUpIntent,
  followUpChoiceOf,
  followUpDefaultOf,
  SEND_IN_ORDER_OFFER_MS,
  type FollowUpIntent,
  type LiveSteerBlock,
} from "@/lib/chat/follow-up-intent"
import { restoreWithdrawnToComposer } from "@/lib/chat/restore-withdrawn"
import { hostStateActionOfferedHere } from "@/lib/sync/host-state-offered-actions"
import { useSettingsStore } from "@/stores/settings"
import { useHeldFollowUps, type HeldFollowUp } from "./use-held-follow-ups"

/**
 * Tallest the message box grows before it scrolls. Mirrors the `max-h-40`
 * class below, at the app's default 16px root: the JS fallback for WebViews
 * without `field-sizing` reads this one, the CSS path reads the class.
 */
const COMPOSER_MAX_HEIGHT_PX = 160

interface StagedFile {
  id: string
  name: string
  mediaType: string
  size: number
  /**
   * Read once, at staging time.
   *
   * A `File` handle would be cheaper to hold but cannot survive the draft, and
   * on iOS a picked file's handle can go stale while the app is backgrounded —
   * which is exactly the window a resumable upload exists to cover.
   */
  bytes: Uint8Array
  /** Computed at staging time so a resume never re-hashes the whole file. */
  hash?: string
  /** The Host-side upload this file is going through, once one has opened. */
  uploadId?: string
  /** Bytes the Host has confirmed. */
  uploadedBytes: number
}

/**
 * A file the restored draft names but whose bytes did not come back — evicted
 * by the draft quota, or saved before drafts kept bytes at all.
 *
 * Nothing here can be uploaded, so it is never sent. It is a reminder: shown
 * as a chip, said once in a toast, and kept in the stored draft (metadata
 * only) until the user dismisses it or a send goes out, so reopening the
 * session does not quietly forget that the message was meant to carry it.
 */
interface MissingAttachment {
  id: string
  name: string
  mediaType: string
  size: number
  hash?: string
  /** The Host upload it was going through, so dismissing it frees the slot. */
  uploadId?: string
  uploadedBytes?: number
}

export interface RemoteSessionComposerProps {
  sessionId: string
  /**
   * True while the host turn is producing. Stop appears beside send; a message
   * sent meanwhile goes out as a follow-up.
   */
  streaming: boolean
  /** Transport is down or reconnecting; sends cannot reach the desktop. */
  offline: boolean
  onSend: (
    text: string,
    attachments: readonly UploadableAttachment[],
    options?: RemoteSendOptions
  ) => Promise<void>
  onInterrupt: () => void
  /**
   * Hand a message to the Host's running turn (`turn.steer`); resolves whether
   * it went out. Absent where the Host takes no steer from this device: a
   * message sent mid-turn then waits as the next turn (audit F05).
   */
  onSteer?: (text: string) => Promise<boolean>
  /**
   * Whether the message `messageId` this composer sent has reached the
   * transcript, or the Host refused it there. A message queued on a Host that
   * holds it until the running turn ends is listed as waiting until then.
   */
  isShown?: (messageId: string) => boolean
  /**
   * Start a Router + Fusion run of the message instead of sending it
   * (ADR-0188). Passed only while the host would run one for this device;
   * absent, the composer has no run-mode entry at all.
   */
  onFusionRun?: (text: string, mode: "cascade" | "panel") => Promise<void>
}

/** The draft once messages the device held are back in it, each its own paragraph. */
function withReturnedText(draft: string, returned: readonly HeldFollowUp<StagedFile>[]): string {
  const text = returned
    .map((entry) => entry.text)
    .filter(Boolean)
    .join("\n\n")
  if (!text) return draft
  return draft.trim() ? `${draft}\n\n${text}` : text
}

export function RemoteSessionComposer({
  sessionId,
  streaming,
  offline,
  onSend,
  onInterrupt,
  onSteer,
  isShown,
  onFusionRun,
}: RemoteSessionComposerProps) {
  const t = useTranslations("mobile.remoteSessions.detail")
  const tFusion = useTranslations("routerFusionCompanion.composer")
  const tPutBack = useTranslations("chat.composer.putBack")
  const [fusionMode, setFusionMode] = useState<CompanionComposerMode>("direct")
  // The host stopped offering runs (switch off, grant revoked): the message
  // goes out as an ordinary send again rather than into a refusal.
  const runMode: CompanionComposerMode = onFusionRun ? fusionMode : "direct"
  const [draft, setDraft] = useState("")
  const [staged, setStaged] = useState<StagedFile[]>([])
  const [missing, setMissing] = useState<MissingAttachment[]>([])
  const [sending, setSending] = useState(false)
  const [composing, setComposing] = useState(false)
  // The microphone is open, or the words it heard are being tidied up.
  const [dictating, setDictating] = useState(false)
  const [restoredFor, setRestoredFor] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  // Settles this instance started. It has already dropped what each one sent
  // from its own state, so hearing its own settle back must not drop again.
  const ownSettlesRef = useRef(new WeakSet<SentDraftContent>())
  // Shell-style ↑/↓ recall of previously sent follow-ups, persisted per remote
  // session so the steer history survives a reload of the mobile shell.
  const history = useCommandHistory({ persistKey: `cmdhist:remote-session:${sessionId}` })

  // Dictated words land in the draft like typed ones; sending stays a tap.
  const { noteEdit } = history
  const writeDraft = useCallback(
    (next: string) => {
      setDraft(next)
      noteEdit()
    },
    [noteEdit]
  )
  const clearDraft = useCallback(() => setDraft(""), [])
  const textInput = useLatestTextInput({ value: draft, setInput: writeDraft, clear: clearDraft })

  // The next-intl translator is not a stable reference, and the restore below
  // must run once per session, not once per render.
  const tRef = useRef(t)
  useEffect(() => {
    tRef.current = t
  }, [t])

  /**
   * What this Host will take, or null when it cannot take attachments at all.
   *
   * Read from the negotiated runtime snapshot — the same place
   * `enqueueHostStateIntentIfAvailable` reads to decide whether the send path
   * exists — and NOT from `stores/remote-host`. That store is the desktop's
   * own registry of remote hosts; it is empty in the companion shell, which is
   * the only shell this view runs in, so gating on it hid the paperclip
   * everywhere it could ever have been useful.
   *
   * Gated on the operation rather than the feature id, because the operation
   * list is what the Host actually reports as healthy.
   */
  const runtime = useRuntimeSnapshot()
  const uploads = useMemo(() => {
    const host = runtime.host
    if (!host?.compatible) return null
    if (!host.operations.includes("session_attachment_upload_init")) return null
    const limits = host.limits
    return {
      accept: (limits?.attachmentAcceptTypes ?? ["image/*"]).join(","),
      maxFiles: limits?.attachmentMaxPerMessage ?? COMPOSER_MAX_ATTACHMENTS,
      maxBytes: limits?.attachmentMaxBytes ?? COMPOSER_MAX_ATTACHMENT_BYTES,
    }
  }, [runtime])
  const uploadsRef = useRef(uploads)
  useEffect(() => {
    uploadsRef.current = uploads
  }, [uploads])

  // Restore what was staged last time. A phone loses its process constantly —
  // a call, a background eviction, a reload — and a composer that came back
  // empty meant re-picking every file and re-uploading every byte. `hash` and
  // `uploadId` come back with them, so a restored file rejoins its upload at
  // the Host's write head instead of starting over.
  useEffect(() => {
    let cancelled = false
    void getDraft(sessionId)
      .then((row) => {
        if (cancelled || !row) return
        const restored: StagedFile[] = []
        const reminders: MissingAttachment[] = []
        for (const attachment of row.attachments ?? []) {
          // A row whose binary was evicted by the draft quota, or which
          // rehydrated as something other than a typed array, has nothing to
          // upload. It comes back as a reminder rather than as an empty file —
          // and never silently, or the text goes out without it and nobody
          // notices the file was meant to ride along.
          const bytes = readStoredBytes(attachment.bytes)
          if (bytes === undefined) {
            reminders.push(missingFromDraft(attachment))
            continue
          }
          restored.push({
            id: crypto.randomUUID(),
            name: attachment.name,
            mediaType: attachment.mediaType,
            size: bytes.byteLength,
            bytes,
            hash: attachment.hash,
            uploadId: attachment.uploadId,
            uploadedBytes: attachment.uploadedBytes ?? 0,
          })
        }
        // Text typed while the read was in flight wins: the stored draft used
        // to land on top of it the moment the read resolved, replacing what
        // the user was in the middle of writing. Read through the updater so
        // a keystroke not yet rendered still counts. Files are additive and
        // come back either way.
        setDraft((current) => (current.length > 0 ? current : row.text))
        if (restored.length > 0) {
          setStaged((current) => {
            // Anything picked during the load stays, after the restored files.
            // The Host's per-message ceiling still holds across the two: the
            // newest picks are the ones refused, exactly as a second pick that
            // overflowed would be.
            const merged = [...restored, ...current]
            const ceiling = uploadsRef.current?.maxFiles
            if (ceiling === undefined || merged.length <= ceiling) return merged
            toast.warning(tRef.current("attachmentTooMany", { max: ceiling }))
            return merged.slice(0, ceiling)
          })
        }
        if (reminders.length > 0) {
          setMissing((current) => [...reminders, ...current])
          toast.warning(tRef.current("attachmentMissingRestored", { count: reminders.length }))
        }
      })
      .catch(() => undefined)
      .finally(() => {
        // Set from the async continuation, not the effect body: `restoredFor`
        // still naming the PREVIOUS session is exactly the gate the persist
        // effect below needs while a switch is in flight.
        if (!cancelled) setRestoredFor(sessionId)
      })
    return () => {
      cancelled = true
    }
  }, [sessionId])

  // Persist only AFTER the restore has settled. Writing before it would save
  // the empty initial state over the draft we are in the middle of reading.
  // Reminders ride along as metadata-only entries: dropping them here would
  // forget them at the first keystroke after a restore.
  useEffect(() => {
    if (restoredFor !== sessionId) return
    setDraftDebounced(sessionId, draft, [
      ...staged.map((entry) => ({
        name: entry.name,
        mediaType: entry.mediaType,
        size: entry.size,
        bytes: entry.bytes,
        ...(entry.hash ? { hash: entry.hash } : {}),
        ...(entry.uploadId ? { uploadId: entry.uploadId } : {}),
        uploadedBytes: entry.uploadedBytes,
      })),
      ...missing.map(missingToDraft),
    ])
  }, [draft, missing, restoredFor, sessionId, staged])

  // A send of this session resolved somewhere else — an instance of this
  // composer that was unmounted while its send was in flight, the user having
  // gone back to the list and reopened the session. This instance restored
  // the draft that send took; drop exactly that and keep anything since.
  // Read through updaters so a restore whose state has not rendered yet is
  // still seen.
  useEffect(
    () =>
      onDraftSettled((event) => {
        if (event.sessionId !== sessionId) return
        if (event.databaseName !== activeDatabaseName()) return
        if (ownSettlesRef.current.has(event.sent)) return
        const { text, attachments } = event.sent
        setDraft((current) => (current === text ? "" : current))
        if (attachments.length > 0) {
          setStaged((current) => withoutSentFiles(current, attachments))
        }
      }),
    [sessionId]
  )

  // Grow with the text. `field-sizing: content` does this in CSS where the
  // WebView has it; older iOS and Android WebViews do not, so measure there.
  // Never mid-composition: forcing a reflow aborts the IME's buffer on mobile
  // WebViews and the keyboard appears to swallow characters.
  useEffect(() => {
    const element = textareaRef.current
    if (!element) return
    if (typeof CSS !== "undefined" && CSS.supports?.("field-sizing", "content")) return
    if (composing) return
    element.style.height = "auto"
    element.style.height = `${Math.min(element.scrollHeight, COMPOSER_MAX_HEIGHT_PX)}px`
  }, [composing, draft])

  const acceptFiles = useCallback(
    async (incoming: FileList | readonly File[] | null) => {
      if (!incoming || incoming.length === 0 || !uploads) return
      const prepared = await prepareComposerAttachments(Array.from(incoming), {
        maxFileSize: uploads.maxBytes,
        // This transport retains only the bytes it uploads. Refuse an original
        // above the Host limit rather than silently replacing it with a preview.
        optimizeImage: async (file) => file,
      })
      if (prepared.unsupportedCount > 0) toast.warning(t("attachmentUnsupported"))
      if (prepared.tooLargeCount > 0) {
        toast.warning(
          t("attachmentTooLarge", { max: Math.round(uploads.maxBytes / (1024 * 1024)) })
        )
      }
      if (prepared.files.length === 0) return
      // Read the bytes and hash them here, once. The hash is the Host's dedupe
      // key, so paying for it at staging time is what lets a retry — or a
      // restart — cost one round trip instead of the whole file.
      const entries: StagedFile[] = await Promise.all(
        prepared.files.map(async (file) => {
          const bytes = new Uint8Array(await file.arrayBuffer())
          return {
            id: crypto.randomUUID(),
            name: file.name,
            mediaType: file.type,
            size: bytes.byteLength,
            bytes,
            hash: await sha256Bytes(bytes),
            uploadedBytes: 0,
          }
        })
      )
      setStaged((current) => {
        // Headroom is read off the CURRENT list inside the updater, not from a
        // value captured when the picker opened: two quick picks would each see
        // the same stale count and together exceed the ceiling.
        const headroom = Math.max(0, uploads.maxFiles - current.length)
        if (entries.length > headroom) {
          toast.warning(t("attachmentTooMany", { max: uploads.maxFiles }))
        }
        return [...current, ...entries.slice(0, headroom)]
      })
    },
    [t, uploads]
  )

  // Material handed back from outside the composer — chiefly the sends Stop
  // took out of the outbox (`restoreWithdrawnToComposer`). Only events
  // addressed to this conversation are taken: the phone has one composer, but
  // an un-addressed event means "the focused desktop session", not this one.
  // Text and files are what this composer can hold; citations, a reply target
  // and context envelopes have nowhere to live here and are left behind.
  useEffect(() => {
    const onAppend = (event: Event) => {
      const detail = (event as CustomEvent<ComposerAppendDetail>).detail
      if (!composerAppendHasContent(detail) || detail.claimed) return
      if (detail.sessionId !== sessionId) return
      detail.claimed = true
      // Appended as written, line breaks included — the box is multi-line, so
      // two withdrawn messages stay two paragraphs. Joined to what is already
      // there the way the desktop composer joins them.
      const text = detail.text
      if (text?.trim()) {
        setDraft((current) => {
          const separator = current && !/\s$/.test(current) ? " " : ""
          return `${current}${separator}${text}`
        })
      }
      const missingNames = [...(detail.missing ?? [])]
      if (detail.files?.length) {
        if (uploads) void acceptFiles(detail.files)
        else missingNames.push(...detail.files.map((file) => file.name))
      }
      if (missingNames.length > 0) {
        toast.warning(
          tPutBack("missing", { count: missingNames.length, names: missingNames.join(", ") })
        )
      }
      // This composer has no programmatic send: the text stays a draft.
      if (detail.submit) detail.onSubmitted?.(false)
    }
    window.addEventListener(COMPOSER_APPEND_EVENT, onAppend)
    return () => window.removeEventListener(COMPOSER_APPEND_EVENT, onAppend)
  }, [acceptFiles, sessionId, tPutBack, uploads])

  const removeStaged = useCallback((id: string) => {
    setStaged((current) => {
      // Tell the Host too. The staging slot is bounded per (session, device),
      // so a file the user removed would otherwise hold one of six places
      // until its 30-minute TTL, and its bytes would sit on the desktop's disk
      // for the same period with nothing left that could reference them.
      const removed = current.find((entry) => entry.id === id)
      if (removed?.uploadId) void abortSessionAttachmentUpload(removed.uploadId)
      return current.filter((entry) => entry.id !== id)
    })
  }, [])

  const dismissMissing = useCallback(
    (id: string) => {
      // A reminder the user dismissed is a file they are not coming back with;
      // a Host upload it had opened holds a staging slot nothing can use.
      const dismissed = missing.find((entry) => entry.id === id)
      if (dismissed?.uploadId) void abortSessionAttachmentUpload(dismissed.uploadId)
      setMissing((current) => current.filter((entry) => entry.id !== id))
    },
    [missing]
  )

  /** Settle the stored draft for a confirmed send, remembering it is ours. */
  const settle = useCallback(
    (sent: SentDraftContent) => {
      ownSettlesRef.current.add(sent)
      void settleSentDraft(sessionId, sent).catch(() => undefined)
    },
    [sessionId]
  )

  // ── A message sent while the Host's turn runs (audit F05) ─────────────
  // Steer hands it to that turn (`turn.steer`, text only). Queue sends it as
  // its own turn: at once to a Host that holds it until the running turn ends,
  // else from this device once the Host is idle, since an older Host's runtime
  // would cut the running turn short for it.
  const tSteer = useTranslations("chat.steer")
  const tRunPanel = useTranslations("chat.runPanel")
  const followUpDefault = useSettingsStore((s) => followUpDefaultOf(s.settings?.composerBehavior))
  const steerBlock: LiveSteerBlock | null = !onSteer
    ? "host"
    : staged.length > 0
      ? "attachments"
      : hostStateActionOfferedHere("turn.steer")
        ? null
        : "host"
  const followUpChoice = followUpChoiceOf(followUpDefault, steerBlock)
  const returnHeld = useCallback(
    (entries: readonly HeldFollowUp<StagedFile>[], reason: "failed" | "stopped" | "closed") => {
      if (reason === "closed") {
        // This composer is going away: the words go onto the stored draft,
        // and the files are named so the next visit can ask for them again.
        void restoreWithdrawnToComposer(
          sessionId,
          entries.map((entry) => ({
            actionId: entry.id,
            messageId: entry.messageId,
            text: entry.text,
            attachmentNames: entry.files.map((file) => file.name),
          }))
        ).catch((error) => console.error("returning held follow-ups failed", error))
        return
      }
      setDraft((current) => withReturnedText(current, entries))
      const files = entries.flatMap((entry) => entry.files)
      if (files.length > 0) setStaged((current) => [...current, ...files])
    },
    [sessionId]
  )
  const heldFollowUps = useHeldFollowUps<StagedFile>({
    streaming,
    offline,
    afterTurnOnHost: hostStateEnqueueAfterTurnNegotiatedIn(runtime),
    ...(isShown ? { isShown } : {}),
    send: (entry) =>
      onSend(
        entry.text,
        entry.files.map((file) => ({
          name: file.name,
          mediaType: file.mediaType,
          bytes: file.bytes,
          ...(file.hash ? { hash: file.hash } : {}),
        })),
        { messageId: entry.messageId }
      ),
    onReturn: returnHeld,
  })
  // Stop gives back what this device still holds for the turn after it, as the
  // desktop's Stop puts queued follow-ups back in the box. A message already on
  // the Host runs there as the next turn.
  // As there, two or more can still go out as they were queued: one turn each.
  const { hold: holdFollowUp } = heldFollowUps
  const sendInOrder = useStableCallback(
    (returned: readonly HeldFollowUp<StagedFile>[], before: string, after: string) => {
      const files = new Set(returned.flatMap((entry) => entry.files.map((file) => file.id)))
      const present = staged.filter((file) => files.has(file.id))
      if (draft !== after || present.length < files.size) {
        toast.info(tSteer("sendInOrderChanged"))
        return
      }
      setDraft(before)
      setStaged((current) => current.filter((file) => !files.has(file.id)))
      for (const { text, files, fallback } of returned) {
        holdFollowUp({ text, files, ...(fallback ? { fallback } : {}) }, "last")
      }
    }
  )
  const orderOfferRef = useRef<string | number | null>(null)
  useEffect(
    () => () => {
      // Its draft leaves with this composer, so the offer has nothing to act on.
      if (orderOfferRef.current !== null) toast.dismiss(orderOfferRef.current)
    },
    []
  )
  const stop = useCallback(() => {
    const returned = heldFollowUps.returnAll("stopped")
    onInterrupt()
    if (returned.length === 0) return
    const notice = tSteer("restoredOnStop", { count: returned.length })
    if (returned.length < 2) {
      toast.info(notice)
      return
    }
    const after = withReturnedText(draft, returned)
    orderOfferRef.current = toast.info(notice, {
      duration: SEND_IN_ORDER_OFFER_MS,
      action: {
        label: tSteer("sendInOrder"),
        onClick: () => sendInOrder(returned, draft, after),
      },
    })
  }, [draft, heldFollowUps, onInterrupt, sendInOrder, tSteer])

  const submit = useCallback(
    async (request?: { intent?: FollowUpIntent; alternate?: boolean; stopAndSend?: boolean }) => {
    // What is still being heard is not in the draft yet.
    if (sending || dictating) return
    // The exact string the stored draft holds — the settle below compares
    // against it, and the persist effect saves the box untrimmed.
    const sentDraft = draft
    const text = draft.trim()
    if (!text && staged.length === 0) return
    // `{{parameter}}` tokens arrive here whenever a desktop draft syncs across:
    // `draft.replace` carries the TEXT, but not the values bound to it, so a
    // half-filled template reaches this device with its holes and nothing to
    // fill them from. Refuse rather than ship a literal `{{module}}` to the
    // model, which will act as though it understood.
    //
    // Deliberately reads the tokens out of the text rather than out of a
    // binding: that is what makes the refusal hold on a device the binding
    // never reached, which is the only case that matters here. Filling them is
    // desktop-only for now, so the message says where to go.
    const unfilled = listParamTokens(text, computeCodeRanges(text))
    if (unfilled.length > 0) {
      toast.error(t("templateParamsUnfilled", { count: unfilled.length }))
      return
    }
    // Same shape of problem for folded pastes. This composer never folds one,
    // so a `[Pasted N lines #k]` here came from a desktop draft whose body
    // stayed on the desktop (`pastedBlocks` is device-local). Sending it would
    // hand the model a placeholder in place of the text the user pasted.
    const orphanPastes = findPastePlaceholders(text)
    if (orphanPastes.length > 0) {
      toast.error(t("pastedBlocksMissing", { count: orphanPastes.length }))
      return
    }
    const reminderIds = new Set(missing.map((entry) => entry.id))
    if (runMode !== "direct" && onFusionRun) {
      // A Cascade or Panel run reads text; attachments would be dropped on the
      // floor, so the composer says so and keeps everything where it is.
      if (staged.length > 0 || !text) {
        toast.warning(tFusion("textOnly"))
        return
      }
      setSending(true)
      try {
        await onFusionRun(text, runMode)
        history.record(text)
        settle({ text: sentDraft, attachments: [] })
        setDraft((current) => (current === sentDraft ? "" : current))
        // The message went out; a reminder of what it was meant to carry has
        // nothing left to remind about.
        setMissing((current) => current.filter((entry) => !reminderIds.has(entry.id)))
      } catch (error) {
        toast.error(
          tFusion("startFailed", {
            message: error instanceof Error ? error.message : String(error),
          })
        )
      } finally {
        setSending(false)
      }
      return
    }
    if (streaming) {
      // Mid-turn: what the person picked, unless steering cannot reach the
      // turn — then the message waits as the next turn (audit F05).
      const intent: FollowUpIntent = request?.stopAndSend
        ? "queue"
        : effectiveFollowUpIntent(
            request?.intent ??
              (request?.alternate ? followUpChoice.alternate : followUpChoice.primary),
            steerBlock
          )
      let fallback: "runtime" | undefined
      if (intent === "steer" && onSteer) {
        setSending(true)
        let took = false
        try {
          took = await onSteer(text)
        } catch {
          // `onSteer` already said why; the words stay in the box.
          return
        } finally {
          setSending(false)
        }
        if (took) {
          history.record(text)
          settle({ text: sentDraft, attachments: [] })
          setDraft((current) => (current === sentDraft ? "" : current))
          setMissing((current) => current.filter((entry) => !reminderIds.has(entry.id)))
          return
        }
        // No Host took the steer: it waits as the next turn, marked as such.
        fallback = "runtime"
      }
      const files = staged
      heldFollowUps.hold(
        { text, files, ...(fallback ? { fallback } : {}) },
        request?.stopAndSend ? "first" : "last"
      )
      if (text) history.record(text)
      const heldIds = new Set(files.map((entry) => entry.id))
      setDraft((current) => (current === sentDraft ? "" : current))
      setStaged((current) => current.filter((entry) => !heldIds.has(entry.id)))
      setMissing((current) => current.filter((entry) => !reminderIds.has(entry.id)))
      // Stop and send: the message goes ahead of what this device still holds,
      // and runs once the turn has stopped.
      if (request?.stopAndSend) onInterrupt()
      return
    }
    const files = staged
    setSending(true)
    try {
      const uploadables: UploadableAttachment[] = files.map((entry) => ({
        name: entry.name,
        mediaType: entry.mediaType,
        bytes: entry.bytes,
        ...(entry.hash ? { hash: entry.hash } : {}),
      }))
      await onSend(text, uploadables, {
        onUploadProgress: (index, progress) => {
          const target = files[index]
          if (!target) return
          setStaged((current) =>
            current.map((entry) =>
              entry.id === target.id
                ? {
                    ...entry,
                    uploadedBytes: progress.uploadedBytes,
                    uploadId: progress.uploadId,
                  }
                : entry
            )
          )
        },
      })
      // Only now. Everything above can fail, and the composer is the only place
      // the text and the files still exist. The draft loses exactly what this
      // send took — the Host has the message, so keeping a copy of the bytes
      // here is only a way to send them twice — and nothing written since.
      if (text) history.record(text)
      settle({ text: sentDraft, attachments: files.map(sentAttachmentOf) })
      const sentIds = new Set(files.map((entry) => entry.id))
      setDraft((current) => (current === sentDraft ? "" : current))
      setStaged((current) => current.filter((entry) => !sentIds.has(entry.id)))
      setMissing((current) => current.filter((entry) => !reminderIds.has(entry.id)))
    } catch {
      // `onSend` already told the user what went wrong; keeping the staged
      // state IS the recovery, and a second toast here would just repeat it.
      setStaged((current) => current.map((entry) => ({ ...entry, uploadedBytes: 0 })))
    } finally {
      setSending(false)
    }
    },
    [
      dictating,
      draft,
      followUpChoice,
      heldFollowUps,
      history,
      missing,
      onFusionRun,
      onInterrupt,
      onSend,
      onSteer,
      runMode,
      sending,
      settle,
      staged,
      steerBlock,
      streaming,
      t,
      tFusion,
    ]
  )

  const blocked = offline || sending
  const cannotSend = blocked || dictating
  const hasContent = draft.trim().length > 0 || staged.length > 0

  return (
    <div className="border-t p-2">
      {heldFollowUps.held.length > 0 ? (
        // Messages queued for the turns after this one, oldest first, each its
        // own turn. × drops one this device still holds; one on its way to the
        // Host can no longer be dropped, so it shows that it is going out; one
        // already there waits and leaves this list when its row arrives.
        <ul className="flex flex-col gap-0.5 px-1 pb-2" data-testid="remote-held-follow-ups">
          {heldFollowUps.held.map((entry, index) => (
            <li
              key={entry.id}
              className="flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground"
              data-testid="remote-held-follow-up"
            >
              <ListEndIcon aria-hidden className="size-3 shrink-0" />
              <span
                className={cn(
                  "shrink-0 tabular-nums",
                  entry.fallback && "rounded bg-warning/10 px-1 text-warning-ink"
                )}
                title={entry.fallback ? tSteer(`fallback.${entry.fallback}`) : tSteer("nextHint")}
              >
                {entry.fallback ? tSteer("fallbackLabel") : tSteer("next")}
                {heldFollowUps.held.length > 1
                  ? ` · ${tSteer("position", { index: index + 1, total: heldFollowUps.held.length })}`
                  : ""}
              </span>
              <span className="min-w-0 flex-1 truncate text-foreground/80">
                {entry.text ||
                  tRunPanel("queueAttachmentsOnly", { count: entry.files.length })}
              </span>
              {entry.sent ? null : entry.id === heldFollowUps.inFlightId ? (
                <Spinner
                  className="size-3 shrink-0"
                  label={t("queuedSending")}
                  data-testid="remote-held-follow-up-sending"
                />
              ) : (
                <button
                  type="button"
                  className="touch-hit shrink-0 rounded hover:text-foreground"
                  aria-label={tRunPanel("ariaRemoveQueued")}
                  onClick={() => heldFollowUps.remove(entry.id)}
                  data-testid="remote-held-follow-up-remove"
                >
                  <XIcon aria-hidden className="size-3" />
                </button>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      {offline ? (
        <p className="px-1 pb-1 text-[11px] text-muted-foreground" data-testid="remote-offline-hint">
          {t("offlineHint")}
        </p>
      ) : null}
      {missing.length > 0 ? (
        <div className="flex flex-col gap-1 px-1 pb-2" data-testid="remote-missing-attachments">
          <p className="text-[11px] text-muted-foreground">{t("attachmentMissingLabel")}</p>
          <Attachments variant="inline">
            {missing.map((entry) => (
              <Attachment
                key={entry.id}
                data={asAttachmentData(entry)}
                onRemove={sending ? undefined : () => dismissMissing(entry.id)}
                className="border-dashed text-muted-foreground"
                data-testid="remote-missing-attachment-chip"
              >
                <AttachmentInfo />
                {sending ? null : (
                  <AttachmentRemove
                    label={t("attachmentMissingDismissAria", { name: entry.name })}
                    // Same as the staged chips: no hover on a phone, so the ×
                    // shows on touch and on focus, with a 44px hit area.
                    className="touch-hit focus-visible:opacity-100 pointer-coarse:opacity-100"
                    data-testid="remote-missing-attachment-dismiss"
                  />
                )}
              </Attachment>
            ))}
          </Attachments>
        </div>
      ) : null}
      {staged.length > 0 ? (
        <Attachments variant="inline" className="px-1 pb-2" data-testid="remote-staged-attachments">
          {staged.map((entry) => (
            <div key={entry.id} className="flex flex-col gap-1">
              <Attachment
                data={asAttachmentData(entry)}
                onRemove={sending ? undefined : () => removeStaged(entry.id)}
                data-testid="remote-attachment-chip"
              >
                <AttachmentInfo />
                {sending ? null : (
                  <AttachmentRemove
                    label={t("attachmentRemoveAria")}
                    // The inline chip's × only appears on hover, which a phone
                    // has none of: shown on touch and on focus, with a 44px
                    // hit area on a 20px glyph.
                    className="touch-hit focus-visible:opacity-100 pointer-coarse:opacity-100"
                    data-testid="remote-attachment-remove"
                  />
                )}
              </Attachment>
              {sending ? (
                <Progress
                  value={progressPercent(entry)}
                  aria-label={t("attachmentUploading", { name: entry.name })}
                  data-testid="remote-attachment-progress"
                  className="h-1"
                />
              ) : null}
            </div>
          ))}
        </Attachments>
      ) : null}
      <div className="flex items-end gap-2">
        {onFusionRun ? (
          <CompanionFusionModePicker
            mode={runMode}
            onModeChange={setFusionMode}
            disabled={blocked}
          />
        ) : null}
        {uploads ? (
          <>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept={uploads.accept}
              className="hidden"
              data-testid="remote-attach-input"
              onChange={(event) => {
                void acceptFiles(event.target.files)
                // Clear so picking the same file twice in a row still fires.
                event.target.value = ""
              }}
            />
            <Button
              size="icon"
              variant="ghost"
              disabled={blocked}
              onClick={() => fileInputRef.current?.click()}
              aria-label={t("attachAria")}
              data-testid="remote-attach"
            >
              <PaperclipIcon className="h-4 w-4" />
            </Button>
          </>
        ) : null}
        <Textarea
          ref={textareaRef}
          rows={1}
          value={draft}
          disabled={sending}
          enterKeyHint="send"
          className="max-h-40 min-h-9 min-w-0 flex-1 resize-none py-2"
          onChange={(e) => {
            setDraft(e.target.value)
            history.noteEdit()
          }}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={() => setComposing(false)}
          onKeyDown={(e) => {
            // ↑/↓ recall only from the first/last line, so moving the caret
            // through a multi-line message still works.
            if (handleHistoryArrowKey(e, history, setDraft)) return
            // Enter sends; Shift+Enter is a line break; an IME's confirming
            // Enter (WebKit reports it after compositionend) picks a candidate.
            if (e.key !== "Enter" || e.shiftKey || isImeComposing(e)) return
            e.preventDefault()
            // ⌥/Alt+Enter: the other follow-up intent while the turn runs.
            if (!cannotSend) void submit(e.altKey ? { alternate: true } : undefined)
          }}
          placeholder={t("composerPlaceholder")}
          aria-label={t("composerAria")}
          data-testid="remote-composer-input"
        />
        <VoiceTranscriptionBridge
          compact
          dictationOnly
          disabled={sending}
          destinationKey={sessionId}
          textInput={textInput}
          textareaRef={textareaRef}
          onListeningChange={setDictating}
        />
        {/* While the turn runs, both: a follow-up still has to be sendable by
            tap — Enter is not something every phone keyboard offers — and Stop
            sits beside it rather than in its place. The follow-up control says
            whether it steers the turn or queues the next one, and its menu
            offers the other (audit F05). A Cascade or Panel run keeps the
            plain send: it starts its own run. */}
        {streaming && runMode === "direct" ? (
          <FollowUpSendButton
            state={{ disabled: cannotSend || !hasContent, busy: sending }}
            choice={followUpChoice}
            onSend={(intent) => void submit({ intent })}
            onStopAndSend={() => void submit({ stopAndSend: true })}
            busyLabel={t("sendAria")}
            buttonClass="size-9"
            isMobile
            sendOnEnter
          />
        ) : (
          <Button
            size="icon"
            disabled={cannotSend || !hasContent}
            onClick={() => void submit()}
            aria-label={t("sendAria")}
            data-testid="remote-send"
          >
            <SendIcon className="h-4 w-4" />
          </Button>
        )}
        {streaming ? (
          <Button
            size="icon"
            variant="outline"
            onClick={stop}
            aria-label={t("interruptAria")}
            data-testid="remote-interrupt"
          >
            <SquareIcon className="h-4 w-4" />
          </Button>
        ) : null}
      </div>
    </div>
  )
}

/** The vendored chip primitives read a `FileUIPart`; project one from the record. */
function asAttachmentData(
  entry: Pick<StagedFile, "id" | "name" | "mediaType">
): FileUIPart & { id: string } {
  return {
    id: entry.id,
    type: "file",
    url: "",
    mediaType: entry.mediaType,
    filename: entry.name,
  }
}

function progressPercent(entry: StagedFile): number {
  if (entry.size <= 0) return 0
  return Math.min(100, Math.round((entry.uploadedBytes / entry.size) * 100))
}

function missingFromDraft(attachment: DraftAttachmentMeta): MissingAttachment {
  return {
    id: crypto.randomUUID(),
    name: attachment.name,
    mediaType: attachment.mediaType,
    size: Number.isFinite(attachment.size) ? attachment.size : 0,
    ...(attachment.hash ? { hash: attachment.hash } : {}),
    ...(attachment.uploadId ? { uploadId: attachment.uploadId } : {}),
    ...(attachment.uploadedBytes !== undefined ? { uploadedBytes: attachment.uploadedBytes } : {}),
  }
}

/** A reminder as the stored draft keeps it: metadata, never bytes. */
function missingToDraft(entry: MissingAttachment): DraftAttachmentMeta {
  return {
    name: entry.name,
    mediaType: entry.mediaType,
    size: entry.size,
    ...(entry.hash ? { hash: entry.hash } : {}),
    ...(entry.uploadId ? { uploadId: entry.uploadId } : {}),
    ...(entry.uploadedBytes !== undefined ? { uploadedBytes: entry.uploadedBytes } : {}),
  }
}

function sentAttachmentOf(entry: StagedFile): SentDraftAttachment {
  return {
    name: entry.name,
    mediaType: entry.mediaType,
    size: entry.size,
    ...(entry.hash ? { hash: entry.hash } : {}),
  }
}

/**
 * `entries` without one entry for each sent attachment it accounts for, each
 * match used once. The content hash is matched first — it is the only identity
 * that cannot confuse two files — and name, type and size only where either
 * side lacks one. Returns `entries` itself when nothing matched.
 */
function withoutSentFiles(
  entries: StagedFile[],
  sent: readonly SentDraftAttachment[]
): StagedFile[] {
  const remaining = [...sent]
  const dropped = new Set<string>()
  for (const entry of entries) {
    if (!entry.hash) continue
    const at = remaining.findIndex((candidate) => candidate.hash === entry.hash)
    if (at < 0) continue
    remaining.splice(at, 1)
    dropped.add(entry.id)
  }
  for (const entry of entries) {
    if (dropped.has(entry.id)) continue
    const at = remaining.findIndex(
      (candidate) =>
        (!entry.hash || !candidate.hash) &&
        candidate.name === entry.name &&
        candidate.mediaType === entry.mediaType &&
        (candidate.size === undefined || candidate.size === entry.size)
    )
    if (at < 0) continue
    remaining.splice(at, 1)
    dropped.add(entry.id)
  }
  return dropped.size === 0 ? entries : entries.filter((entry) => !dropped.has(entry.id))
}
