"use client"

import {
  AudioLinesIcon,
  MicIcon,
  MicOffIcon,
  OctagonPauseIcon,
  PhoneOffIcon,
  Volume2Icon,
} from "lucide-react"

import {
  MicSelector,
  MicSelectorContent,
  MicSelectorEmpty,
  MicSelectorItem,
  MicSelectorLabel,
  MicSelectorList,
  MicSelectorTrigger,
  MicSelectorValue,
} from "@/components/ai-elements/mic-selector"
import { Button } from "@/components/ui/button"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import type {
  LiveVoiceInterruptionMode,
  LiveVoiceTurnMode,
  PushToTalkAction,
} from "@/lib/voice/live/turn-control"
import { HoldToTalkButton } from "./hold-to-talk-button"
import type { LiveVoiceTranslate } from "./live-voice-transparency-bar"

const INTERRUPTION_MODES: readonly LiveVoiceInterruptionMode[] = ["immediate", "confirm", "off"]
const SYSTEM_DEFAULT_OUTPUT = "__system_default__"

export interface AudioOutputDeviceOption {
  deviceId: string
  label: string
}

export interface LiveVoiceControlsPanelProps {
  hasController: boolean
  muted: boolean
  /** An approval is being asked, and the call hears nothing until it is answered. */
  microphoneHeld?: boolean
  microphoneReady: boolean
  switchingMic: boolean
  activeMicId: string | undefined
  effectiveTurnMode: LiveVoiceTurnMode
  effectiveInterruptionMode: LiveVoiceInterruptionMode
  pushToTalkActive: boolean
  supportsPushToTalk: boolean
  /** The model hears and speaks at once, and decides itself when to stop for the person. */
  continuous?: boolean
  outputDevices: readonly AudioOutputDeviceOption[]
  activeOutputId: string | undefined
  onTurnModeChange: (mode: LiveVoiceTurnMode) => void
  onInterruptionModeChange: (mode: LiveVoiceInterruptionMode) => void
  onMicOpenChange: (open: boolean) => void
  onSelectMicrophone: (deviceId: string | undefined) => void
  onSelectOutputDevice: (deviceId: string | undefined) => void
  onPushToTalk: (action: PushToTalkAction) => void
  /** Quiet, and hands off the desktop. */
  onStop: () => void
  onToggleMute: () => void
  onEndSession: () => void
  t: LiveVoiceTranslate
}

export function LiveVoiceControlsPanel({
  hasController,
  muted,
  microphoneHeld = false,
  microphoneReady,
  switchingMic,
  activeMicId,
  effectiveTurnMode,
  effectiveInterruptionMode,
  pushToTalkActive,
  supportsPushToTalk,
  continuous = false,
  outputDevices,
  activeOutputId,
  onTurnModeChange,
  onInterruptionModeChange,
  onMicOpenChange,
  onSelectMicrophone,
  onSelectOutputDevice,
  onPushToTalk,
  onStop,
  onToggleMute,
  onEndSession,
  t,
}: LiveVoiceControlsPanelProps) {
  const pushToTalkButton = (
    <Button
      className="h-7 px-2 text-xs"
      disabled={!supportsPushToTalk}
      onClick={() => onTurnModeChange("push-to-talk")}
      size="sm"
      type="button"
      variant={effectiveTurnMode === "push-to-talk" ? "secondary" : "ghost"}
    >
      {t("turnControl.pushToTalk")}
    </Button>
  )

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 border-t bg-muted/20 px-4 py-2 text-xs">
        <div className="flex items-center gap-1" data-testid="live-voice-turn-mode">
          <Button
            className="h-7 px-2 text-xs"
            onClick={() => onTurnModeChange("vad")}
            size="sm"
            type="button"
            variant={effectiveTurnMode === "vad" ? "secondary" : "ghost"}
          >
            {t("turnControl.vad")}
          </Button>
          {supportsPushToTalk ? (
            pushToTalkButton
          ) : (
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="inline-flex">{pushToTalkButton}</span>
              </TooltipTrigger>
              <TooltipContent>{t("turnControl.pushToTalkUnsupported")}</TooltipContent>
            </Tooltip>
          )}
        </div>
        {continuous && (
          <span className="text-[11px] text-muted-foreground">{t("turnControl.continuous")}</span>
        )}
        {effectiveTurnMode === "vad" && !continuous && (
          <div className="flex items-center gap-1" data-testid="live-voice-interruption-mode">
            <span className="text-[11px] text-muted-foreground">
              {t("turnControl.interruptionLabel")}:
            </span>
            {INTERRUPTION_MODES.map((mode) => (
              <Button
                key={mode}
                className="h-6 px-1.5 text-[11px]"
                onClick={() => onInterruptionModeChange(mode)}
                size="sm"
                type="button"
                variant={effectiveInterruptionMode === mode ? "secondary" : "ghost"}
              >
                {t(
                  mode === "immediate"
                    ? "turnControl.interruptionImmediate"
                    : mode === "confirm"
                      ? "turnControl.interruptionConfirm"
                      : "turnControl.interruptionOff"
                )}
              </Button>
            ))}
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-center gap-3 border-t p-4">
        <MicSelector
          onOpenChange={onMicOpenChange}
          onValueChange={onSelectMicrophone}
          value={activeMicId}
        >
          <MicSelectorTrigger
            aria-label={t("selectMicrophone")}
            className="h-9 max-w-36 justify-between gap-2 px-3"
            disabled={!microphoneReady || switchingMic}
            size="sm"
            variant="outline"
          >
            <AudioLinesIcon className="size-3.5 shrink-0" />
            <MicSelectorValue className="truncate" />
          </MicSelectorTrigger>
          <MicSelectorContent>
            <MicSelectorList>
              {(devices) =>
                devices.length ? (
                  devices.map((device) => (
                    <MicSelectorItem key={device.deviceId} value={device.deviceId}>
                      <MicSelectorLabel device={device} />
                    </MicSelectorItem>
                  ))
                ) : (
                  <MicSelectorEmpty>{t("noMicrophone")}</MicSelectorEmpty>
                )
              }
            </MicSelectorList>
          </MicSelectorContent>
        </MicSelector>

        {outputDevices.length > 0 && (
          <Select
            disabled={!hasController}
            onValueChange={(value) =>
              onSelectOutputDevice(value === SYSTEM_DEFAULT_OUTPUT ? undefined : value)
            }
            value={activeOutputId ?? SYSTEM_DEFAULT_OUTPUT}
          >
            <SelectTrigger
              aria-label={t("selectOutput")}
              className="h-9 max-w-36 gap-1.5 px-2.5 text-xs"
            >
              <Volume2Icon className="size-3.5 shrink-0" />
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={SYSTEM_DEFAULT_OUTPUT}>{t("systemDefaultOutput")}</SelectItem>
              {outputDevices.map((device) => (
                <SelectItem key={device.deviceId} value={device.deviceId}>
                  {device.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}

        {effectiveTurnMode === "push-to-talk" && hasController && (
          <HoldToTalkButton
            active={pushToTalkActive}
            // With the focus here the space bar talks at once.
            autoFocus
            className="h-9 gap-1.5 px-3"
            data-testid="live-voice-ptt-button"
            disabled={muted || microphoneHeld}
            onPushToTalk={onPushToTalk}
            size="sm"
            t={t}
          />
        )}
        <Button
          aria-label={muted ? t("unmute") : t("mute")}
          disabled={!hasController}
          onClick={onToggleMute}
          size="icon"
          type="button"
          variant="secondary"
        >
          {muted ? <MicOffIcon className="size-4" /> : <MicIcon className="size-4" />}
        </Button>
        <Button
          aria-label={t("stopNow")}
          disabled={!hasController}
          onClick={onStop}
          size="icon"
          title={t("stopNow")}
          type="button"
          variant="secondary"
        >
          <OctagonPauseIcon className="size-4" />
        </Button>
        <Button
          aria-label={t("end")}
          className="rounded-full"
          onClick={onEndSession}
          size="icon"
          type="button"
          variant="destructive"
        >
          <PhoneOffIcon className="size-4" />
        </Button>
      </div>
    </>
  )
}
