"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { prefersTouchInput } from "@cognia/plugin-ui"
import { Button } from "@/components/ui/button"
import {
  openNativeFrameStream,
  type NativeFrameStream,
  type NativeFrameStreamDeps,
  type NativeInputHold,
} from "@/lib/remote-desktop/native-stream"
import type { NativeFrame, NativeUiAction, NativeInputResult } from "@/lib/remote-desktop/frames"
import { remoteDesktopErrorMessage } from "@/lib/remote-desktop/error-messages"
import { toRemoteDesktopError, type RemoteDesktopError } from "@/lib/remote-desktop/host-client"
import {
  pressAction,
  pressedButton,
  surfacePoint,
  wheelAction,
  type PressedButton,
} from "@/lib/remote-desktop/pointer"
import type { RemoteDesktopHostRef } from "@/lib/remote-desktop/types"
import { NativeTouchControls } from "./native-touch-controls"
import type { Point } from "@/lib/automation/types"

/** Built-in broker viewer; cognia-frames is independent of plugin providers. */
export function NativeDesktopViewer({ host, targetId, deps }: NativeDesktopViewerProps) {
  const key = JSON.stringify([host.kind, host.kind === "remote" ? host.hostRef : null, targetId])
  return <NativeDesktopSession key={key} host={host} targetId={targetId} deps={deps} />
}

interface NativeDesktopViewerProps {
  host: RemoteDesktopHostRef
  targetId: `sandbox:${string}` | `managed-desktop:${string}`
  deps?: NativeFrameStreamDeps
}

function NativeDesktopSession({ host, targetId, deps }: NativeDesktopViewerProps) {
  const hostKind = host.kind
  const hostRef = host.kind === "remote" ? host.hostRef : null
  const stableHost = useMemo<RemoteDesktopHostRef>(
    () => (hostKind === "remote" ? { kind: "remote", hostRef: hostRef! } : { kind: "local" }),
    [hostKind, hostRef]
  )
  const t = useTranslations("remoteDesktop.native")
  const tErrors = useTranslations("remoteDesktop.errors")
  const [mode, setMode] = useState<"view" | "control">("view")
  const [connected, setConnected] = useState(false)
  // Pictures coming back answer the first. The second stays until the user
  // takes control again: watching goes on without it.
  const [viewError, setViewError] = useState<RemoteDesktopError | null>(null)
  const [controlError, setControlError] = useState<RemoteDesktopError | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [screen, setScreen] = useState<{ frame: NativeFrame; src: string } | null>(null)
  const stream = useRef<NativeFrameStream | null>(null)
  const image = useRef<HTMLImageElement | null>(null)
  const surface = useCallback(() => image.current, [])
  const painted = useRef<NativeFrame | null>(null)
  const down = useRef<{
    point: Point
    frame: NativeFrame
    button: PressedButton
    pointerId: number
  } | null>(null)
  const settleTap = useRef<(() => void) | null>(null)
  const [hold, setHold] = useState<NativeInputHold | null>(null)
  const [receipt, setReceipt] = useState<NativeInputResult | null>(null)
  const [unconfirmed, setUnconfirmed] = useState<{ sequence: number; count: number }>()
  const [unsent, setUnsent] = useState(0)
  const [touch] = useState(
    () =>
      prefersTouchInput() ||
      (typeof navigator !== "undefined" && /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent))
  )
  const controlling = connected && mode === "control"
  useEffect(() => {
    let active = true
    let opened: NativeFrameStream | null = null
    let url: string | null = null
    let pixels: Uint8Array | null = null
    const controller = new AbortController()
    const release = () => {
      if (mode === "control") {
        opened?.close()
        setMode("view")
      }
    }
    const visibility = () => {
      if (document.hidden) release()
    }
    window.addEventListener("blur", release)
    document.addEventListener("visibilitychange", visibility)
    void (async () => {
      try {
        opened = await openNativeFrameStream(
          stableHost,
          targetId,
          {
            mode,
            takeover: mode === "control",
            signal: controller.signal,
            onInputResult: (result) => {
              if (!active) return
              if (result.status === "unknown") {
                setUnconfirmed((previous) => ({
                  sequence: previous?.sequence ?? result.sequence,
                  count: (previous?.count ?? 0) + 1,
                }))
                setReceipt(null)
              } else
                // An older input succeeding late does not answer a newer failure.
                setReceipt((previous) =>
                  previous && previous.status !== "accepted" && previous.sequence > result.sequence
                    ? previous
                    : result
                )
            },
            onHold: (next) => {
              if (active) setHold(next)
            },
            onControlLost: (error) => {
              if (active) setControlError(toRemoteDesktopError(error))
            },
            onUnsentInputs: (count) => {
              if (active) setUnsent(count)
            },
            onReconnect: () => {
              if (active) setConnected(false)
            },
          },
          deps
        )
        if (!active) {
          opened.close()
          return
        }
        stream.current = opened
        for await (const frame of opened) {
          if (!active) break
          if (pixels !== frame.jpeg) {
            if (url) URL.revokeObjectURL(url)
            url = URL.createObjectURL(
              new Blob([new Uint8Array(frame.jpeg)], { type: "image/jpeg" })
            )
            pixels = frame.jpeg
          }
          setScreen({ frame, src: url! })
          setConnected(true)
          setViewError(null)
        }
        if (active) {
          setConnected(false)
          if (mode === "control") setMode("view")
        }
      } catch (error) {
        if (active) {
          setConnected(false)
          if (mode === "control") {
            setControlError(toRemoteDesktopError(error))
            setMode("view")
          } else setViewError(toRemoteDesktopError(error))
        }
      }
    })()
    return () => {
      active = false
      controller.abort()
      opened?.close()
      stream.current = null
      painted.current = null
      down.current = null
      if (url) URL.revokeObjectURL(url)
      window.removeEventListener("blur", release)
      document.removeEventListener("visibilitychange", visibility)
    }
  }, [stableHost, targetId, mode, deps, attempt])
  const input = useCallback(
    (
      action: NativeUiAction,
      point: Point | null,
      observed: NativeFrame | null = screen?.frame ?? null
    ) => {
      try {
        // Without the picture it was aimed at, the stream reports it as skipped.
        stream.current?.input(
          { action, point },
          observed && observed.jpeg === painted.current?.jpeg ? observed : undefined
        )
      } catch (error) {
        stream.current?.close()
        setMode("view")
        setControlError(toRemoteDesktopError(error))
      }
    },
    [screen]
  )
  const point = useCallback(
    (x: number, y: number): Point | null =>
      image.current && screen
        ? surfacePoint(
            image.current.getBoundingClientRect(),
            x,
            y,
            screen.frame.width,
            screen.frame.height
          )
        : null,
    [screen]
  )
  /** Keys and text go behind a tap that still waits for a second one. */
  const sendKeys = (action: NativeUiAction) => {
    settleTap.current?.()
    input(action, null)
  }
  useEffect(() => {
    const element = image.current
    if (!element || !controlling) return
    const wheel = (event: WheelEvent) => {
      event.preventDefault()
      const at = point(event.clientX, event.clientY)
      if (at) input(wheelAction(event, element.getBoundingClientRect().height), at)
    }
    element.addEventListener("wheel", wheel, { passive: false })
    return () => element.removeEventListener("wheel", wheel)
  }, [controlling, point, input])
  const takingControl = mode === "control" && !connected
  const errorText = (error: RemoteDesktopError) => {
    const { key, values } = remoteDesktopErrorMessage(error.code, error.detail)
    return tErrors(key, values)
  }
  // The input typing waits on outranks whatever the Host answered since.
  const told = hold && hold.status !== "unknown" ? hold : receipt
  return (
    <section aria-label={t("title")} className="space-y-2">
      {viewError || controlError ? (
        <div role="alert">
          {controlError && <p>{errorText(controlError)}</p>}
          {viewError && (
            <>
              <p>{errorText(viewError)}</p>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setViewError(null)
                  setAttempt((value) => value + 1)
                }}
              >
                {t("retry")}
              </Button>
            </>
          )}
        </div>
      ) : null}
      {takingControl ? <p role="status">{t("takingControl")}</p> : null}
      {told || unconfirmed || unsent > 0 || hold ? (
        <div role="status">
          {unconfirmed && (
            <p>
              {unconfirmed.count === 1
                ? t("input.unknown", { sequence: unconfirmed.sequence })
                : t("input.unconfirmed", unconfirmed)}
            </p>
          )}
          {unsent > 0 && <p>{t("input.unsent", { count: unsent })}</p>}
          {told && <p>{t(`input.${told.status}`, { sequence: told.sequence })}</p>}
          {hold && controlling ? (
            <>
              <p>{t("typing.held")}</p>
              {hold.dropped > 0 && <p>{t("typing.dropped", { count: hold.dropped })}</p>}
              <Button size="sm" variant="outline" onClick={() => stream.current?.resumeTyping()}>
                {t("typing.resume")}
              </Button>
            </>
          ) : null}
        </div>
      ) : null}
      <div
        className="relative"
        onPointerDownCapture={(event) => {
          // A picture that has not loaded cannot be what the user aimed at,
          // even when it loads before the release.
          if (touch || !screen || painted.current?.jpeg === screen.frame.jpeg) return
          event.stopPropagation()
          const button = pressedButton(event.button)
          const at = point(event.clientX, event.clientY)
          if (controlling && button && at) input({ kind: "click", button, count: 1 }, at, null)
        }}
      >
        {screen ? (
          <>
            {/* Native image coordinates use the original frame proof extent. */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              ref={image}
              src={screen.src}
              onLoad={() => {
                painted.current = screen.frame
              }}
              alt={t("screen")}
              width={screen.frame.width}
              height={screen.frame.height}
              className="block h-auto w-full rounded border"
              draggable={false}
              tabIndex={controlling ? 0 : -1}
              onPointerDown={(event) => {
                const button = pressedButton(event.button)
                if (!controlling || touch || !button) return
                event.preventDefault()
                event.currentTarget.focus()
                const at = point(event.clientX, event.clientY)
                down.current = at
                  ? { point: at, frame: screen.frame, button, pointerId: event.pointerId }
                  : null
                event.currentTarget.setPointerCapture?.(event.pointerId)
              }}
              onPointerUp={(event) => {
                const from = down.current
                if (from?.pointerId !== event.pointerId) return
                down.current = null
                const to = point(event.clientX, event.clientY)
                // Let go outside the picture, the way to call a press off.
                if (controlling && from && to)
                  input(pressAction(from.point, to, from.button), from.point, from.frame)
              }}
              onPointerCancel={(event) => {
                if (down.current?.pointerId === event.pointerId) down.current = null
              }}
              onContextMenu={(event) => {
                if (controlling) event.preventDefault()
              }}
              onCompositionEnd={(event) => {
                if (controlling && event.data) sendKeys({ kind: "typeText", text: event.data })
              }}
              onKeyDown={(event) => {
                if (
                  !controlling ||
                  event.nativeEvent.isComposing ||
                  ["Control", "Alt", "Shift", "Meta", "Dead", "Process", "Unidentified"].includes(
                    event.key
                  )
                )
                  return
                event.preventDefault()
                if (event.key === "Escape") {
                  stream.current?.close()
                  setMode("view")
                  return
                }
                sendKeys(
                  event.key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey
                    ? { kind: "typeText", text: event.key }
                    : {
                        kind: "pressKey",
                        chord: [
                          event.ctrlKey && "ctrl",
                          event.altKey && "alt",
                          event.metaKey && "meta",
                          event.shiftKey && "shift",
                          event.key === " " ? "Space" : event.key === "+" ? "Plus" : event.key,
                        ]
                          .filter(Boolean)
                          .join("+"),
                      }
                )
              }}
            />
            {controlling && touch ? (
              <NativeTouchControls
                surface={surface}
                width={screen.frame.width}
                height={screen.frame.height}
                labels={t}
                input={(action, at, seen = true) => input(action, at, seen ? undefined : null)}
                painted={() => painted.current?.jpeg === screen.frame.jpeg}
                settleRef={settleTap}
              />
            ) : null}
          </>
        ) : viewError ? null : (
          <p role="status">{t("loading")}</p>
        )}
      </div>
      <Button
        size="sm"
        disabled={mode === "view" && !connected}
        onClick={() => {
          setConnected(false)
          if (mode === "view") {
            setReceipt(null)
            setHold(null)
            setUnconfirmed(undefined)
            setUnsent(0)
            setControlError(null)
          } else stream.current?.close()
          setMode((value) => (value === "view" ? "control" : "view"))
        }}
      >
        {controlling ? t("release") : takingControl ? t("cancel") : t("takeControl")}
      </Button>
    </section>
  )
}
