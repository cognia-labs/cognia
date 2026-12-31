"use client"

// The pet card while a voice call runs (ADR-0273 §11): who is talking, the
// microphone's level as a waveform, what was just said, and the call's
// controls. What is said joins the pet conversation turn by turn, so the
// transcript is where it was once the call ends. An approval the call waits
// for is drawn here by the conversation (`approval`).

import { useEffect, useRef, useState, type ReactNode } from "react"
import { useTranslations } from "next-intl"
import {
  AppWindowIcon,
  ListChecksIcon,
  MicIcon,
  MicOffIcon,
  OctagonPauseIcon,
  PhoneOffIcon,
  RefreshCwIcon,
} from "lucide-react"
import type { Character } from "@cognia/agent-config-types"
import { HoldToTalkButton } from "@/components/chat/composer/live-voice/hold-to-talk-button"
import { LIVE_VOICE_ERROR_MESSAGE_KEYS } from "@/components/chat/composer/live-voice/messages"
import { AvatarBadge } from "@/components/shared/avatar-badge"
import { Button } from "@/components/ui/button"
import type { PetCardCall as Call } from "@/hooks/pet/use-pet-card-call"
import { cn } from "@/lib/utils"

const BARS = 24
const BAR_MS = 100
const QUIET = Array.from({ length: BARS }, () => 0)

/** The last few seconds of the microphone's level, newest at the end. */
function useLevels(level: number, running: boolean): readonly number[] {
  const [levels, setLevels] = useState<readonly number[]>(QUIET)
  const latest = useRef(0)
  useEffect(() => {
    latest.current = running ? level : 0
  }, [level, running])
  useEffect(() => {
    const timer = setInterval(
      () =>
        setLevels((current) =>
          latest.current === 0 && current.every((entry) => entry === 0)
            ? current
            : [...current.slice(1), latest.current]
        ),
      BAR_MS
    )
    return () => clearInterval(timer)
  }, [])
  return levels
}

export interface PetCardCallProps {
  call: Call
  pet: Character
  /** The approval the call waits for, when there is one. */
  approval?: ReactNode
  /** Show the call's tasks in the main window, where what they ask for is allowed. */
  onOpenTasks(): void
  /** Show the windows to choose from in the main window. */
  onChooseWindow(): void
}

export function PetCardCall({
  call,
  pet,
  approval,
  onOpenTasks,
  onChooseWindow,
}: PetCardCallProps) {
  const t = useTranslations("pet.card.call")
  const tLive = useTranslations("chat.composer.voice.live")
  const { state, missing, tasks, desktop } = call
  const phase = state.phase === "idle" ? "connecting" : state.phase
  const responding = phase === "responding"
  const levels = useLevels(call.inputLevel, phase !== "error" && !state.muted)
  const pushToTalk = state.turnMode === "push-to-talk"
  const lines = [
    ...state.turns.slice(-3),
    ...(state.userDraft ? [{ id: "user-draft", role: "user", text: state.userDraft }] : []),
    ...(state.assistantDraft
      ? [{ id: "assistant-draft", role: "assistant", text: state.assistantDraft }]
      : []),
  ].slice(-3)
  const notes = missing
    ? [
        ...(missing.history ? [tLive("degraded.history")] : []),
        ...(missing.tools ? [tLive("degraded.tools")] : []),
        ...(missing.droppedTools > 0
          ? [tLive("degraded.droppedTools", { count: missing.droppedTools })]
          : []),
        ...(missing.contextTruncated || state.contextTruncated
          ? [tLive("degraded.contextTruncated")]
          : []),
      ]
    : []

  return (
    <section
      className="flex min-h-0 flex-1 flex-col"
      aria-label={t("label", { name: pet.name })}
      data-testid="pet-card-call"
      data-phase={phase}
    >
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 overflow-y-auto p-4">
        <AvatarBadge
          subject={{
            name: pet.name,
            avatarColor: pet.avatarColor,
            ...(pet.avatarEmoji ? { avatarEmoji: pet.avatarEmoji } : {}),
          }}
          size={64}
          textClassName="text-2xl"
          className={cn(
            "rounded-full ring-2 ring-transparent transition-shadow duration-300",
            responding && "ring-primary/60"
          )}
        />
        <p className="text-sm font-medium" role="status" data-testid="pet-card-call-phase">
          {phase === "reconnecting" && state.reconnect
            ? tLive("reconnectProgress", state.reconnect)
            : tLive(`phases.${phase}`)}
        </p>
        <div
          className="flex h-10 items-center gap-0.5"
          role="meter"
          aria-label={tLive("inputLevel")}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(Math.min(1, state.muted ? 0 : call.inputLevel) * 100)}
          data-testid="pet-card-call-waveform"
        >
          {levels.map((level, index) => (
            <span
              // The bars are fixed places; what moves through them is the level.
              key={index}
              className={cn(
                "w-1 rounded-full transition-[height] duration-100",
                state.muted ? "bg-muted-foreground/40" : "bg-primary"
              )}
              style={{ height: `${Math.round(4 + Math.min(1, level) * 36)}px` }}
              aria-hidden
            />
          ))}
        </div>
        {lines.length > 0 ? (
          <ul className="w-full space-y-1.5" data-testid="pet-card-call-lines">
            {lines.map((line) => (
              <li
                key={line.id}
                className={cn(
                  "line-clamp-3 text-center text-xs text-pretty",
                  line.role === "user" ? "text-muted-foreground" : "text-foreground"
                )}
              >
                <span className="sr-only">{line.role === "user" ? t("you") : pet.name}: </span>
                {line.text}
              </li>
            ))}
          </ul>
        ) : null}
        {phase === "error" && state.errorInfo ? (
          <div className="flex flex-col items-center gap-2 text-center" role="alert">
            <p className="text-xs text-pretty text-destructive" data-testid="pet-card-call-error">
              {tLive(LIVE_VOICE_ERROR_MESSAGE_KEYS[state.errorInfo.code])}
            </p>
            {state.errorInfo.retryable ? (
              <Button
                size="sm"
                variant="outline"
                onClick={call.retry}
                data-testid="pet-card-call-retry"
              >
                <RefreshCwIcon className="size-3.5" aria-hidden />
                {tLive("retry")}
              </Button>
            ) : null}
          </div>
        ) : null}
        {notes.map((note) => (
          <p key={note} className="text-center text-2xs text-pretty text-muted-foreground">
            {note}
          </p>
        ))}
      </div>

      {desktop ? (
        <Button
          size="sm"
          variant="ghost"
          className="mx-3 mb-1 h-7 min-w-0 gap-1.5 text-xs"
          onClick={onChooseWindow}
          data-testid="pet-card-call-window"
        >
          <AppWindowIcon className="size-3.5" aria-hidden />
          <span className="truncate">
            {tLive("desktop.title")}: {desktop.window ?? tLive("desktop.choose")}
          </span>
        </Button>
      ) : null}

      {tasks ? (
        <Button
          size="sm"
          variant={tasks.asking > 0 ? "secondary" : "ghost"}
          className="mx-3 mb-2 h-7 gap-1.5 text-xs"
          onClick={onOpenTasks}
          data-testid="pet-card-call-tasks"
        >
          <ListChecksIcon className="size-3.5" aria-hidden />
          {tasks.asking > 0
            ? tLive("tasks.asking", { count: tasks.asking })
            : tLive("tasks.count", { count: tasks.total })}
        </Button>
      ) : null}

      {approval}

      <div className="flex items-center justify-center gap-3 border-t border-border/60 p-3">
        <Button
          size="icon"
          variant="secondary"
          className="size-10 rounded-full"
          aria-label={state.muted ? tLive("unmute") : tLive("mute")}
          aria-pressed={state.muted}
          title={state.muted ? tLive("unmute") : tLive("mute")}
          onClick={call.toggleMute}
          data-testid="pet-card-call-mute"
        >
          {state.muted ? (
            <MicOffIcon className="size-4" aria-hidden />
          ) : (
            <MicIcon className="size-4" aria-hidden />
          )}
        </Button>
        {pushToTalk ? (
          <HoldToTalkButton
            active={state.pushToTalkActive === true}
            className="h-10 rounded-full"
            data-testid="pet-card-call-hold"
            disabled={state.muted || state.microphoneHeld}
            onPushToTalk={call.pushToTalk}
            t={tLive}
          />
        ) : null}
        <Button
          size="icon"
          variant="secondary"
          className="size-10 rounded-full"
          aria-label={tLive("stopNow")}
          title={tLive("stopNow")}
          onClick={call.stop}
          data-testid="pet-card-call-stop"
        >
          <OctagonPauseIcon className="size-4" aria-hidden />
        </Button>
        <Button
          size="icon"
          variant="destructive"
          className="size-10 rounded-full"
          aria-label={t("hangUp")}
          title={t("hangUp")}
          onClick={call.hangUp}
          data-testid="pet-card-call-hang-up"
        >
          <PhoneOffIcon className="size-4" aria-hidden />
        </Button>
      </div>
    </section>
  )
}
