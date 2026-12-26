"use client"
import { memo, useEffect, useRef } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import type { AttachmentsContext, TextInputContext } from "@/components/ai-elements/prompt-input"
import {
  COMPOSER_APPEND_EVENT,
  composerAppendHasContent,
  type ComposerAppendDetail,
} from "@/lib/chat/composer-append"
import {
  selectComposerCarriedPreambles,
  selectComposerCitedRefs,
  selectComposerReplyTo,
  useChatStore,
} from "@/stores/chat"

/**
 * Lets components outside the PromptInput controller context (e.g. the OCR
 * result card in the message list, a sidechat handing a conclusion back, or a
 * stopped turn putting its queued follow-ups back) stage material in the
 * composer by dispatching `COMPOSER_APPEND_EVENT`. Text is appended; files are
 * staged as attachments; citations, reply target and carried envelopes go to
 * this conversation's composer state, where the send path reads them.
 */
export const ComposerAppendBridge = memo(function ComposerAppendBridge({
  sessionId,
  textInput,
  attachments,
  addFiles,
  requestSubmit,
}: {
  sessionId?: string
  /** The composer's stable text handle — see `VoiceTranscriptionBridge`. */
  textInput: TextInputContext
  /** What is staged now, to take put-back files out again. */
  attachments: Pick<AttachmentsContext, "files" | "remove">
  /** Stage files the way a drop or paste does; resolves with the ones that were staged. */
  addFiles: (files: File[]) => Promise<readonly File[]>
  requestSubmit: (text: string, onSubmitted?: (sent: boolean) => void) => void
}) {
  const t = useTranslations("chat.composer.putBack")
  const activeSessionId = useChatStore((s) => s.activeSessionId)
  const attachmentsRef = useRef(attachments)
  useEffect(() => {
    attachmentsRef.current = attachments
  }, [attachments])
  // The conversation this composer shows, or none once it is gone: material
  // can only be taken back from the box it was put into.
  const shownRef = useRef<object | null>(null)
  useEffect(() => {
    shownRef.current = {}
    return () => {
      shownRef.current = null
    }
  }, [sessionId])
  useEffect(() => {
    const onAppend = (e: Event) => {
      const detail = (e as CustomEvent<ComposerAppendDetail>).detail
      if (!composerAppendHasContent(detail) || detail.claimed) return
      // Addressed events go to exactly one composer. An un-addressed event is
      // legacy shorthand for "the active session", which keeps the single-pane
      // callers working without making every composer echo it.
      const target = detail.sessionId ?? activeSessionId
      if (target && target !== sessionId) return
      detail.claimed = true
      const text = detail.text
      const before = textInput.value
      let appended = before
      if (text && text.trim()) {
        const sep = before && !before.endsWith(" ") ? " " : ""
        appended = `${before}${sep}${text}`
        textInput.setInput(appended)
      }
      const staged = detail.files?.length ? addFiles([...detail.files]) : Promise.resolve([])
      const chat = useChatStore.getState()
      const slice = sessionId ?? null
      const heldCitations = selectComposerCitedRefs(chat, slice)
      const heldEnvelopes = selectComposerCarriedPreambles(chat, slice)
      for (const ref of detail.citations ?? []) chat.addCitedRef(ref, slice)
      if (detail.submit) requestSubmit(appended, detail.onSubmitted)
      if (detail.carried?.length) chat.addCarriedPreambles([...detail.carried], slice)
      // A reply the user already picked here wins over the one coming back.
      const replyTo = selectComposerReplyTo(chat, slice) ? undefined : detail.replyTo
      if (replyTo) chat.setReplyTo(replyTo, slice)
      if (detail.missing?.length) {
        toast.warning(
          t("missing", { count: detail.missing.length, names: detail.missing.join(", ") })
        )
      }
      // Only what this event added: a chip the person had staged themself stays.
      const citations = (detail.citations ?? []).filter(
        (ref) => !heldCitations.some((held) => held.id === ref.id)
      )
      const envelopes = (detail.carried ?? []).filter(
        (carried) => !heldEnvelopes.some((held) => held.preamble === carried.preamble)
      )
      const shown = shownRef.current
      detail.onTakeBack?.(async () => {
        const files = await staged
        if (!shown || shownRef.current !== shown) return false
        const now = useChatStore.getState()
        const cited = selectComposerCitedRefs(now, slice)
        const carried = selectComposerCarriedPreambles(now, slice)
        const items = files.map((file) =>
          attachmentsRef.current.files.find((item) => item.sourceFile === file)
        )
        const untouched =
          textInput.value === appended &&
          items.every((item) => item !== undefined) &&
          citations.every((ref) => cited.some((held) => held.id === ref.id)) &&
          envelopes.every((one) => carried.some((held) => held.preamble === one.preamble)) &&
          (!replyTo || selectComposerReplyTo(now, slice) === replyTo)
        if (!untouched) return false
        textInput.setInput(before)
        for (const item of items) if (item) attachmentsRef.current.remove(item.id)
        for (const ref of citations) now.removeCitedRef(ref.id, slice)
        for (const one of envelopes) {
          const index = selectComposerCarriedPreambles(useChatStore.getState(), slice).findIndex(
            (held) => held.preamble === one.preamble
          )
          if (index >= 0) now.removeCarriedPreamble(index, slice)
        }
        if (replyTo) now.setReplyTo(null, slice)
        return true
      })
    }
    window.addEventListener(COMPOSER_APPEND_EVENT, onAppend)
    return () => window.removeEventListener(COMPOSER_APPEND_EVENT, onAppend)
  }, [textInput, activeSessionId, sessionId, addFiles, requestSubmit, t])
  return null
})
