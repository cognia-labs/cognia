"use client"

import { useTranslations } from "next-intl"
import { AudioWaveformIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useLiveVoiceCandidates } from "@/hooks/voice/use-live-voice-candidates"
import { useLiveVoiceCallRequests } from "@/lib/voice/live/call-request"
import { useChatStore } from "@/stores/chat/chat-store"
import type { LiveVoiceTranslate } from "./live-voice-transparency-bar"
import { LIVE_VOICE_UNAVAILABLE_MESSAGE_KEYS } from "./messages"

export interface LiveVoiceButtonProps {
  disabled?: boolean
  /** The chat of the pane, `null` for a new one. Default: the chat in front (LV1). */
  sessionId?: string | null
}

/** Starts a live voice call in the chat of this message box, or shows the one that runs. */
export function LiveVoiceButton({ disabled, sessionId: paneSessionId }: LiveVoiceButtonProps) {
  const t = useTranslations("chat.composer.voice.live") as unknown as LiveVoiceTranslate
  const { enabled, unavailable, planned } = useLiveVoiceCandidates()
  const activeSessionId = useChatStore((store) => store.activeSessionId)
  const chatId = (paneSessionId === undefined ? activeSessionId : paneSessionId) ?? null
  const ask = useLiveVoiceCallRequests((state) => state.ask)

  if (!enabled) return null

  const hint = planned
    ? t("preCallHint", {
        provider: planned.provider,
        region: t(planned.region === "cn" ? "transparency.regionCn" : "transparency.regionGlobal"),
        transport: t(
          planned.transport === "native"
            ? "transparency.transportNative"
            : "transparency.transportBrowser"
        ),
      })
    : unavailable && t(LIVE_VOICE_UNAVAILABLE_MESSAGE_KEYS[unavailable])

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {/* A disabled button gets no pointer events, and the reason is worth reading. */}
        <span className="inline-flex shrink-0">
          <Button
            aria-label={t("startLive")}
            className="touch-hit size-8 text-muted-foreground hover:bg-muted/60 hover:text-foreground dark:hover:bg-muted/60"
            disabled={Boolean(disabled || unavailable)}
            onClick={() => ask(chatId)}
            size="icon"
            type="button"
            variant="ghost"
          >
            <AudioWaveformIcon className="size-4" />
          </Button>
        </span>
      </TooltipTrigger>
      <TooltipContent>{hint}</TooltipContent>
    </Tooltip>
  )
}
