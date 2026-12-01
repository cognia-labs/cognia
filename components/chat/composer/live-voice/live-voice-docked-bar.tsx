"use client"

import {
  AudioWaveformIcon,
  HandIcon,
  Maximize2Icon,
  MicIcon,
  MicOffIcon,
  PhoneOffIcon,
} from "lucide-react"

import { Surface } from "@/components/surface/surface"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import type { LiveVoicePhase } from "@/lib/voice/live/reducer"
import type { LiveVoiceTurnMode } from "@/lib/voice/live/turn-control"
import type { LiveVoiceTranslate } from "./live-voice-transparency-bar"

export interface LiveVoiceDockedBarProps {
  phase: LiveVoicePhase
  muted: boolean
  turnMode: LiveVoiceTurnMode
  pushToTalkActive: boolean
  activeDelegationCount: number
  onBeginPushToTalk: () => void
  onEndPushToTalk: () => void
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
  turnMode,
  pushToTalkActive,
  activeDelegationCount,
  onBeginPushToTalk,
  onEndPushToTalk,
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
        <Button
          className="h-7 gap-1 px-2 text-xs"
          onPointerCancel={onEndPushToTalk}
          onPointerDown={onBeginPushToTalk}
          onPointerLeave={onEndPushToTalk}
          onPointerUp={onEndPushToTalk}
          size="sm"
          type="button"
          variant={pushToTalkActive ? "default" : "outline"}
        >
          <HandIcon className="size-3" />
          {pushToTalkActive ? t("turnControl.releaseToSend") : t("turnControl.holdToTalk")}
        </Button>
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
