"use client"

/**
 * The overlay window's side of a region picker session: which session and
 * display it is drawing, the decoded frozen frame, and the end of it.
 *
 * The overlay is pre-warmed and hidden. When the host freezes a display it
 * emits the session view; the overlay fetches that display's frame, decodes it
 * and only then calls `region_picker_overlay_ready`, which puts the window
 * over the display and shows it — so the user never sees a half-drawn frame
 * or the live desktop flicker under an empty overlay.
 *
 * When the session ends the host waits for {@link UseRegionPickerSession.release}
 * (the overlay calls it once no pointer is held, so the release of a press
 * that started on the overlay never reaches the app underneath) or hides the
 * window itself after a grace period.
 */

import { useCallback, useEffect, useRef, useState } from "react"

import {
  asRegionPickError,
  fetchRegionPickerFrame,
  getRegionPickerSession,
  listenRegionPickerEnded,
  listenRegionPickerSession,
  regionPickerFollowCursor,
  regionPickerOverlayReady,
  releaseRegionPicker,
  type RegionPickerEndedNotice,
  type RegionPickerSessionView,
} from "@/lib/tauri/region-picker"

export interface LoadedFrame {
  view: RegionPickerSessionView
  /** An object URL over the decoded frame; revoked when replaced. */
  url: string
}

export interface UseRegionPickerSession {
  frame: LoadedFrame | null
  /** Set once the session being drawn has ended, until {@link release}. */
  ended: RegionPickerEndedNotice | null
  /** The pointer left the overlay before a press: follow it to its display. */
  followCursor: () => void
  /** Let the host hide the overlay for the ended session. */
  release: () => void
}

function frameKey(view: RegionPickerSessionView): string {
  return `${view.sessionId}#${view.displayGeneration}`
}

async function decode(url: string): Promise<void> {
  const image = new Image()
  image.src = url
  await image.decode()
}

export function useRegionPickerSession(): UseRegionPickerSession {
  const [frame, setFrame] = useState<LoadedFrame | null>(null)
  const [ended, setEnded] = useState<RegionPickerEndedNotice | null>(null)
  // The view being loaded or shown, by key, so a repeated event (the catch-up
  // read racing the event) does not fetch the same frame twice.
  const wantedRef = useRef<string | null>(null)
  const sessionRef = useRef<string | null>(null)
  const urlRef = useRef<string | null>(null)
  const followingRef = useRef(false)

  const replaceUrl = useCallback((next: string | null) => {
    if (urlRef.current) URL.revokeObjectURL(urlRef.current)
    urlRef.current = next
  }, [])

  const load = useCallback(
    async (view: RegionPickerSessionView) => {
      const key = frameKey(view)
      if (wantedRef.current === key) return
      wantedRef.current = key
      sessionRef.current = view.sessionId
      setEnded((current) => (current && current.sessionId !== view.sessionId ? null : current))
      let url: string | null = null
      try {
        const bytes = await fetchRegionPickerFrame(view.sessionId, view.displayGeneration)
        if (wantedRef.current !== key) return
        url = URL.createObjectURL(new Blob([bytes], { type: view.frameMime }))
        await decode(url)
        if (wantedRef.current !== key) {
          URL.revokeObjectURL(url)
          return
        }
        replaceUrl(url)
        setFrame({ view, url })
      } catch (error) {
        if (url && urlRef.current !== url) URL.revokeObjectURL(url)
        if (wantedRef.current === key) wantedRef.current = null
        // `stale`: the session moved on while the frame was in flight, and
        // its next view is already on the way. Anything else leaves the
        // window hidden; the host's ready deadline ends the session and the
        // main window says why.
        if (asRegionPickError(error)?.code !== "stale") {
          console.warn("region picker: the frozen frame could not be shown", error)
        }
      }
    },
    [replaceUrl]
  )

  // Reveal only once React has committed the decoded frame.
  useEffect(() => {
    if (!frame) return
    const { sessionId, displayGeneration } = frame.view
    regionPickerOverlayReady(sessionId, displayGeneration).catch((error: unknown) => {
      if (asRegionPickError(error)?.code !== "stale") {
        console.warn("region picker: the overlay could not be shown", error)
      }
    })
  }, [frame])

  useEffect(() => {
    document.documentElement.setAttribute("data-region-picker", "true")
    let disposed = false
    const unlisteners: Array<() => void> = []
    void listenRegionPickerSession((view) => void load(view)).then((unlisten) => {
      if (disposed) unlisten()
      else unlisteners.push(unlisten)
    })
    void listenRegionPickerEnded((notice) => {
      if (notice.sessionId === null || notice.sessionId !== sessionRef.current) return
      setEnded(notice)
    }).then((unlisten) => {
      if (disposed) unlisten()
      else unlisteners.push(unlisten)
    })
    // A session that started before the listener was attached (the window
    // was still loading when the host emitted).
    void getRegionPickerSession()
      .then((view) => {
        if (view && !disposed) void load(view)
      })
      .catch(() => {})
    return () => {
      disposed = true
      for (const unlisten of unlisteners) unlisten()
      document.documentElement.removeAttribute("data-region-picker")
      replaceUrl(null)
    }
  }, [load, replaceUrl])

  const followCursor = useCallback(() => {
    const sessionId = sessionRef.current
    if (!sessionId || followingRef.current) return
    followingRef.current = true
    regionPickerFollowCursor(sessionId)
      .then((view) => {
        if (view) void load(view)
      })
      .catch(() => {})
      .finally(() => {
        followingRef.current = false
      })
  }, [load])

  const release = useCallback(() => {
    const notice = ended
    if (!notice?.sessionId) return
    setEnded(null)
    setFrame(null)
    replaceUrl(null)
    wantedRef.current = null
    sessionRef.current = null
    releaseRegionPicker(notice.sessionId).catch(() => {})
  }, [ended, replaceUrl])

  return { frame, ended, followCursor, release }
}
