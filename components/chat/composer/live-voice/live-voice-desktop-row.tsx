"use client"

import { useEffect, useId, useState } from "react"
import { AppWindowIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { desktopWindowLabel } from "@/lib/automation/desktop-window"
import { desktopTasksPossible, useDesktopChoice } from "@/lib/voice/live/desktop-choice"
import type { LiveVoiceTranslate } from "./live-voice-transparency-bar"

/**
 * The window the desktop tasks of this call work in, and the way to choose one.
 * Not there where nothing could work on the desktop anyway.
 */
export function LiveVoiceDesktopRow({ t }: { t: LiveVoiceTranslate }) {
  const window = useDesktopChoice((state) => state.window)
  const ask = useDesktopChoice((state) => state.ask)
  const [possible, setPossible] = useState(false)
  const id = useId()

  useEffect(() => {
    let current = true
    void desktopTasksPossible().then((answer) => {
      if (current) setPossible(answer)
    })
    return () => {
      current = false
    }
  }, [])

  if (!possible) return null
  return (
    <div
      className="flex items-center gap-2 border-t px-4 py-2 text-xs"
      data-testid="live-voice-desktop"
    >
      <AppWindowIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <p className="min-w-0 flex-1 truncate">
        <span className="text-muted-foreground">
          <span id={`${id}-title`}>{t("desktop.title")}</span>:{" "}
        </span>
        {window ? desktopWindowLabel(window) : t("desktop.none")}
      </p>
      <Button
        aria-labelledby={`${id}-button ${id}-title`}
        className="h-6 shrink-0 px-2 text-[11px]"
        id={`${id}-button`}
        onClick={ask}
        size="sm"
        type="button"
        variant="outline"
      >
        {window ? t("desktop.change") : t("desktop.choose")}
      </Button>
    </div>
  )
}
