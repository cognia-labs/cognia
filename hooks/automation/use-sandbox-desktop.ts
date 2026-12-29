"use client"

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import {
  sandboxClient,
  type SandboxControlLease,
  type SandboxDesktopFrame,
  type SandboxDesktopSession,
  type SandboxDesktopStatus,
  type OpenSandboxDesktop,
} from "@/lib/automation/sandbox-client"
import type { Point, Screenshot, UiAction } from "@/lib/automation/types"
import { MAX_TYPED_TEXT_BYTES, typedTextBytes } from "@/lib/remote-desktop/frames"
import { HostClock } from "@/lib/remote-desktop/host-clock"
import { openNativeFrameStream, type NativeFrameStream } from "@/lib/remote-desktop/native-stream"
import { placesFocus, repeatsClick } from "@/lib/remote-desktop/pointer"
import { LOCAL_REMOTE_DESKTOP_HOST, type RemoteDesktopHostRef } from "@/lib/remote-desktop/types"

export type SandboxDesktopError =
  | "capture"
  /** Pictures arrive, but too late to act on. */
  | "delayed"
  | "control"
  | "input"
  /** The desktop could not be opened; a refresh opens it again. */
  | "open"
  | "release"
  /** The account or connection changed; only a new viewer may open it again. */
  | "session"
  | null
const POLL_MS = 1_000
/** While a Selkies stream shows the desktop, snapshots only gate control. */
export const STREAM_POLL_MS = 5_000
const MAX_FRAME_AGE_MS = 5_000

export interface SandboxDesktopOptions {
  /** A Selkies stream is on screen (ADR-0234); poll snapshots slowly. */
  streaming?: boolean
  /** Media liveness is verified. Only unmanaged, view-only sessions may idle. */
  streamHealthy?: boolean
  /**
   * The lease after acquisition, and `null` once it is released or lost. The
   * `null` comes after the Host answered the release, which revokes any stream
   * controller first.
   */
  onLeaseChange?: (lease: SandboxControlLease | null) => void
  /**
   * Host that owns the native frame stream. Defaults to the local Host; remote
   * managed desktops pass their paired Host ref so the stream routes there
   * instead of failing on loopback and falling back to 1 fps RPC polling.
   */
  nativeStreamHost?: RemoteDesktopHostRef
}

/** The stream frame of this connection holds focus inside this window. */
/**
 * The native window's focus as `WindowFocusTracker` mirrors it onto
 * `<html data-window-focused>`, or null where nothing mirrors it.
 */
function windowFocused(): boolean | null {
  const value = document.documentElement.dataset.windowFocused
  return value === undefined ? null : value === "true"
}

function focusInStream(connectionId: string): boolean {
  const active = document.activeElement
  if (!(active instanceof HTMLIFrameElement) || active.dataset.sandboxStream !== connectionId)
    return false
  // WebKit reports `document.hasFocus()` false while a cross-origin child
  // frame has focus, so on the desktop the native window focus tells working
  // in the stream apart from leaving the app.
  return windowFocused() ?? document.hasFocus()
}

/** The Host looked at the desktop again and sent nothing: control is unchanged. */
function refusedUnsent(error: unknown): boolean {
  const { code, message } = Object(error) as { code?: unknown; message?: unknown }
  return [error, code, message].some(
    (text) =>
      typeof text === "string" &&
      /sandbox desktop frame is stale|managed_desktop_control_stale_frame/.test(text)
  )
}

/** The session closure owns all timers and leases, including late async completions. */
export function useSandboxDesktop(
  connectionId: string,
  enabled: boolean,
  openDesktop?: OpenSandboxDesktop,
  inputAllowed = true,
  options: SandboxDesktopOptions = {}
) {
  const [status, setStatus] = useState<SandboxDesktopStatus | null>(null)
  const [frame, setFrame] = useState<Screenshot | null>(null)
  const [controlling, setControlling] = useState(false)
  const [acquiring, setAcquiring] = useState(false)
  const [error, setError] = useState<SandboxDesktopError>(null)
  const [transport, setTransport] = useState<"stream" | "frames">("stream")
  const [typingHeld, setTypingHeld] = useState(false)
  // Read through refs: toggling the stream must not restart the session and
  // drop the lease.
  const streaming = useRef(Boolean(options.streaming))
  const streamHealthy = useRef(Boolean(options.streamHealthy))
  const presentation = useRef([Boolean(options.streaming), Boolean(options.streamHealthy)])
  const leaseChange = useRef(options.onLeaseChange)
  useLayoutEffect(() => {
    streaming.current = Boolean(options.streaming)
    streamHealthy.current = Boolean(options.streamHealthy)
    leaseChange.current = options.onLeaseChange
  })
  const session = useRef<{
    acquire: (takeover?: boolean) => Promise<void>
    release: (expectedLease?: SandboxControlLease) => Promise<void>
    refresh: () => Promise<void>
    presentationChanged: () => void
    input: (action: UiAction, point: Point | null, capturedAt: number | null) => Promise<boolean>
    resumeTyping: () => void
  } | null>(null)

  const streamHostKind = options.nativeStreamHost?.kind ?? "local"
  const streamHostRef =
    options.nativeStreamHost?.kind === "remote"
      ? options.nativeStreamHost.hostRef.trim() || undefined
      : undefined

  useEffect(() => {
    const streamHost: RemoteDesktopHostRef =
      streamHostKind === "remote" && streamHostRef
        ? { kind: "remote", hostRef: streamHostRef }
        : LOCAL_REMOTE_DESKTOP_HOST
    let alive = true
    let lease: SandboxControlLease | null = null
    let publishedLease: SandboxControlLease | null = null
    let releaseNotificationPending = false
    let acquiringLease = false
    let generation = 0
    let capturing = false
    let captureEpoch = 0
    let mutationPending = false
    let refreshPending = false
    let consumedFrameId: string | undefined
    let currentFrame: Screenshot | null = null
    let currentProof: SandboxDesktopFrame | null = null
    let controlStatus: SandboxDesktopStatus | null = null
    let invalidated = false
    let nativeMode: "opening" | "stream" | "frames" = "opening"
    let nativeController: AbortController | null = null
    let nativeStream: NativeFrameStream | null = null
    let nativePixels: { jpeg: Uint8Array; screenshot: Screenshot } | null = null
    let controllerFrame: { resolve: () => void; reject: () => void } | null = null
    let detachInvalidated: (() => void) | undefined
    let desktop: SandboxDesktopSession | null = openDesktop
      ? null
      : {
          managed: false,
          frame: () => sandboxClient.desktopFrame(connectionId),
          acquire: () => sandboxClient.acquireControl(connectionId, true),
          renew: (current) =>
            sandboxClient.renewControl(connectionId, current.token, current.fence),
          release: (current) =>
            sandboxClient.releaseControl(connectionId, current.token, current.fence),
          input: (current, proof, point, action) =>
            sandboxClient.controlInput(
              connectionId,
              current.token,
              current.fence,
              proof.frameId,
              point,
              action
            ),
          close: () => undefined,
        }
    let opening = false
    let clock = new HostClock()
    let receivedAt = Number.NEGATIVE_INFINITY
    let poll: ReturnType<typeof setTimeout> | undefined
    let renewal: ReturnType<typeof setTimeout> | undefined
    let expiry: ReturnType<typeof setTimeout> | undefined
    let inputs: Promise<unknown> = Promise.resolve()
    let pendingInputs = 0
    let wakeKeyboard: (() => void) | undefined
    let inputSequence = 0
    let lastInput: { action: UiAction; point: Point | null } | undefined
    /** The newest input that was not carried out and that typing depends on. */
    let heldBy: number | null = null
    const holdTyping = (sequence: number | null) => {
      const next = sequence === null ? null : Math.max(heldBy ?? 0, sequence)
      if (next === heldBy) return
      heldBy = next
      if (alive) setTypingHeld(heldBy !== null)
    }
    const healthyVideo = () =>
      streaming.current && streamHealthy.current && desktop?.managed === false
    let videoOnly = false
    // This transport talks to the client-local Tauri host. Losing an external
    // network connection does not make a local Docker desktop unavailable.
    const visible = () =>
      enabled && !invalidated && !document.hidden && (!openDesktop || navigator.onLine)

    const healthyObserver = () =>
      streaming.current &&
      streamHealthy.current &&
      desktop?.managed === false &&
      currentFrame !== null &&
      !lease &&
      !acquiringLease
    const scheduleRefresh = () => {
      clearTimeout(poll)
      // Native pixels/proofs arrive only on the stream. Managed status still
      // checks qualification and ownership through the existing session.
      if (nativeMode !== "frames" && !desktop?.status) return
      if (alive && visible() && (refreshPending || !healthyObserver()))
        poll = setTimeout(
          () => void refresh(),
          refreshPending ? 0 : streaming.current ? STREAM_POLL_MS : POLL_MS
        )
    }

    const publishReleased = () => {
      if (alive && releaseNotificationPending && !lease && !acquiringLease) {
        releaseNotificationPending = false
        publishedLease = null
        leaseChange.current?.(null)
      }
    }
    const published = (current: SandboxControlLease) =>
      publishedLease?.token === current.token && publishedLease.fence === current.fence

    const release = async (expectedLease?: SandboxControlLease) => {
      if (
        expectedLease &&
        (!lease || lease.token !== expectedLease.token || lease.fence !== expectedLease.fence)
      )
        return
      generation += 1
      const previous = lease
      lease = null
      holdTyping(null)
      controllerFrame?.reject()
      wakeKeyboard?.()
      clearTimeout(renewal)
      clearTimeout(expiry)
      if (alive) {
        setControlling(false)
        setAcquiring(false)
      }
      if (previous) {
        try {
          await desktop?.release(previous)
        } catch {
          // The backend lease also expires, so a disconnected viewer cannot
          // retain control indefinitely. Never reuse a locally released token.
          if (alive && published(previous) && !lease && !acquiringLease) setError("release")
        }
        // A delayed release response belongs to its original lease/session,
        // never to control acquired while that response was in flight.
        if (published(previous)) releaseNotificationPending = true
      }
      publishReleased()
      scheduleRefresh()
    }

    const scheduleRenewal = () => {
      if (!lease) return
      const token = lease.token
      clearTimeout(expiry)
      const left = clock.until(lease.expiresAt)
      // Before the first frame nothing says when the Host's time comes, and a
      // timer without an end fires at once. The renewal places it.
      if (Number.isFinite(left)) expiry = setTimeout(() => void release(), Math.max(0, left))
      renewal = setTimeout(async () => {
        try {
          const next = await desktop!.renew(lease!)
          if (!alive || lease?.token !== token || !visible()) return
          lease = next
          scheduleRenewal()
        } catch {
          if (!alive || lease?.token !== token) return
          await release()
          if (alive) setError("control")
        }
      }, 5_000)
    }

    const clearFrame = () => {
      currentFrame = null
      currentProof = null
      if (alive) setFrame(null)
    }
    const pictureRecovered = () =>
      setError((previous) => (previous === "capture" || previous === "delayed" ? null : previous))
    /** Say so once nothing on screen is fresh, instead of waiting in silence. */
    const pictureLate = () => {
      if (performance.now() - receivedAt <= MAX_FRAME_AGE_MS) return
      clearFrame()
      void release()
      setError("delayed")
    }
    const stopNativeStream = () => {
      const previous = nativeStream
      nativeStream = null
      nativeController?.abort()
      nativeController = null
      previous?.close()
      nativePixels = null
      if (nativeMode === "stream") nativeMode = "opening"
    }
    // Selkies owns the pixels. Keep only a priming RPC and control proof/status
    // requests. A takeover already in progress first needs its new fence.
    const stopHiddenFrames = () => {
      if (videoOnly || !healthyVideo() || controllerFrame) return
      stopNativeStream()
      videoOnly = true
      nativeMode = "frames"
      setTransport("frames")
    }
    const startNativeStream = async () => {
      if (nativeController || !alive || !visible() || !desktop) return
      const controller = new AbortController()
      nativeController = controller
      const active = () => alive && visible() && !controller.signal.aborted
      let opened: NativeFrameStream
      try {
        opened = await openNativeFrameStream(
          streamHost,
          desktop.managed ? `managed-desktop:${connectionId}` : `sandbox:${connectionId}`,
          {
            signal: controller.signal,
            onReconnect: () => {
              if (!active()) return
              clock = new HostClock()
              clearFrame()
              void release()
              setError("capture")
            },
          }
        )
      } catch {
        // Only an initial open failure enables the legacy frame poller.
        if (active()) {
          nativeMode = "frames"
          setTransport("frames")
          void refresh()
        }
        return
      }
      if (!active()) {
        opened.close()
        return
      }
      nativeStream = opened
      nativeMode = "stream"
      setTransport("stream")
      try {
        for await (const next of opened) {
          if (!active()) break
          clock.observe(next.capturedAtMs)
          if (
            mutationPending ||
            (desktop.managed &&
              (!controlStatus?.qualified ||
                ["dormant", "quarantined", "unavailable"].includes(controlStatus.state)))
          )
            continue
          // Acquiring advances the fence. Ignore an in-flight observer tick;
          // a changed fence after acquisition ends the current control lease.
          if (lease && next.fence !== lease.fence) {
            if (!controllerFrame) {
              clearFrame()
              void release()
            }
            continue
          }
          const expiresAt = next.capturedAtMs + MAX_FRAME_AGE_MS
          if (clock.until(expiresAt) <= 0) {
            pictureLate()
            continue
          }
          if (nativePixels?.jpeg !== next.jpeg) {
            let binary = ""
            for (let offset = 0; offset < next.jpeg.length; offset += 8192)
              binary += String.fromCharCode(...next.jpeg.subarray(offset, offset + 8192))
            nativePixels = {
              jpeg: next.jpeg,
              screenshot: {
                bytes: btoa(binary),
                width: next.width,
                height: next.height,
                capturedAt: next.capturedAtMs,
                format: "jpeg",
              },
            }
          }
          // Header-only ticks retain the image (and its data URL) while
          // refreshing the single-use proof and local freshness deadline.
          currentFrame = nativePixels.screenshot
          currentProof = {
            screenshot: currentFrame,
            frameId: next.frameId,
            fence: next.fence,
            expiresAt,
          }
          receivedAt = performance.now()
          setFrame(currentFrame)
          pictureRecovered()
          controllerFrame?.resolve()
          wakeKeyboard?.()
        }
      } catch {
        // Transport recovery belongs to openNativeFrameStream. A live stream
        // must never silently start a second frame source or regain control.
      } finally {
        if (active()) {
          clearFrame()
          void release()
          setError("capture")
        }
      }
    }

    const refresh = async () => {
      if (!alive || !visible() || !desktop) return
      if (capturing || mutationPending) {
        refreshPending = true
        return
      }
      refreshPending = false
      const requestedCaptureEpoch = captureEpoch
      clearTimeout(poll)
      capturing = true
      const requestedGeneration = generation
      let frameRpcFailed = false
      try {
        if (desktop.status) {
          controlStatus = await desktop.status()
          if (
            !alive ||
            !visible() ||
            generation !== requestedGeneration ||
            captureEpoch !== requestedCaptureEpoch
          )
            return
          setStatus(controlStatus)
          if (
            !controlStatus.qualified ||
            ["dormant", "quarantined", "unavailable"].includes(controlStatus.state)
          ) {
            currentFrame = null
            currentProof = null
            setFrame(null)
            if (lease) await release()
            return
          }
          if (lease && (!controlStatus.controllerIsSelf || controlStatus.fence !== lease.fence)) {
            if (controllerFrame) return
            await release()
            return
          }
        }
        stopHiddenFrames()
        if (nativeMode !== "frames") {
          if (nativeMode === "opening") void startNativeStream()
          return
        }
        const proof = await desktop.frame().catch((error: unknown) => {
          frameRpcFailed = true
          throw error
        })
        const next = proof.screenshot
        if (
          !alive ||
          !visible() ||
          generation !== requestedGeneration ||
          captureEpoch !== requestedCaptureEpoch
        )
          return
        if (
          !proof.frameId ||
          !Number.isFinite(proof.expiresAt) ||
          (lease && proof.fence !== lease.fence)
        )
          throw new Error("Invalid frame proof")
        clock.observe(proof.expiresAt - MAX_FRAME_AGE_MS)
        if (clock.until(proof.expiresAt) <= 0) {
          pictureLate()
          return
        }
        currentProof = proof
        if (!next.bytes || next.width <= 0 || next.height <= 0) throw new Error("Invalid frame")
        currentFrame = next
        receivedAt = performance.now()
        setFrame(next)
        wakeKeyboard?.()
        pictureRecovered()
      } catch {
        if (!alive || generation !== requestedGeneration || captureEpoch !== requestedCaptureEpoch)
          return
        currentFrame = null
        currentProof = null
        setFrame(null)
        // Selkies input is fenced by the Host lease, independently of this
        // auxiliary screenshot RPC. Keep that lease while renewals succeed;
        // invalid frame proofs and all screenshot-only failures still release.
        if (!frameRpcFailed || !streaming.current || desktop.managed) await release()
        if (alive) setError("capture")
      } finally {
        capturing = false
        scheduleRefresh()
      }
    }

    const acquire = async (takeover = false) => {
      if (
        !alive ||
        !visible() ||
        !inputAllowed ||
        !desktop ||
        lease ||
        acquiringLease ||
        !currentFrame ||
        (desktop.managed && !controlStatus?.canAcquire)
      )
        return
      const requestedGeneration = generation
      acquiringLease = true
      setAcquiring(true)
      setError(null)
      try {
        const next = await desktop.acquire(takeover)
        if (!alive || !visible() || generation !== requestedGeneration) {
          await desktop.release(next)
          return
        }
        lease = next
        scheduleRenewal()
        // Fence invalidates every observer frame. A capture begun before
        // acquisition must never overwrite the fresh controller frame.
        generation += 1
        currentFrame = null
        currentProof = null
        setFrame(null)
        const acquiredGeneration = generation
        if (nativeMode !== "frames") {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => controllerFrame?.reject(), MAX_FRAME_AGE_MS)
            const finish = (ready: boolean) => {
              clearTimeout(timer)
              controllerFrame = null
              if (ready) resolve()
              else reject(new Error("Controller frame unavailable"))
            }
            controllerFrame = { resolve: () => finish(true), reject: () => finish(false) }
          })
        } else {
          const proof = await desktop.frame()
          if (
            !alive ||
            !visible() ||
            generation !== acquiredGeneration ||
            lease?.token !== next.token
          )
            return
          if (
            !proof.frameId ||
            !Number.isFinite(proof.expiresAt) ||
            proof.fence !== next.fence ||
            clock.until(proof.expiresAt) <= 0 ||
            !proof.screenshot.bytes ||
            proof.screenshot.width <= 0 ||
            proof.screenshot.height <= 0
          )
            throw new Error("Invalid controller frame")
          currentProof = proof
          currentFrame = proof.screenshot
          receivedAt = performance.now()
          setFrame(proof.screenshot)
        }
        if (
          !alive ||
          !visible() ||
          generation !== acquiredGeneration ||
          lease?.token !== next.token
        )
          return
        stopHiddenFrames()
        setControlling(true)
        publishedLease = next
        releaseNotificationPending = false
        leaseChange.current?.(next)
      } catch {
        await release()
        if (alive) setError("control")
      } finally {
        acquiringLease = false
        if (alive) setAcquiring(false)
        publishReleased()
        scheduleRefresh()
      }
    }

    /**
     * One controller's clicks, keys and text are one ordered sequence. An input
     * that is skipped holds back the typing after it, which could land in the
     * field the user meant to leave, until a later click is carried out or the
     * user goes on. `capturedAt` is null once the picture it was aimed at left
     * the screen: coordinates are never replayed on another one.
     */
    const input = (
      action: UiAction,
      point: Point | null,
      capturedAt: number | null
    ): Promise<boolean> => {
      const inputLease = lease
      if (!inputAllowed || !inputLease) return Promise.resolve(false)
      const sequence = ++inputSequence
      const requestedGeneration = generation
      const observedFrame = currentFrame
      const observedProof = currentProof
      const keyboard = !point && (action.kind === "typeText" || action.kind === "pressKey")
      const held = () => keyboard && heldBy !== null && sequence > heldBy
      if (held()) return Promise.resolve(false)
      const deadline = performance.now() + MAX_FRAME_AGE_MS
      const controlled = () =>
        alive &&
        visible() &&
        lease?.token === inputLease.token &&
        generation === requestedGeneration
      const skip = () => {
        if (controlled() && action.kind !== "scroll") holdTyping(sequence)
        return false
      }
      // The first press of a double click is still being carried out, or its
      // proof is not replaced yet.
      if ((pendingInputs > 0 || !observedProof) && repeatsClick({ action, point }, lastInput))
        return Promise.resolve(false)
      // Keys only need a fresh picture. Coordinates need the very pixels the
      // user acted on.
      if (
        pendingInputs >= 32 ||
        (!keyboard && !observedProof) ||
        !observedFrame ||
        (!keyboard && observedFrame.capturedAt !== capturedAt) ||
        performance.now() - receivedAt > MAX_FRAME_AGE_MS ||
        (action.kind === "typeText" && typedTextBytes(action.text) > MAX_TYPED_TEXT_BYTES)
      )
        return Promise.resolve(skip())
      lastInput = { action, point }
      pendingInputs++
      const result = inputs
        .then(async () => {
          if (held()) return false
          // A text/key action belongs to this control lease. Wait in order for
          // a fresh proof. Coordinates must retain the exact observed proof.
          if (keyboard && !currentProof && controlled()) {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(
                () => wakeKeyboard?.(),
                Math.max(0, deadline - performance.now())
              )
              wakeKeyboard = () => {
                clearTimeout(timer)
                wakeKeyboard = undefined
                resolve()
              }
            })
          }
          const proof = keyboard ? currentProof : observedProof
          if (
            !controlled() ||
            !desktop ||
            performance.now() >= deadline ||
            clock.until((lease ?? inputLease).expiresAt) <= 0 ||
            !currentFrame ||
            (point !== null &&
              (currentFrame.width !== observedFrame.width ||
                currentFrame.height !== observedFrame.height ||
                currentFrame.sourceWidth !== observedFrame.sourceWidth ||
                currentFrame.sourceHeight !== observedFrame.sourceHeight)) ||
            performance.now() - receivedAt > MAX_FRAME_AGE_MS ||
            !proof ||
            clock.until(proof.expiresAt) <= 0 ||
            proof.fence !== inputLease.fence ||
            currentProof !== proof ||
            proof.frameId === consumedFrameId
          )
            return skip()
          consumedFrameId = proof.frameId
          currentProof = null
          captureEpoch += 1
          mutationPending = true
          let failure: { error: unknown } | undefined
          try {
            await desktop.input(inputLease, proof, point, action)
          } catch (error) {
            failure = { error }
          } finally {
            mutationPending = false
          }
          if (failure && !refusedUnsent(failure.error)) {
            await release()
            if (alive) setError("input")
            return false
          }
          if (failure) skip()
          else if (placesFocus(action) && heldBy !== null && sequence > heldBy) holdTyping(null)
          await refresh()
          return !failure
        })
        .finally(() => {
          pendingInputs--
        })
      inputs = result
      return result
    }

    const visibilityChanged = () => {
      if (!visible()) {
        clearTimeout(poll)
        stopNativeStream()
        clearFrame()
        void release()
      } else void refresh()
    }
    // Focus moving into this desktop's stream frame blurs the window too; that
    // is the user starting to work, not leaving.
    const blur = () =>
      setTimeout(() => {
        if (!focusInStream(connectionId)) void release()
      }, 0)
    const invalidate = () => {
      invalidated = true
      clearTimeout(poll)
      stopNativeStream()
      currentFrame = null
      currentProof = null
      if (alive) {
        setFrame(null)
        setStatus(null)
        setError("session")
      }
      void release()
    }
    const networkChanged = () => {
      if (openDesktop) visibilityChanged()
    }
    const presentationChanged = () => {
      clearTimeout(poll)
      // Resuming native/legacy observation needs a fresh proof immediately,
      // independently of the previous slow-stream polling deadline.
      stopHiddenFrames()
      if (videoOnly && !healthyVideo()) {
        videoOnly = false
        captureEpoch++
        clearFrame()
        nativeMode = "opening"
        setTransport("stream")
        // The retired video proof RPC may still be in flight. Opening the
        // native stream is independent of that serialized capture queue.
        void startNativeStream()
        return
      }
      if (!healthyObserver()) void refresh()
    }
    const open = async () => {
      if (!openDesktop || opening) return
      opening = true
      setError((previous) => (previous === "open" ? null : previous))
      try {
        const opened = await openDesktop()
        if (!alive) {
          opened.close()
          return
        }
        desktop = opened
        detachInvalidated = opened.onInvalidated?.(invalidate)
        void refresh()
      } catch {
        if (alive) setError("open")
      } finally {
        opening = false
      }
    }
    /** The user asks for the picture again. Control is never part of that. */
    const reload = async () => {
      if (!alive || !enabled || invalidated) return
      if (!desktop) return open()
      if (!lease && !acquiringLease) clock = new HostClock()
      await refresh()
    }
    session.current = {
      acquire,
      release,
      refresh: reload,
      input,
      presentationChanged,
      resumeTyping: () => holdTyping(null),
    }
    const initial = setTimeout(() => {
      setFrame(null)
      setControlling(false)
      setError(null)
      setStatus(null)
      setTransport("stream")
      if (openDesktop && enabled) void open()
      else void refresh()
    }, 0)
    // With focus inside the stream frame, leaving the app fires no `blur`
    // here; the native window losing focus gives control back instead.
    const windowFocus =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver(() => {
            if (windowFocused() === false) void release()
          })
    windowFocus?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-window-focused"],
    })
    document.addEventListener("visibilitychange", visibilityChanged)
    window.addEventListener("blur", blur)
    window.addEventListener("offline", networkChanged)
    window.addEventListener("online", networkChanged)
    return () => {
      alive = false
      session.current = null
      clearTimeout(initial)
      clearTimeout(poll)
      stopNativeStream()
      void release().finally(() => desktop?.close())
      detachInvalidated?.()
      windowFocus?.disconnect()
      document.removeEventListener("visibilitychange", visibilityChanged)
      window.removeEventListener("blur", blur)
      window.removeEventListener("offline", networkChanged)
      window.removeEventListener("online", networkChanged)
    }
  }, [connectionId, enabled, openDesktop, inputAllowed, streamHostKind, streamHostRef])

  useEffect(() => {
    const next = [Boolean(options.streaming), Boolean(options.streamHealthy)]
    if (presentation.current.every((value, index) => value === next[index])) return
    presentation.current = next
    session.current?.presentationChanged()
  }, [options.streaming, options.streamHealthy])

  const acquire = useCallback((takeover = false) => session.current?.acquire(takeover), [])
  const release = useCallback(
    (expectedLease?: SandboxControlLease) => session.current?.release(expectedLease),
    []
  )
  const refresh = useCallback(() => session.current?.refresh(), [])
  const input = useCallback(
    (action: UiAction, point: Point | null, capturedAt: number | null) =>
      session.current?.input(action, point, capturedAt) ?? Promise.resolve(false),
    []
  )
  const resumeTyping = useCallback(() => session.current?.resumeTyping(), [])
  return {
    status,
    frame: enabled ? frame : null,
    controlling: enabled && controlling,
    acquiring,
    error,
    transport,
    typingHeld,
    acquire,
    release,
    refresh,
    input,
    resumeTyping,
  }
}
