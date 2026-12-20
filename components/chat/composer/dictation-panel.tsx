"use client"

import { useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import type { DictationTargetKind } from "@/lib/shortcuts/ipc"
import { useLatestTextInput } from "./hooks/use-latest-text-input"
import { VoiceTranscriptionBridge } from "./voice-transcription-bridge"

interface DictationPanelProps {
  toggleSignal?: number
  targetKind?: DictationTargetKind
  insertLabel?: string
  onInsert: (text: string) => void | Promise<void>
}

export function DictationPanel({
  toggleSignal,
  targetKind,
  insertLabel,
  onInsert,
}: DictationPanelProps) {
  const t = useTranslations("chat.composer.voice")
  const [value, setInput] = useState("")
  const [active, setActive] = useState(false)
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const textInput = useLatestTextInput({ value, setInput, clear: () => setInput("") })
  async function insert() {
    if (active || saving || !value.trim()) return
    setSaving(true)
    setFailed(false)
    try {
      await onInsert(value)
    } catch {
      setFailed(true)
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className="space-y-3">
      <Textarea
        ref={textareaRef}
        value={value}
        aria-label={t("transcript")}
        placeholder={t("transcriptHint")}
        readOnly={saving}
        rows={5}
        onChange={(e) => setInput(e.currentTarget.value)}
        className="max-h-64 min-h-28 resize-y"
      />
      <div className="flex items-center justify-between gap-2">
        <VoiceTranscriptionBridge
          disabled={saving}
          destinationKey={null}
          dictationOnly
          textInput={textInput}
          textareaRef={textareaRef}
          onListeningChange={setActive}
          toggleSignal={toggleSignal}
          targetKind={targetKind}
        />
        <Button
          type="button"
          size="sm"
          className="max-w-[58%]"
          disabled={active || saving || !value.trim()}
          onClick={() => void insert()}
        >
          <span className="truncate">{insertLabel ?? t("insert")}</span>
        </Button>
      </div>
      {failed && (
        <p role="alert" className="text-xs text-destructive">
          {t("insertFailed")}
        </p>
      )}
    </div>
  )
}
