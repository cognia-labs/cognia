"use client"

/**
 * The push-to-talk control of a live voice call, wherever the call is shown.
 *
 * Holding the button or the space bar talks; letting go sends. The space bar
 * works in the whole window, except where the person is typing and on another
 * control that it presses.
 *
 * A release can be lost: the window loses the focus or is hidden, the pointer is
 * taken away, the control disappears. Nobody ended the sentence there, so the
 * hold is cancelled and what was said is not sent. The microphone must never
 * stay open for a key that is no longer down.
 */

import { useEffect, useRef, type ComponentProps } from "react"
import { HandIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { useStableCallback } from "@/hooks/ui/use-stable-callback"
import { isEditableTarget, isSpaceControlTarget } from "@/lib/shortcuts/dom"
import { cn } from "@/lib/utils"
import type { PushToTalkAction } from "@/lib/voice/live/turn-control"
import type { LiveVoiceTranslate } from "./live-voice-transparency-bar"

export interface HoldToTalkButtonProps extends Pick<
  ComponentProps<typeof Button>,
  "autoFocus" | "className" | "ref" | "size"
> {
  /** The call is listening because of a hold. */
  active: boolean
  /** Holding would hear nothing, e.g. because the person is muted. */
  disabled?: boolean
  onPushToTalk: (action: PushToTalkAction) => void
  t: LiveVoiceTranslate
  "data-testid"?: string
}

export function HoldToTalkButton({
  active,
  disabled = false,
  onPushToTalk,
  t,
  autoFocus,
  className,
  ref,
  size,
  "data-testid": testId,
}: HoldToTalkButtonProps) {
  /** What is held down now. Only its own release ends the hold. */
  const heldBy = useRef<"pointer" | "key" | null>(null)

  const begin = useStableCallback((source: "pointer" | "key") => {
    if (disabled || heldBy.current) return
    heldBy.current = source
    onPushToTalk("begin")
  })
  const release = useStableCallback((source: "pointer" | "key") => {
    if (heldBy.current !== source) return
    heldBy.current = null
    onPushToTalk("end")
  })
  const cancel = useStableCallback(() => {
    if (!heldBy.current) return
    heldBy.current = null
    onPushToTalk("cancel")
  })

  useEffect(() => {
    if (disabled) cancel()
  }, [cancel, disabled])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code !== "Space") return
      if (heldBy.current === "key") {
        // Repeats must not scroll the page or type into a field focused since.
        event.preventDefault()
        return
      }
      if (event.repeat || event.metaKey || event.ctrlKey || event.altKey) return
      if (isEditableTarget(event.target)) return
      const onThisButton =
        event.target instanceof HTMLElement && event.target.dataset.holdToTalk !== undefined
      if (!onThisButton && isSpaceControlTarget(event.target)) return
      begin("key")
      if (heldBy.current) event.preventDefault()
    }
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code !== "Space" || heldBy.current !== "key") return
      event.preventDefault()
      release("key")
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") cancel()
    }
    window.addEventListener("keydown", onKeyDown)
    window.addEventListener("keyup", onKeyUp)
    window.addEventListener("blur", cancel)
    document.addEventListener("visibilitychange", onVisibilityChange)
    return () => {
      window.removeEventListener("keydown", onKeyDown)
      window.removeEventListener("keyup", onKeyUp)
      window.removeEventListener("blur", cancel)
      document.removeEventListener("visibilitychange", onVisibilityChange)
      cancel()
    }
  }, [begin, cancel, release])

  return (
    <Button
      aria-pressed={active}
      autoFocus={autoFocus}
      className={cn("touch-none select-none", className)}
      data-hold-to-talk=""
      data-testid={testId}
      disabled={disabled}
      onLostPointerCapture={cancel}
      onPointerCancel={cancel}
      onPointerDown={(event) => {
        if (event.button) return
        // Sliding off the button keeps talking; only letting go sends.
        event.currentTarget.setPointerCapture?.(event.pointerId)
        begin("pointer")
      }}
      onPointerUp={() => release("pointer")}
      ref={ref}
      size={size}
      type="button"
      variant={active ? "default" : "outline"}
    >
      <HandIcon aria-hidden className="size-3.5" />
      {active ? t("turnControl.releaseToSend") : t("turnControl.holdToTalk")}
    </Button>
  )
}
