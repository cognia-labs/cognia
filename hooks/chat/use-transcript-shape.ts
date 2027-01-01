"use client"

import { useMemo, useState } from "react"
import type { UIMessage } from "ai"

import { createTranscriptTracker, type TranscriptShape } from "@/lib/chat/transcript-shape"

/**
 * {@link TranscriptShape} of the rows a list was handed. `hiddenRows` must be a
 * module-level function: the tracker takes it once, when the list mounts.
 */
export function useTranscriptShape(
  messages: UIMessage[],
  hiddenRows?: (rows: UIMessage[]) => ReadonlySet<number>
): TranscriptShape {
  const [track] = useState(() => createTranscriptTracker(hiddenRows))
  return useMemo(() => track(messages), [track, messages])
}
