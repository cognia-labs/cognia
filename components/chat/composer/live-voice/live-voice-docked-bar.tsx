"use client"

import { AudioWaveformIcon, Maximize2Icon, MicIcon, MicOffIcon, PhoneOffIcon } from "lucide-react"

import { Surface } from "@/components/surface/surface"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import type { LiveVoicePhase } from "@/lib/voice/live/reducer"
import type { LiveVoiceTurnMode, PushToTalkAction } from "@/lib/voice/live/turn-control"
import { HoldToTalkButton } from "./hold-to-talk-button"
import type { LiveVoiceTranslate } from "./live-voice-transparency-bar"

export interface LiveVoiceDockedBarProps {
  phase: LiveVoicePhase
  muted: boolean
  /** An approval is being asked, and the call hears nothing until it is answered. */
  microphoneHeld?: boolean
  turnMode: LiveVoiceTurnMode
  pushToTalkActive: boolean
  activeDelegationCount: number
  onPushToTalk: (action: PushToTalkAction) => void
  onToggleMute: () => void
  onExpand: () => void
  onEndSession: () => void
  t: LiveVoiceTranslate
}

/**
 * Non-blocking floating bar rendered when the user minimizes an active Live
 * Voice call back to the chat so they can scroll, type, review artifacts, or
 * approve delegated tasks without hanging up (PG1, PG2).
 */
export function LiveVoiceDockedBar({
  phase,
  muted,
  microphoneHeld = false,
  turnMode,
  pushToTalkActive,
  activeDelegationCount,
  onPushToTalk,
  onToggleMute,
  onExpand,
  onEndSession,
  t,
}: LiveVoiceDockedBarProps) {
  return (
    <Surface
      aria-label={t("dockedLabel")}
      className="fixed bottom-20 right-5 z-40 flex items-center gap-2 border px-3 py-2 text-xs"
      data-testid="live-voice-docked-bar"
      elevation={2}
      layer="overlay"
      radius="panel"
      role="region"
    >
      <AudioWaveformIcon className="size-4 shrink-0 text-primary" />
      <span className="font-medium">{t(`phases.${phase}`)}</span>
      {activeDelegationCount > 0 && (
        <Badge className="text-[10px]" variant="secondary">
          {t("delegation.activeCount", { count: activeDelegationCount })}
        </Badge>
      )}
      {turnMode === "push-to-talk" && (
        <HoldToTalkButton
          active={pushToTalkActive}
          className="h-7 gap-1 px-2 text-xs"
          disabled={muted || microphoneHeld}
          onPushToTalk={onPushToTalk}
          size="sm"
          t={t}
        />
      )}
      <Button
        aria-label={muted ? t("unmute") : t("mute")}
        className="size-7"
        onClick={onToggleMute}
        size="icon"
        type="button"
        variant="secondary"
      >
        {muted ? <MicOffIcon className="size-3.5" /> : <MicIcon className="size-3.5" />}
      </Button>
      <Button
        aria-label={t("expand")}
        className="size-7"
        onClick={onExpand}
        size="icon"
        type="button"
        variant="ghost"
      >
        <Maximize2Icon className="size-3.5" />
      </Button>
      <Button
        aria-label={t("end")}
        className="size-7 rounded-full"
        onClick={onEndSession}
        size="icon"
        type="button"
        variant="destructive"
      >
        <PhoneOffIcon className="size-3.5" />
      </Button>
    </Surface>
  )
}
