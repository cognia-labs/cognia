"use client"
import { memo, useCallback, useRef, useState, type RefObject } from "react"
import type { ChatSession } from "@cognia/agent-config-types"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { useIsomorphicLayoutEffect } from "@/hooks/use-isomorphic-layout-effect"
import type { DictationTargetKind } from "@/lib/shortcuts/ipc"
import { normalizeDictationHotwords, speechSettingsView } from "@/lib/speech/settings"

import {
  usePromptInputController,
  type TextInputContext,
} from "@/components/ai-elements/prompt-input"
import { useComposerIntentStore } from "@/stores/chat/composer-intent-store"

import { useLatestTextInput } from "./hooks/use-latest-text-input"
import { VoiceControls } from "./voice-controls"

interface VoiceBridgeProps {
  disabled?: boolean
  textInput: TextInputContext
  destinationKey: string | null
  session?: ChatSession | null
  targetKind?: DictationTargetKind
  textareaRef?: RefObject<HTMLTextAreaElement | null>
  onListeningChange?: (active: boolean) => void
  toggleSignal?: number
  dictationOnly?: boolean
}

interface Recording {
  before: string
  after: string
  expected: string
  raw: string
  autoFormat: boolean
}

// Engines differ on whether a final segment carries its leading space.
// Chinese boundaries and punctuation must stay together.
function joinWords(left: string, right: string) {
  const separate =
    /[\p{Script=Latin}\p{N}]/u.test(left.slice(-1)) && /^[\p{Script=Latin}\p{N}]/u.test(right)
  return left + (separate ? " " : "") + right
}

function selection(text: string, el: HTMLTextAreaElement | null | undefined, whole = false) {
  if (el && el.value === text && (!whole || el.selectionStart !== el.selectionEnd)) {
    return [el.selectionStart, el.selectionEnd] as const
  }
  return [whole ? 0 : text.length, text.length] as const
}

/** A recording owns a span of the draft in its original pane. Interim results
 * stay in VoiceControls, so neither draft persistence nor suggestions see them. */
export const VoiceTranscriptionBridge = memo(function VoiceTranscriptionBridge(
  props: VoiceBridgeProps
) {
  const current = useRef(props.destinationKey)
  useIsomorphicLayoutEffect(() => {
    current.current = props.destinationKey
  }, [props.destinationKey])
  return <RecordingBridge key={props.destinationKey ?? ""} {...props} current={current} />
})

function RecordingBridge({
  textInput,
  disabled,
  destinationKey,
  session,
  targetKind,
  textareaRef,
  current,
  ...controls
}: VoiceBridgeProps & { current: RefObject<string | null> }) {
  const t = useTranslations("chat.composer.voice")
  const active = useRef<Recording | null>(null)
  const job = useRef<AbortController | null>(null)
  const [formatting, setFormatting] = useState(false)
  const [undo, setUndo] = useState<{ expected: string; original: string; caret: number } | null>(
    null
  )
  const undoRef = useRef(undo)
  const cancel = useCallback(() => {
    job.current?.abort()
    job.current = null
    setFormatting(false)
  }, [])

  useIsomorphicLayoutEffect(() => {
    if (disabled) {
      cancel()
      active.current = null
      setUndo(null)
    }
    return () => {
      job.current?.abort()
      job.current = null
      undoRef.current = null
    }
  }, [disabled, cancel])

  function write(value: string, caret: number) {
    textInput.setInput(value)
    const el = textareaRef?.current
    if (el)
      requestAnimationFrame(() => {
        if (textareaRef?.current === el && el.value === value && current.current === destinationKey)
          el.setSelectionRange(caret, caret)
      })
  }
  function restore() {
    const item = undoRef.current
    if (!item || current.current !== destinationKey) return
    undoRef.current = null
    setUndo(null)
    if (textInput.value !== item.expected) {
      toast.info(t("draftChanged"))
      return
    }
    write(item.original, item.caret)
  }
  async function format(span: Recording) {
    if (
      !span.raw.trim() ||
      span.expected !== textInput.value ||
      disabled ||
      job.current ||
      current.current !== destinationKey
    )
      return
    const prefs = speechSettingsView.get()?.dictation
    const controller = new AbortController()
    job.current = controller
    setFormatting(true)
    const unsubscribe = span.autoFormat
      ? speechSettingsView.subscribe((settings) => {
          if (settings?.dictation?.autoFormat !== true) controller.abort()
        })
      : undefined
    try {
      const { formatDictation } = await import("@/lib/chat/completion/dictation")
      if (controller.signal.aborted || textInput.value !== span.expected) return
      const result = await formatDictation({
        text: span.raw,
        style: prefs?.style ?? "auto",
        targetKind,
        hotwords: normalizeDictationHotwords(prefs?.hotwords),
        session,
        signal: controller.signal,
      })
      if (controller.signal.aborted || current.current !== destinationKey) return
      if (textInput.value !== span.expected) {
        toast.info(t("draftChanged"))
        return
      }
      if (result === span.raw) {
        toast.info(t("unchanged"))
        return
      }
      const expected = span.before + result + span.after
      const item = {
        expected,
        original: span.expected,
        caret: span.before.length + span.raw.length,
      }
      undoRef.current = item
      setUndo(item)
      write(expected, span.before.length + result.length)
      const editor = textareaRef?.current
      toast.success(t("formatted"), {
        action: {
          label: t("undo"),
          onClick: () => {
            if (undoRef.current === item) return restore()
            // The welcome popover can unmount while its composer remains.
            // Use the live element because the menu's text handle has stopped
            // observing changes. A different editor must never receive this undo.
            if (
              destinationKey === null &&
              !controls.dictationOnly &&
              editor?.isConnected &&
              textareaRef?.current === editor &&
              !editor.disabled &&
              !editor.readOnly &&
              editor.value === item.expected
            ) {
              write(item.original, item.caret)
            }
          },
        },
      })
    } catch (error) {
      if (controller.signal.aborted) return
      const reason = error && typeof error === "object" && "reason" in error ? error.reason : null
      toast.error(
        reason === "pii"
          ? t("privacyBlocked")
          : reason === "no-model"
            ? t("noModel")
            : reason === "timeout"
              ? t("timedOut")
              : t("formatFailed")
      )
    } finally {
      unsubscribe?.()
      if (job.current === controller) {
        job.current = null
        setFormatting(false)
      }
    }
  }

  function onDictationStart() {
    cancel()
    const text = textInput.value
    const [start, end] = selection(text, textareaRef?.current)
    active.current = {
      expected: text,
      before: text.slice(0, start),
      after: text.slice(end),
      raw: "",
      autoFormat: speechSettingsView.get()?.dictation?.autoFormat === true,
    }
  }
  function onTranscription(text: string) {
    if (!text.trim()) return
    if (current.current !== destinationKey) {
      if (destinationKey)
        useComposerIntentStore
          .getState()
          .stage(destinationKey, { candidateId: crypto.randomUUID(), prompt: text, mode: "append" })
      return
    }
    const draft = textInput.value
    const span = active.current
    if (!span || draft !== span.expected) {
      // Live Voice, or an edit during capture. Never send the user's edits
      // to the formatting model or replace text at a stale cursor.
      active.current = null
      textInput.setInput(joinWords(draft, text))
      return
    }
    const raw = joinWords(span.raw, text.trim())
    if (!span.raw) {
      span.before = joinWords(span.before, raw).slice(0, -raw.length)
      span.after = joinWords(raw, span.after).slice(raw.length)
    }
    span.raw = raw
    span.expected = span.before + raw + span.after
    write(span.expected, span.before.length + raw.length)
  }
  function onDictationEnd() {
    const span = active.current
    active.current = null
    if (span?.autoFormat && speechSettingsView.get()?.dictation?.autoFormat === true)
      void format(span)
  }
  function manual() {
    const text = textInput.value
    const [start, end] = selection(text, textareaRef?.current, true)
    const selected = text.slice(start, end)
    const raw = selected.trim()
    if (!raw) {
      toast.info(t("emptyDraft"))
      return
    }
    const coreStart = start + selected.indexOf(raw)
    void format({
      raw,
      before: text.slice(0, coreStart),
      after: text.slice(coreStart + raw.length),
      expected: text,
      autoFormat: false,
    })
  }
  return (
    <VoiceControls
      {...controls}
      disabled={disabled}
      onTranscription={onTranscription}
      onDictationStart={onDictationStart}
      onDictationEnd={onDictationEnd}
      onDictationCancel={() => {
        active.current = null
      }}
      onFormat={manual}
      formatting={formatting}
      onCancelFormat={cancel}
      onUndo={undo ? restore : undefined}
    />
  )
}

/**
 * The welcome composer's voice row in its More menu (ADR-0270 §6). The menu
 * sits outside the box, so this reads the box's text handle from the prompt
 * input it is rendered under; it is mounted only while the menu is open, which
 * the composer holds open for as long as a dictation runs.
 */
export function WelcomeVoiceTranscription({
  disabled,
  textareaRef,
  onListeningChange,
}: {
  disabled?: boolean
  textareaRef?: RefObject<HTMLTextAreaElement | null>
  onListeningChange: (listening: boolean) => void
}) {
  const controller = usePromptInputController()
  const textInput = useLatestTextInput(controller.textInput)
  return (
    <VoiceTranscriptionBridge
      disabled={disabled}
      textInput={textInput}
      destinationKey={null}
      textareaRef={textareaRef}
      onListeningChange={onListeningChange}
    />
  )
}
