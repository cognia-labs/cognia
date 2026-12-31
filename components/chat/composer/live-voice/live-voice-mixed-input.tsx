"use client"

import { useRef } from "react"
import { AppWindowIcon, ImageIcon, QuoteIcon, SendIcon, XIcon } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import type {
  LiveVoiceMixedImageAttachment,
  LiveVoiceQuotableMessage,
} from "@/lib/voice/live/mixed-input"
import type { LiveVoiceTranslate } from "./live-voice-transparency-bar"

export interface LiveVoiceMixedInputProps {
  callSessionId: string | null
  supportsTextInput: boolean
  mixedText: string
  attachedImage: LiveVoiceMixedImageAttachment | null
  quotedMessage: LiveVoiceQuotableMessage | null
  quotePickerOpen: boolean
  quotableMessages: readonly LiveVoiceQuotableMessage[]
  canSendMixedText: boolean
  canHandOver: boolean
  onMixedTextChange: (value: string) => void
  onAttachImage: (file: File | undefined) => void
  onRemoveImage: () => void
  onRemoveQuote: () => void
  onQuotePickerOpenChange: (open: boolean) => void
  onSelectQuote: (message: LiveVoiceQuotableMessage) => void
  onSendMixedInput: () => void
  /** Start a task from what is written, or from what was said last. */
  onHandOver: (options?: { desktop: boolean }) => void
  /** The window desktop tasks work in, once the person chose one. */
  desktopWindow?: string
  t: LiveVoiceTranslate
}

export function LiveVoiceMixedInput({
  callSessionId,
  supportsTextInput,
  mixedText,
  attachedImage,
  quotedMessage,
  quotePickerOpen,
  quotableMessages,
  canSendMixedText,
  canHandOver,
  onMixedTextChange,
  onAttachImage,
  onRemoveImage,
  onRemoveQuote,
  onQuotePickerOpenChange,
  onSelectQuote,
  onSendMixedInput,
  onHandOver,
  desktopWindow,
  t,
}: LiveVoiceMixedInputProps) {
  const imageInputRef = useRef<HTMLInputElement | null>(null)

  return (
    <div className="space-y-2 border-t px-4 py-2.5" data-testid="live-voice-mixed-input">
      {(quotedMessage || attachedImage) && (
        <div className="flex flex-wrap items-center gap-1.5">
          {quotedMessage && (
            <Badge className="max-w-full gap-1 text-[11px]" variant="secondary">
              <QuoteIcon className="size-3 shrink-0" />
              <span className="truncate">{quotedMessage.preview}</span>
              <button
                aria-label={t("mixedInput.removeQuote")}
                className="ml-0.5 hover:text-destructive"
                onClick={onRemoveQuote}
                type="button"
              >
                <XIcon className="size-3" />
              </button>
            </Badge>
          )}
          {attachedImage && (
            <Badge className="max-w-full gap-1 text-[11px]" variant="secondary">
              <ImageIcon className="size-3 shrink-0" />
              <span className="truncate">
                {attachedImage.filename} (
                {attachedImage.extractedText
                  ? t("mixedInput.imageOcrReady")
                  : t("mixedInput.imageNoText")}
                )
              </span>
              <button
                aria-label={t("mixedInput.removeImage")}
                className="ml-0.5 hover:text-destructive"
                onClick={onRemoveImage}
                type="button"
              >
                <XIcon className="size-3" />
              </button>
            </Badge>
          )}
        </div>
      )}

      {!supportsTextInput && (
        <p className="text-[11px] text-muted-foreground">{t("mixedInput.voiceOnlyHint")}</p>
      )}

      <div className="flex items-center gap-1.5">
        <input
          accept="image/*"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0]
            event.target.value = ""
            onAttachImage(file)
          }}
          ref={imageInputRef}
          type="file"
        />
        <Button
          aria-label={t("mixedInput.attachImage")}
          className="size-8 shrink-0"
          onClick={() => imageInputRef.current?.click()}
          size="icon"
          type="button"
          variant="ghost"
        >
          <ImageIcon className="size-4" />
        </Button>
        {callSessionId && (
          <Popover onOpenChange={onQuotePickerOpenChange} open={quotePickerOpen}>
            <PopoverTrigger asChild>
              <Button
                aria-label={t("mixedInput.quoteMessage")}
                className="size-8 shrink-0"
                size="icon"
                type="button"
                variant="ghost"
              >
                <QuoteIcon className="size-4" />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-72 p-2">
              <p className="px-2 py-1 text-xs font-medium text-muted-foreground">
                {t("mixedInput.quoteTitle")}
              </p>
              {quotableMessages.length === 0 ? (
                <p className="px-2 py-2 text-xs text-muted-foreground">
                  {t("mixedInput.quoteEmpty")}
                </p>
              ) : (
                <div className="max-h-48 space-y-1 overflow-y-auto">
                  {quotableMessages.map((msg) => (
                    <button
                      key={msg.id}
                      className="block w-full rounded px-2 py-1.5 text-left text-xs hover:bg-muted"
                      onClick={() => {
                        onSelectQuote(msg)
                        onQuotePickerOpenChange(false)
                      }}
                      type="button"
                    >
                      <span className="line-clamp-2">{msg.preview}</span>
                    </button>
                  ))}
                </div>
              )}
            </PopoverContent>
          </Popover>
        )}
        <Input
          className="h-8 text-xs"
          onChange={(event) => onMixedTextChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault()
              if (canSendMixedText) onSendMixedInput()
            }
          }}
          placeholder={t("mixedInput.placeholder")}
          value={mixedText}
        />
        {supportsTextInput && (
          <Button
            aria-label={t("mixedInput.send")}
            className="size-8 shrink-0"
            disabled={!canSendMixedText}
            onClick={onSendMixedInput}
            size="icon"
            type="button"
            variant="secondary"
          >
            <SendIcon className="size-3.5" />
          </Button>
        )}
        <Button
          aria-label={t("tasks.handOverAria")}
          className="h-8 shrink-0 px-2 text-xs"
          disabled={!canHandOver}
          onClick={() => onHandOver()}
          size="sm"
          type="button"
          variant="outline"
        >
          {t("tasks.handOver")}
        </Button>
        {desktopWindow && (
          <Button
            aria-label={t("desktop.handOver", { window: desktopWindow })}
            className="size-8 shrink-0"
            disabled={!canHandOver}
            onClick={() => onHandOver({ desktop: true })}
            size="icon"
            title={t("desktop.handOver", { window: desktopWindow })}
            type="button"
            variant="outline"
          >
            <AppWindowIcon className="size-3.5" />
          </Button>
        )}
      </div>
    </div>
  )
}
