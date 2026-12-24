"use client"

/** Step through what happened. It only moves the moment shown; nothing is run again. */

import { useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { PauseIcon, PlayIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import type { Atlas } from "@/lib/execution/atlas/model"

const STEP_MS = 700
/** A long run is played in larger steps, so a replay stays about a minute. */
const PLAYED_STEPS = 90

export function AtlasReplay({
  atlas,
  moment,
  onMoment,
  clock,
  running,
}: {
  atlas: Atlas
  /** Absent: the present. */
  moment?: number
  onMoment: (moment: number | undefined) => void
  clock: (at: number) => string
  /** The run is still going, so the end of the slider is now. */
  running: boolean
}) {
  const t = useTranslations("runAtlas")
  const [playing, setPlaying] = useState(false)
  const { moments } = atlas
  const last = moments.length - 1
  // The last moment at or before the one shown: more may have arrived since.
  const index =
    moment === undefined
      ? last
      : Math.max(
          0,
          moments.findLastIndex((at) => at <= moment)
        )

  useEffect(() => {
    if (!playing) return
    const timer = setTimeout(() => {
      const next = index + Math.max(1, Math.ceil(moments.length / PLAYED_STEPS))
      if (next >= last) setPlaying(false)
      onMoment(next >= last ? undefined : moments[next])
    }, STEP_MS)
    return () => clearTimeout(timer)
  }, [playing, index, last, moments, onMoment])

  if (moments.length < 2) return null
  const shown = moment === undefined ? t(running ? "now" : "atTheEnd") : clock(moments[index])
  return (
    <div className="flex items-center gap-2 border-t bg-muted/40 px-3 py-2">
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={t(playing ? "pauseReplay" : "playReplay")}
        title={t(playing ? "pauseReplay" : "playReplay")}
        onClick={() => {
          if (!playing && moment === undefined) onMoment(moments[0])
          setPlaying(!playing)
        }}
      >
        {playing ? <PauseIcon aria-hidden="true" /> : <PlayIcon aria-hidden="true" />}
      </Button>
      <input
        type="range"
        min={0}
        max={last}
        value={index}
        aria-label={t("replay")}
        aria-valuetext={shown}
        onChange={(event) => {
          const next = Number(event.currentTarget.value)
          setPlaying(false)
          onMoment(next >= last ? undefined : moments[next])
        }}
        className="h-6 min-w-0 flex-1 cursor-pointer accent-primary"
      />
      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{shown}</span>
      {moment !== undefined && (
        <Button
          size="xs"
          variant="outline"
          onClick={() => {
            setPlaying(false)
            onMoment(undefined)
          }}
        >
          {t(running ? "backToNow" : "backToEnd")}
        </Button>
      )}
    </div>
  )
}
