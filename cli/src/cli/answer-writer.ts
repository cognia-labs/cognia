import type { CaptureStreamEvent } from "@/lib/ai/agent/execution/capture-types"

import type { OutputSink } from "./output"

/**
 * Print one turn's answer exactly once: the deltas as they arrive, or the final
 * text when the provider sent no deltas.
 */
export function createAnswerWriter(out: OutputSink): {
  onEvent(event: CaptureStreamEvent): void
  finish(text: string | undefined): void
} {
  let streamed = false
  return {
    onEvent(event) {
      if (event.type !== "text-delta" || !event.delta) return
      out.write(event.delta)
      streamed = true
    },
    finish(text) {
      if (!streamed && text) out.write(text)
      out.write("\n")
    },
  }
}
