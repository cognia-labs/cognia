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
// The microphone writes what it hears at the caret, and the camera stages a
// picture of the screen without the pet in it, as the main composer's do.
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
import { CameraIcon, PaperclipIcon, SendIcon, SquareIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { toast } from "sonner"
import { ImageInputNotice } from "@/components/chat/composer/image-input-notice"
import type { PetCardAttachment } from "@/hooks/pet/use-pet-card-attachments"
import { readPastedFiles } from "@/lib/chat/attachments/pasted-files"
import { joinDictatedWords } from "@/lib/chat/dictated-words"
import type { PetCardDictationPrefs, PetCardImageInput } from "@/lib/pet/card/protocol"
import { isImeComposing } from "@/lib/ui/ime"
import { cn } from "@/lib/utils"
import type { SpeechPort } from "@/types/modules/ports/speech"
import { PetCardAttachmentTiles } from "./pet-card-attachment-tiles"
import { PetCardDictation } from "./pet-card-dictation"

export interface PetCardComposerProps {
  /** Send the text and the staged files; resolves true when the main window took them. */
  onSend: (text: string) => Promise<boolean>
  onStop: () => void
  attachments: readonly PetCardAttachment[]
  onAddFiles: (files: File[]) => void
  onRemoveAttachment: (id: string) => void
  onRetryAttachment: (id: string) => void
  /** Stage a picture of the screen; settles once it is staged or refused. */
  onScreenshot: () => Promise<void>
  dictation: PetCardDictationPrefs
  startDictation: SpeechPort["dictation"]["start"]
  /** Tidy a transcript; null when it stays as dictated. */
  onFormatDictation: (text: string) => Promise<string | null>
  /** Said beside the staged images their model would not see. */
  imageInput?: PetCardImageInput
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
  onScreenshot,
  dictation,
  startDictation,
  onFormatDictation,
  imageInput,
  running,
  disabled,
  petName,
  focusRequest = 0,
}: PetCardComposerProps) {
  const t = useTranslations("pet.card.composer")
  const tAttachments = useTranslations("pet.card.attachments")
  const tVoice = useTranslations("chat.composer.voice")
  const [draft, setDraft] = useState("")
  const [sending, setSending] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const [capturing, setCapturing] = useState(false)
  const [listening, setListening] = useState(false)
  const [interim, setInterim] = useState("")
  /** What this dictation wrote, and the draft around it. */
  const spokenRef = useRef<{
    before: string
    text: string
    after: string
    /** The whole draft as this dictation left it. */
    draft: string
  } | null>(null)
  const draftRef = useRef(draft)
  useEffect(() => {
    draftRef.current = draft
  }, [draft])
  const hasContent = draft.trim().length > 0 || attachments.length > 0
  // Mid-dictation the words are still coming: sending would split the message.
  const canSend = hasContent && !sending && !disabled && !listening

  useEffect(() => {
    textareaRef.current?.focus()
  }, [focusRequest])

  const submit = useCallback(async () => {
    const text = draft
    if (!canSend) return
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
  }, [canSend, draft, onSend])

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

  const write = (next: string, caret: number) => {
    draftRef.current = next
    setDraft(next)
    requestAnimationFrame(() => {
      const box = textareaRef.current
      if (box?.value === next) box.setSelectionRange(caret, caret)
    })
  }

  const onDictationListening = (next: boolean) => {
    setListening(next)
    if (!next) {
      spokenRef.current = null
      textareaRef.current?.focus()
      return
    }
    const draftNow = draftRef.current
    const box = textareaRef.current
    spokenRef.current = {
      before: draftNow.slice(0, box?.selectionStart ?? draftNow.length),
      text: "",
      after: draftNow.slice(box?.selectionEnd ?? draftNow.length),
      draft: draftNow,
    }
  }

  const onTranscription = (heard: string) => {
    if (!heard.trim()) return
    const spoken = spokenRef.current
    const current = draftRef.current
    // Edited while speaking: the caret no longer says where the words go.
    if (!spoken || current !== spoken.draft) {
      spokenRef.current = null
      const next = joinDictatedWords(current, heard)
      write(next, next.length)
      return
    }
    const text = joinDictatedWords(spoken.text, heard.trim())
    if (!spoken.text) {
      spoken.before = joinDictatedWords(spoken.before, text).slice(0, -text.length)
      spoken.after = joinDictatedWords(text, spoken.after).slice(text.length)
    }
    spoken.text = text
    spoken.draft = spoken.before + text + spoken.after
    write(spoken.draft, spoken.before.length + text.length)
  }

  const onDictationEnd = async () => {
    const spoken = spokenRef.current
    spokenRef.current = null
    if (!dictation.autoFormat || !spoken?.text) return
    const tidied = await onFormatDictation(spoken.text)
    // Typed on, or sent, while it was being tidied: leave it as it is.
    if (tidied === null || tidied === spoken.text || draftRef.current !== spoken.draft) return
    const next = spoken.before + tidied + spoken.after
    write(next, spoken.before.length + tidied.length)
    toast.success(tVoice("formatted"), {
      action: {
        label: tVoice("undo"),
        onClick: () => {
          if (draftRef.current === next) {
            write(spoken.draft, spoken.before.length + spoken.text.length)
          }
        },
      },
    })
  }

  const screenshot = async () => {
    setCapturing(true)
    try {
      await onScreenshot()
    } finally {
      setCapturing(false)
      textareaRef.current?.focus()
    }
  }

  const visuals = attachments.filter(
    ({ mediaType }) => mediaType.startsWith("image/") || mediaType.startsWith("video/")
  )
  const images = visuals.filter(({ mediaType }) => mediaType.startsWith("image/"))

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
      {imageInput && visuals.length > 0 ? (
        <ImageInputNotice
          verdict={imageInput}
          count={visuals.length}
          imageCount={images.length}
          imagesWithoutText={images.map((image) => image.id)}
        />
      ) : null}
      {interim ? (
        <p
          className="max-h-16 overflow-y-auto px-1 text-xs text-muted-foreground"
          dir="auto"
          data-testid="pet-card-interim"
        >
          {interim}
        </p>
      ) : null}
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
        <Button
          type="button"
          size="icon"
          variant="ghost"
          onClick={() => void screenshot()}
          disabled={disabled || capturing}
          aria-label={t("screenshot")}
          title={t("screenshot")}
          data-testid="pet-card-screenshot"
        >
          <CameraIcon className="size-4" aria-hidden />
        </Button>
        <PetCardDictation
          prefs={dictation}
          start={startDictation}
          disabled={disabled || sending}
          onListeningChange={onDictationListening}
          onInterim={setInterim}
          onTranscription={onTranscription}
          onEnd={() => void onDictationEnd()}
        />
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
