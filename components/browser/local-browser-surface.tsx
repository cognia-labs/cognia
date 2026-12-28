"use client"

/** Shared low-level surface only: no history, agent, vault or browser chrome. */
import {
  useCallback,
  useEffect,
  useRef,
  type RefObject,
  type KeyboardEvent,
  type MouseEvent,
} from "react"
import { NO_PICTURE, useCanvasInput, type CanvasPicture } from "@/hooks/browser/use-canvas-input"
import { localBrowser } from "@/lib/browser/local-client"
import { createFramePainter, type FramePainter } from "@/lib/browser/frame-painter"
import type { LocalViewport, LocalViewportResult } from "@/lib/browser/local-viewport-scheduler"
import {
  createLocalInputQueue,
  type LocalBrowserInput,
  type LocalInputQueue,
} from "@/lib/browser/local-input-queue"
import { decodeRemoteBrowserFrameBytes, type RemoteBrowserFrame } from "@/lib/browser/remote-stream"

/** Allow ±2px rounding tolerance for fractional DPR viewports. */
function viewportMatches(
  frame: { width: number; height: number },
  viewport: { width: number; height: number }
): boolean {
  return (
    Math.abs(frame.width - viewport.width) <= 2 && Math.abs(frame.height - viewport.height) <= 2
  )
}

export interface FrameCanvas {
  canvasRef: RefObject<HTMLCanvasElement | null>
  pictureRef: RefObject<CanvasPicture>
  drawFrame: (bytes: Uint8Array) => void
  resetPage: () => void
  requestViewport: (viewport: LocalViewport) => void
  applyViewport: (viewport: LocalViewport, result: LocalViewportResult | void) => void
}

/** The canvas the screencast is drawn into (`createFramePainter`). */
export function useFrameCanvas(): FrameCanvas {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const pictureRef = useRef<CanvasPicture>(NO_PICTURE)
  // Made on the first frame and dropped on unmount (a remount makes another).
  const painterRef = useRef<FramePainter | null>(null)
  const activeRef = useRef(false)
  const viewportRef = useRef<{
    width: number
    height: number
    ready: boolean
    after: number
  } | null>(null)
  const candidateRef = useRef<RemoteBrowserFrame | null>(null)
  const resetPage = useCallback(() => {
    painterRef.current?.dispose()
    painterRef.current = null
    viewportRef.current = null
    candidateRef.current = null
    pictureRef.current = NO_PICTURE
    if (canvasRef.current) {
      canvasRef.current.style.opacity = "0"
      canvasRef.current.style.pointerEvents = "none"
      canvasRef.current.dataset.viewportReady = "false"
    }
  }, [])
  useEffect(() => {
    activeRef.current = true
    return () => {
      activeRef.current = false
      painterRef.current?.dispose()
      painterRef.current = null
      candidateRef.current = null
    }
  }, [])
  const paint = useCallback((frame: RemoteBrowserFrame) => {
    if (!activeRef.current) return
    painterRef.current ??= createFramePainter(() => canvasRef.current, undefined, {
      canPaint: (next) => {
        const viewport = viewportRef.current
        return (
          !!viewport?.ready && viewportMatches(next, viewport) && next.sequence > viewport.after
        )
      },
      onPaint: (next) => {
        pictureRef.current = {
          width: next.width,
          height: next.height,
          sequence: next.sequence,
        }
        if (canvasRef.current) {
          canvasRef.current.style.opacity = "1"
          canvasRef.current.style.pointerEvents = "auto"
          canvasRef.current.dataset.viewportReady = "true"
        }
      },
    })
    painterRef.current.paint(frame)
  }, [])
  const requestViewport = useCallback((viewport: LocalViewport) => {
    viewportRef.current = { ...viewport, ready: false, after: viewportRef.current?.after ?? -1 }
    candidateRef.current = null
  }, [])
  const applyViewport = useCallback(
    (viewport: LocalViewport, result: LocalViewportResult | void) => {
      const current = viewportRef.current
      if (!current || current.width !== viewport.width || current.height !== viewport.height) return
      current.ready = true
      if (typeof result?.frameSequence === "number") current.after = result.frameSequence
      const candidate = candidateRef.current
      candidateRef.current = null
      if (candidate) paint(candidate)
    },
    [paint]
  )
  const drawFrame = useCallback(
    (bytes: Uint8Array) => {
      if (!activeRef.current) return
      let frame
      try {
        frame = decodeRemoteBrowserFrameBytes(bytes)
      } catch {
        return
      }
      const viewport = viewportRef.current
      if (!viewport || !viewportMatches(frame, viewport)) return
      // The only fresh damage frame can beat the viewport RPC response.
      if (!viewport.ready) candidateRef.current = frame
      else paint(frame)
    },
    [paint]
  )
  return { canvasRef, pictureRef, drawFrame, resetPage, requestViewport, applyViewport }
}

export function LocalBrowserCanvas({
  canvas,
  sessionId,
  pageId,
  ready,
  label,
  onPointerPress,
  onKeyDown,
  onError,
}: {
  canvas: FrameCanvas
  sessionId: string | null
  pageId?: string
  ready: boolean
  label: string
  onPointerPress?: (event: MouseEvent<HTMLCanvasElement>) => void
  onKeyDown?: (event: KeyboardEvent<HTMLCanvasElement>) => boolean
  onError?: (error: unknown) => void
}) {
  const { canvasRef } = canvas
  const attachCanvas = useCallback(
    (element: HTMLCanvasElement | null) => {
      canvasRef.current = element
    },
    [canvasRef]
  )
  const queue = useRef<{ sessionId: string; queue: LocalInputQueue } | null>(null)
  // What is still waiting was meant for the page it names, so it is let through.
  useEffect(
    () => () => {
      queue.current = null
    },
    [sessionId]
  )
  const send = (input: LocalBrowserInput) => {
    if (!sessionId) return false
    if (queue.current?.sessionId !== sessionId) {
      const own = {
        sessionId,
        queue: createLocalInputQueue(({ pageId: target, ...next }) =>
          localBrowser
            .rpc("browser.input", { sessionId, ...(target ? { pageId: target } : {}), input: next })
            .catch((error) => {
              if (queue.current === own) onError?.(error)
            })
        ),
      }
      queue.current = own
    }
    queue.current.queue.send(input)
    return true
  }
  const { handlers } = useCanvasInput({
    picture: canvas.pictureRef,
    pageId,
    enabled: ready && !!sessionId,
    send,
    onPress: onPointerPress,
    takeKey: onKeyDown,
  })
  return (
    <canvas
      ref={attachCanvas}
      style={{ opacity: 0, pointerEvents: "none" }}
      tabIndex={0}
      role="application"
      aria-label={label}
      contentEditable
      suppressContentEditableWarning
      className="absolute inset-0 h-full w-full touch-none object-contain outline-none"
      {...handlers}
    />
  )
}
