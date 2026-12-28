import type { BrowserEngine } from "@/lib/browser/agent-engine"
import type { RecordedStep } from "@/lib/browser/recording/protocol"
import type { RecordingDriver } from "@/lib/browser/recording/recorder"

export class BrowserRecordingError extends Error {
  readonly code = "browser_recording_invalid"
}

async function control(
  engine: BrowserEngine,
  pageId: string | undefined,
  action: "start" | "resume" | "stop" | "drain"
): Promise<unknown> {
  if (!engine.recordingControl) {
    throw new BrowserRecordingError("Browser recording is unavailable on this engine")
  }
  try {
    return await engine.recordingControl(action, pageId)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const code = error instanceof Error && "code" in error ? error.code : undefined
    // The take goes on: the document is being replaced, the page waits for an
    // answer, or it is gone and another one is about to be shown.
    if (
      code === "browser_page_not_found" ||
      code === "browser_dialog_pending" ||
      /Execution context was destroyed|Cannot find (?:context|frame)|Page not found/i.test(message)
    )
      throw error
    throw new BrowserRecordingError(`Browser recording failed: ${message}`)
  }
}

/**
 * Recording adapter for any BrowserEngine whose page has Cognia's shared
 * overlay helpers injected. Remote Chromium and the embedded webview therefore
 * use the same recorder state machine and recorded-step protocol. It records
 * `pageId` and no other page, whichever is in front.
 */
export function createEngineRecordingDriver(
  engine: BrowserEngine,
  pageId?: string
): RecordingDriver {
  return {
    start: () => control(engine, pageId, "start"),
    resume: () => control(engine, pageId, "resume"),
    stop: () => control(engine, pageId, "stop"),
    async drain() {
      const value = await control(engine, pageId, "drain")
      let parsed: unknown
      try {
        parsed = typeof value === "string" ? JSON.parse(value) : value
      } catch {
        throw new BrowserRecordingError("Invalid browser recording steps")
      }
      if (!Array.isArray(parsed)) throw new BrowserRecordingError("Invalid browser recording steps")
      return parsed as RecordedStep[]
    },
  }
}
