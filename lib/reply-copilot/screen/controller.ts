/**
 * Main-window half of the desktop chat copilot (ADR-0194 §8): one run at a
 * time, from the shortcut to candidates in the overlay.
 *
 * Order matters. The capture pins the frontmost window before anything else
 * happens, so the overlay is NOT opened up front: it opens when the capture
 * asks for consent (the pin has happened by then) or when the capture comes
 * back. Its consent prompt is answered here, on the overlay's behalf, and the
 * main window's own consent overlay stands back for the copilot's surface
 * while a run holds the claim. If the overlay cannot open, the claim is
 * released and the prompt shows in the main window instead of nowhere.
 */

import type { AppSettings } from "@cognia/agent-config-types"
import type { ConsentPromptPayload, ConsentRequestEvent } from "@/lib/automation/client"
import type { CopilotResult } from "../run-copilot"
import type {
  ChatCopilotIntent,
  ChatCopilotView,
  ChatCopilotViewError,
  ScreenReadSummary,
} from "./overlay-client"
import {
  ScreenCopilotError,
  type ScreenAnchor,
  type ScreenPhase,
  type ScreenRead,
} from "./run-screen-copilot"

export interface ScreenCopilotControllerDeps {
  settings: () => AppSettings | null | undefined
  read: (
    settings: AppSettings | null | undefined,
    options: { signal?: AbortSignal; onPhase?: (phase: ScreenPhase, anchor?: ScreenAnchor) => void }
  ) => Promise<ScreenRead>
  draft: (
    read: ScreenRead,
    settings: AppSettings | null | undefined,
    options: { instructions?: string; signal?: AbortSignal }
  ) => Promise<CopilotResult>
  overlay: {
    open: (anchor: ScreenAnchor | null) => Promise<boolean>
    place: (anchor: ScreenAnchor) => Promise<void>
    close: () => Promise<void>
    send: (view: ChatCopilotView) => Promise<boolean>
  }
  consent: {
    subscribe: (handler: (event: ConsentRequestEvent) => void) => () => void
    respond: (args: {
      id: string
      allow: boolean
      persist?: boolean
      prompt?: ConsentPromptPayload
      grantDurationMs?: number
    }) => Promise<void>
    promptOf: (event: ConsentRequestEvent) => ConsentPromptPayload
    claim: () => () => void
    settle: (id: string) => void
  }
  openScreenRecordingSettings: () => Promise<void>
  /** The overlay could not open; tell the user from the main window. */
  onOverlayUnavailable: () => void
  now: () => number
}

export interface ScreenCopilotController {
  start: () => Promise<void>
  handleIntent: (intent: ChatCopilotIntent) => Promise<void>
  dispose: () => void
}

function summarize(read: ScreenRead): ScreenReadSummary {
  return {
    appName: read.app.name,
    windowTitle: read.app.windowTitle,
    bubbleCount: read.bubbleCount,
    unsidedReason: read.unsidedReason,
    contact: read.contact,
  }
}

function isAbort(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (error instanceof DOMException && error.name === "AbortError")
}

// The native label survives a main-window initializer remount. Only the
// latest requester may retire a panel whose open finished after teardown.
let latestOverlayRequest = 0

export function createScreenCopilotController(
  deps: ScreenCopilotControllerDeps
): ScreenCopilotController {
  let runId = 0
  let view: ChatCopilotView | null = null
  let read: ScreenRead | null = null
  let run: AbortController | null = null
  let pendingConsent: ConsentRequestEvent | null = null
  let overlayOpen = false
  let disposed = false
  let releaseClaim: (() => void) | null = null

  function publish(next: ChatCopilotView): void {
    view = next
    if (overlayOpen) void deps.overlay.send(next)
  }

  function release(): void {
    releaseClaim?.()
    releaseClaim = null
  }

  let opening: Promise<boolean> | null = null

  /** Open once, even when a prompt and a finished capture race to open it. */
  async function ensureOverlay(anchor: ScreenAnchor | null): Promise<boolean> {
    if (!overlayOpen && opening) {
      const id = runId
      if (!(await opening) || id !== runId) return false
    }
    if (overlayOpen) {
      if (anchor) await deps.overlay.place(anchor)
      return true
    }
    const request = ++latestOverlayRequest
    const pending: Promise<boolean> = deps.overlay
      .open(anchor)
      .then(async (open) => {
        if (opening !== pending) {
          if (open && request === latestOverlayRequest) await deps.overlay.close()
          return false
        }
        if (open) {
          overlayOpen = true
        } else {
          // Nobody can answer in the overlay: hand prompts back to the main window.
          release()
          deps.onOverlayUnavailable()
        }
        return open
      })
      .finally(() => {
        if (opening === pending) opening = null
      })
    opening = pending
    return pending
  }

  /** Reject a prompt nobody will answer now, rather than let it time out. */
  async function dropPendingConsent(): Promise<void> {
    const pending = pendingConsent
    pendingConsent = null
    if (!pending) return
    try {
      await deps.consent.respond({ id: pending.id, allow: false })
      deps.consent.settle(pending.id)
    } catch {
      // Still open at the Host: the main window shows it once this one lets go.
    }
  }

  async function cancelRun(): Promise<void> {
    run?.abort()
    run = null
    await dropPendingConsent()
  }

  async function close(): Promise<void> {
    // Invalidate callbacks and release ownership synchronously. Consent
    // rejection can finish after the next shortcut has already started.
    runId += 1
    read = null
    view = null
    opening = null
    const wasOpen = overlayOpen
    overlayOpen = false
    const cancelled = cancelRun()
    release()
    if (wasOpen) await deps.overlay.close()
    await cancelled
  }

  const unsubscribeConsent = deps.consent.subscribe((event) => {
    if (event.surface !== "chatCopilot" || !run) return
    const id = runId
    pendingConsent = event
    void ensureOverlay(null).then((open) => {
      if (!open || id !== runId || pendingConsent?.id !== event.id) return
      publish({
        phase: "consent",
        runId: id,
        consent: {
          id: event.id,
          processName: event.processName,
          windowTitle: event.windowTitle,
          expiresAt: deps.now() + event.timeoutMs,
        },
      })
    })
  })

  async function draft(id: number, current: ScreenRead, instructions: string): Promise<void> {
    const controller = new AbortController()
    run?.abort()
    run = controller
    const settings = deps.settings()
    publish({ phase: "thinking", runId: id, read: summarize(current), instructions })
    try {
      const result = await deps.draft(current, settings, {
        instructions,
        signal: controller.signal,
      })
      if (id !== runId || controller.signal.aborted) return
      publish({
        phase: "done",
        runId: id,
        read: summarize(current),
        result,
        knowledge: current.knowledge,
        instructions,
      })
    } catch (error) {
      if (id !== runId || isAbort(error, controller.signal)) return
      publish({
        phase: "error",
        runId: id,
        error: "draft_failed",
        read: summarize(current),
        instructions,
      })
    } finally {
      if (run === controller) run = null
    }
  }

  async function start(): Promise<void> {
    if (disposed) return
    const id = ++runId
    await cancelRun()
    if (id !== runId) return
    read = null
    view = { phase: "capturing", runId: id }
    if (overlayOpen) publish(view)
    // Claim before capturing so the main window never flashes this prompt.
    releaseClaim ??= deps.consent.claim()
    const controller = new AbortController()
    run = controller
    const settings = deps.settings()
    let current: ScreenRead
    try {
      current = await deps.read(settings, {
        signal: controller.signal,
        onPhase: (phase, anchor) => {
          if (id !== runId || phase !== "reading") return
          pendingConsent = null
          void ensureOverlay(anchor ?? null).then((open) => {
            // Only step forward: a fast read may already be drafting.
            if (
              open &&
              id === runId &&
              (view?.phase === "capturing" || view?.phase === "consent")
            ) {
              publish({ phase: "reading", runId: id })
            }
          })
        },
      })
    } catch (error) {
      if (id !== runId || isAbort(error, controller.signal)) return
      pendingConsent = null
      const kind: ChatCopilotViewError =
        error instanceof ScreenCopilotError ? error.kind : "capture_failed"
      if ((await ensureOverlay(null)) && id === runId) {
        publish({ phase: "error", runId: id, error: kind })
      }
      return
    } finally {
      if (run === controller) run = null
    }
    if (id !== runId) return
    read = current
    await ensureOverlay(current.anchor)
    if (id !== runId) return
    await draft(id, current, "")
  }

  async function handleIntent(intent: ChatCopilotIntent): Promise<void> {
    if (disposed) return
    switch (intent.kind) {
      case "ready":
        if (view) await deps.overlay.send(view)
        return
      case "consent": {
        const id = runId
        const pending = pendingConsent
        if (!pending || pending.id !== intent.id) return
        // Off before the answer goes out, so that a second one is not sent.
        pendingConsent = null
        const persist = intent.allow && intent.grantDurationMs !== undefined
        try {
          await deps.consent.respond({
            id: pending.id,
            allow: intent.allow,
            ...(persist
              ? {
                  persist: true,
                  prompt: deps.consent.promptOf(pending),
                  grantDurationMs: intent.grantDurationMs,
                }
              : {}),
          })
        } catch {
          // It never arrived, and the Host still waits. The person can answer
          // again here, or in the main window once this one lets go.
          if (id === runId && run && !pendingConsent) pendingConsent = pending
          return
        }
        deps.consent.settle(pending.id)
        if (intent.allow && id === runId) publish({ phase: "capturing", runId })
        return
      }
      case "redraft":
        if (read) await draft(runId, read, intent.instructions)
        return
      case "retry":
        await start()
        return
      case "openScreenRecordingSettings":
        await deps.openScreenRecordingSettings()
        return
      case "close":
        return close()
    }
  }

  return {
    start,
    handleIntent,
    dispose: () => {
      if (disposed) return
      disposed = true
      unsubscribeConsent()
      void close()
    },
  }
}
