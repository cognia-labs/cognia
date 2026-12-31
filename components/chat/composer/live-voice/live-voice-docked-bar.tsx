"use client"

import { useState, type Ref } from "react"
import {
  AudioWaveformIcon,
  ListChecksIcon,
  Maximize2Icon,
  MicIcon,
  MicOffIcon,
  OctagonPauseIcon,
  PhoneOffIcon,
} from "lucide-react"

import { Surface } from "@/components/surface/surface"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import type { CallTasks } from "@/hooks/voice/use-call-tasks"
import type { LiveVoicePhase } from "@/lib/voice/live/reducer"
import type { LiveVoiceTurnMode, PushToTalkAction } from "@/lib/voice/live/turn-control"
import { HoldToTalkButton } from "./hold-to-talk-button"
import { LiveVoiceTaskList } from "./live-voice-task-list"
import type { LiveVoiceTranslate } from "./live-voice-transparency-bar"

export interface LiveVoiceDockedBarProps {
  phase: LiveVoicePhase
  muted: boolean
  /** An approval is being asked, and the call hears nothing until it is answered. */
  microphoneHeld?: boolean
  turnMode: LiveVoiceTurnMode
  pushToTalkActive: boolean
  tasks: CallTasks
  onOpenTask: (taskId: string) => void
  onPushToTalk: (action: PushToTalkAction) => void
  /** Quiet, and hands off the desktop. */
  onStop: () => void
  onToggleMute: () => void
  onExpand: () => void
  onEndSession: () => void
  /** The button to put the focus on when the call shrinks to this bar. */
  focusRef?: Ref<HTMLButtonElement>
  t: LiveVoiceTranslate
}

/**
 * Non-blocking floating bar rendered when the user minimizes an active Live
 * Voice call, so they can scroll, type, open another page or answer what a task
 * asks without hanging up (PG1, PG2).
 */
export function LiveVoiceDockedBar({
  phase,
  muted,
  microphoneHeld = false,
  turnMode,
  pushToTalkActive,
  tasks,
  onOpenTask,
  onPushToTalk,
  onStop,
  onToggleMute,
  onExpand,
  onEndSession,
  focusRef,
  t,
}: LiveVoiceDockedBarProps) {
  const [listOpen, setListOpen] = useState(false)
  // On the talk button the space bar goes on talking.
  const canHold = turnMode === "push-to-talk" && !muted && !microphoneHeld
  const asking = tasks.tasks.filter(({ approvals }) => approvals.length > 0).length

  return (
    <Surface
      aria-label={t("dockedLabel")}
      className="fixed bottom-20 right-5 z-40 flex max-w-[calc(100vw-2.5rem)] flex-wrap items-center gap-2 border px-3 py-2 text-xs"
      data-testid="live-voice-docked-bar"
      elevation={2}
      layer="overlay"
      radius="panel"
      role="region"
    >
      <AudioWaveformIcon className="size-4 shrink-0 text-primary" />
      <span className="font-medium">{t(`phases.${phase}`)}</span>
      {(tasks.unread || tasks.tasks.length > 0) && (
        <Popover onOpenChange={setListOpen} open={listOpen}>
          <PopoverTrigger asChild>
            <Button
              className="h-7 gap-1 px-2 text-xs"
              size="sm"
              type="button"
              variant={asking > 0 ? "default" : "secondary"}
            >
              <ListChecksIcon className="size-3.5" />
              {asking > 0
                ? t("tasks.asking", { count: asking })
                : tasks.unread
                  ? t("tasks.title")
                  : t("tasks.count", { count: tasks.tasks.length })}
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" className="max-h-80 w-80 overflow-y-auto p-2" side="top">
            <LiveVoiceTaskList
              {...tasks}
              onLeave={() => setListOpen(false)}
              onOpen={(taskId) => {
                setListOpen(false)
                onOpenTask(taskId)
              }}
              t={t}
            />
          </PopoverContent>
        </Popover>
      )}
      {turnMode === "push-to-talk" && (
        <HoldToTalkButton
          active={pushToTalkActive}
          className="h-7 gap-1 px-2 text-xs"
          disabled={muted || microphoneHeld}
          onPushToTalk={onPushToTalk}
          ref={canHold ? focusRef : undefined}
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
        aria-label={t("stopNow")}
        className="size-7"
        onClick={onStop}
        size="icon"
        title={t("stopNow")}
        type="button"
        variant="secondary"
      >
        <OctagonPauseIcon className="size-3.5" />
      </Button>
      <Button
        aria-label={t("expand")}
        className="size-7"
        onClick={onExpand}
        ref={canHold ? undefined : focusRef}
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
