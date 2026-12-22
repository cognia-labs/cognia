"use client"

// The pet card's compact composer (ADR-0273 §5). The card never runs a turn:
// a send goes to the main window, whose chat runtime routes it exactly as the
// main composer's would (a new turn when idle, a steer or a queued follow-up
// while a turn runs). The draft is the card's own state, so collapsing the
// card (which hides its window, it does not unload it) keeps it.
//
// Enter sends, Shift+Enter breaks the line, and IME composition never sends.
// Files are staged by the paperclip, a paste or a drop on the card, and stay
// staged until the main window took the message, as in the main composer. A
// message may be files alone.
// The box takes focus when it mounts and whenever the card comes on screen
// (`focusRequest` changes), so typing goes straight to the pet.

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type KeyboardEvent,
} from "react"
import { useTranslations } from "next-intl"
import { PaperclipIcon, SendIcon, SquareIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import type { PetCardAttachment } from "@/hooks/pet/use-pet-card-attachments"
import { readPastedFiles } from "@/lib/chat/attachments/pasted-files"
import { isImeComposing } from "@/lib/ui/ime"
import { cn } from "@/lib/utils"
import { PetCardAttachmentTiles } from "./pet-card-attachment-tiles"

export interface PetCardComposerProps {
  /** Send the text and the staged files; resolves true when the main window took them. */
  onSend: (text: string) => Promise<boolean>
  onStop: () => void
  attachments: readonly PetCardAttachment[]
  onAddFiles: (files: File[]) => void
  onRemoveAttachment: (id: string) => void
  onRetryAttachment: (id: string) => void
  /** A turn runs (or waits on an approval): Stop is offered beside Send. */
  running: boolean
  disabled?: boolean
  petName: string
  /** Changes each time the card comes on screen: the box takes focus. */
  focusRequest?: number
}

export function PetCardComposer({
  onSend,
  onStop,
  attachments,
  onAddFiles,
  onRemoveAttachment,
  onRetryAttachment,
  running,
  disabled,
  petName,
  focusRequest = 0,
}: PetCardComposerProps) {
  const t = useTranslations("pet.card.composer")
  const tAttachments = useTranslations("pet.card.attachments")
  const [draft, setDraft] = useState("")
  const [sending, setSending] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const hasContent = draft.trim().length > 0 || attachments.length > 0
  const canSend = hasContent && !sending && !disabled

  useEffect(() => {
    textareaRef.current?.focus()
  }, [focusRequest])

  const submit = useCallback(async () => {
    const text = draft
    if (!hasContent || sending || disabled) return
    setSending(true)
    // Clear first so typing on continues into an empty box; a refused send
    // puts the words back.
    setDraft("")
    try {
      const sent = await onSend(text)
      if (!sent) setDraft((current) => (current ? current : text))
    } finally {
      setSending(false)
      textareaRef.current?.focus()
    }
  }, [disabled, draft, hasContent, onSend, sending])

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey || isImeComposing(event)) return
    event.preventDefault()
    void submit()
  }

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!event.clipboardData?.items) return
    const { files, independentText } = readPastedFiles(event.clipboardData)
    if (files.length === 0) return
    onAddFiles(files)
    // Text copied along with the files still lands in the box; a file's own
    // name does not.
    if (!independentText) event.preventDefault()
  }

  const onPick = (event: ChangeEvent<HTMLInputElement>) => {
    const files = [...(event.target.files ?? [])]
    // So that picking the same file again is a change.
    event.target.value = ""
    if (files.length > 0) onAddFiles(files)
    textareaRef.current?.focus()
  }

  return (
    <form
      className="space-y-2 border-t border-border/60 p-2"
      data-testid="pet-card-composer"
      onSubmit={(event) => {
        event.preventDefault()
        void submit()
      }}
    >
      <PetCardAttachmentTiles
        items={attachments}
        onRemove={onRemoveAttachment}
        onRetry={onRetryAttachment}
      />
      <div className="flex items-end gap-2">
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={onPick}
          tabIndex={-1}
          aria-hidden
          data-testid="pet-card-file-input"
        />
        <Button
          type="button"
          size="icon"
          variant="ghost"
          onClick={() => fileInputRef.current?.click()}
          disabled={disabled}
          aria-label={tAttachments("attach")}
          data-testid="pet-card-attach"
        >
          <PaperclipIcon className="size-4" aria-hidden />
        </Button>
        <Textarea
          ref={textareaRef}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          placeholder={t("placeholder", { name: petName })}
          aria-label={t("label", { name: petName })}
          disabled={disabled}
          rows={1}
          className="max-h-32 min-h-9 flex-1 resize-none text-sm"
          data-testid="pet-card-composer-input"
        />
        {running ? (
          <Button
            type="button"
            size="icon"
            variant="outline"
            onClick={onStop}
            aria-label={t("stop")}
            data-testid="pet-card-stop"
          >
            <SquareIcon className="size-4" aria-hidden />
          </Button>
        ) : null}
        <Button
          type="submit"
          size="icon"
          disabled={!canSend}
          aria-label={running ? t("sendFollowUp") : t("send")}
          className={cn(sending && "opacity-70")}
          data-testid="pet-card-send"
        >
          <SendIcon className="size-4" aria-hidden />
        </Button>
      </div>
    </form>
  )
}
