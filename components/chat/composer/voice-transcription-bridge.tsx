"use client"
import { memo, useCallback, useEffect, useRef } from "react"

import {
  usePromptInputController,
  type TextInputContext,
} from "@/components/ai-elements/prompt-input"
import { useComposerIntentStore } from "@/stores/chat/composer-intent-store"

import { useLatestTextInput } from "./hooks/use-latest-text-input"
import { VoiceControls } from "./voice-controls"

/**
 * Speech → text, appended to the draft.
 *
 * Takes the composer's stable text handle as a prop instead of reading the
 * prompt-input context: a context consumer re-renders on every keystroke, and
 * this one carries the whole voice cluster (dictation, live voice, the
 * settings popover) with it. Memoized with a stable handle, typing never
 * reaches it.
 *
 * A dictation belongs to the conversation it was recorded in. The composer is
 * reused across conversations, so the controls are remounted per conversation
 * (which ends a recording in progress), and a transcript that still lands
 * after a switch goes back to its own conversation — as a composer intent it
 * appends there when that conversation is shown again — instead of into
 * whatever draft is in the box now.
 */
export const VoiceTranscriptionBridge = memo(function VoiceTranscriptionBridge({
  disabled,
  textInput,
  destinationKey,
  onListeningChange,
}: {
  disabled?: boolean
  textInput: TextInputContext
  /** The conversation this composer shows; `null` for the welcome composer. */
  destinationKey: string | null
  /** See `VoiceControls.onListeningChange`. */
  onListeningChange?: (listening: boolean) => void
}) {
  const currentRef = useRef(destinationKey)
  useEffect(() => {
    currentRef.current = destinationKey
  }, [destinationKey])
  const onTranscription = useCallback(
    (text: string) => {
      if (!text.trim()) return
      if (currentRef.current !== destinationKey) {
        // Recorded for another conversation. The welcome composer has none to
        // hold it for, and its first send is what moved it on.
        if (destinationKey) {
          useComposerIntentStore.getState().stage(destinationKey, {
            candidateId: crypto.randomUUID(),
            prompt: text,
            mode: "append",
          })
        }
        return
      }
      const cur = textInput.value
      const sep = cur && !cur.endsWith(" ") ? " " : ""
      textInput.setInput(`${cur}${sep}${text}`)
    },
    [textInput, destinationKey]
  )
  return (
    <VoiceControls
      key={destinationKey ?? ""}
      disabled={disabled}
      onTranscription={onTranscription}
      onListeningChange={onListeningChange}
    />
  )
})

/**
 * The welcome composer's voice row in its More menu (ADR-0270 §6). The menu
 * sits outside the box, so this reads the box's text handle from the prompt
 * input it is rendered under; it is mounted only while the menu is open, which
 * the composer holds open for as long as a dictation runs.
 */
export function WelcomeVoiceTranscription({
  disabled,
  onListeningChange,
}: {
  disabled?: boolean
  onListeningChange: (listening: boolean) => void
}) {
  const controller = usePromptInputController()
  const textInput = useLatestTextInput(controller.textInput)
  return (
    <VoiceTranscriptionBridge
      disabled={disabled}
      textInput={textInput}
      destinationKey={null}
      onListeningChange={onListeningChange}
    />
  )
}
