"use client"

/**
 * The rest of the long messages a collapsed Host turn shows the beginning of
 * (ADR-0127: the timeline caps each preview). Read while the row is mounted, so
 * only for turns near the viewport, and once per version of the turn.
 */

import { useEffect, useMemo, useState } from "react"
import type { TranscriptMessagePreview, TranscriptTimelineItem } from "@cognia/agent-config-types"

import type { TranscriptController } from "@/lib/chat/transcript/controller"

export type CompletedTurnItem = Extract<TranscriptTimelineItem, { kind: "completed-turn" }>

export interface WholeMessageReader {
  getWholeMessage: TranscriptController["getWholeMessage"]
  readWholeMessage: TranscriptController["readWholeMessage"]
}

/** `unavailable`: the Host keeps the rest to itself, so there is nothing to retry. */
export type CutPreviewState = "loading" | "failed" | "unavailable"

export interface WholePreviews {
  /** The message to draw for a preview: the whole one once it is here. */
  resolve: (preview: TranscriptMessagePreview) => TranscriptMessagePreview
  /** Why a message is still cut, by id; empty once every one is whole. */
  cut: ReadonlyMap<string, CutPreviewState>
  retry: () => void
}

interface Settled {
  version: string
  /** A message, or why there is none. */
  byId: ReadonlyMap<string, TranscriptMessagePreview | "failed" | "unavailable">
}

const NOTHING: Settled["byId"] = new Map()

export function useWholePreviews(
  /** The previews the row draws. */
  previews: readonly TranscriptMessagePreview[],
  /** The turn they came from; null for a row with no turn to read from. */
  item: CompletedTurnItem | null,
  reader: WholeMessageReader | undefined
): WholePreviews {
  const version = item ? `${item.turnKey}:${item.detailRevision}` : ""
  const [stored, setStored] = useState<Settled>({ version, byId: NOTHING })
  const [attempt, setAttempt] = useState(0)
  const settled = stored.version === version ? stored.byId : NOTHING
  const truncated = useMemo(() => previews.filter((preview) => preview.truncated), [previews])

  useEffect(() => {
    if (!item || !reader || truncated.length === 0) return
    let current = true
    const settle = (id: string, result: TranscriptMessagePreview | "failed" | "unavailable") => {
      if (!current) return
      setStored((previous) => ({
        version,
        byId: new Map(previous.version === version ? previous.byId : NOTHING).set(id, result),
      }))
    }
    for (const preview of truncated) {
      void reader.readWholeMessage(item, preview).then(
        (whole) => settle(preview.id, whole ?? "unavailable"),
        () => settle(preview.id, "failed")
      )
    }
    return () => {
      current = false
    }
  }, [attempt, item, reader, truncated, version])

  return useMemo(() => {
    const whole = (preview: TranscriptMessagePreview) => {
      if (!preview.truncated) return preview
      const result = settled.get(preview.id)
      if (result && typeof result === "object") return result
      return (item && reader?.getWholeMessage(item, preview.id)) || undefined
    }
    const cut = new Map<string, CutPreviewState>()
    for (const preview of truncated) {
      if (whole(preview)) continue
      const result = settled.get(preview.id)
      cut.set(
        preview.id,
        !item || !reader ? "unavailable" : typeof result === "string" ? result : "loading"
      )
    }
    return {
      resolve: (preview) => whole(preview) ?? preview,
      cut,
      retry: () => {
        setStored({ version, byId: NOTHING })
        setAttempt((count) => count + 1)
      },
    }
  }, [item, reader, settled, truncated, version])
}
