"use client"

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { useSandboxDesktop } from "@/hooks/automation/use-sandbox-desktop"
import {
  useSandboxDesktopStream,
  type SandboxDesktopStreamDeps,
} from "@/hooks/automation/use-sandbox-desktop-stream"
import { screenshotMimeType } from "@/lib/automation/model-frame"
import type { Point, Screenshot, UiAction } from "@/lib/automation/types"
import type { OpenSandboxDesktop, SandboxControlLease } from "@/lib/automation/sandbox-client"
import { MAX_TYPED_TEXT_BYTES, typedTextBytes } from "@/lib/remote-desktop/frames"
import {
  pressAction,
  pressedButton,
  surfacePoint,
  wheelAction,
  type PressedButton,
} from "@/lib/remote-desktop/pointer"
import { isCapacitor } from "@/lib/platform/detect"
import { prefersTouchInput } from "@cognia/plugin-ui"
import { NativeTouchControls } from "@/components/devices/remote-desktop/native-touch-controls"
import { openManagedDesktop } from "@/lib/automation/managed-desktop-client"
import { SandboxFileTransfer, type ManagedDesktopTransferTarget } from "./sandbox-file-transfer"

function framePoint(
  image: HTMLImageElement,
  clientX: number,
  clientY: number,
  frame: Screenshot
): Point | null {
  return surfacePoint(
    image.getBoundingClientRect(),
    clientX,
    clientY,
    frame.sourceWidth ?? frame.width,
    frame.sourceHeight ?? frame.height
  )
}

/**
 * Native frames use the authenticated Host stream, with single-frame RPC as
 * the fallback. A local sandbox built with Selkies (ADR-0234)
 * is shown as its live stream instead: a loopback page with a Host-issued
 * session token that can only watch until this viewer holds the control lease.
 */
interface SandboxDesktopViewerProps {
  connectionId: string
  enabled: boolean
  containerId?: string
  transferTargetId?: string
  transferFolder?: string
  managed?: ManagedDesktopTransferTarget
  openDesktop?: OpenSandboxDesktop
  observeOnly?: boolean
  /** Test seam for the stream grant calls. */
  streamDeps?: SandboxDesktopStreamDeps
  allowStreaming?: boolean
}
export function SandboxDesktopViewer(props: SandboxDesktopViewerProps) {
  const target = props.managed
  // A replaced container or a newly booted machine is another desktop: drafts
  // and pointer preferences made for the old one stay behind.
  return (
    <SandboxDesktopViewerSession
      key={`${props.connectionId}:${props.transferTargetId ?? props.containerId ?? ""}:${props.enabled}:${target?.ref.desktopId ?? ""}:${target?.ref.generation ?? ""}:${target?.operationsQualified ?? false}:${target?.target.kind === "remote" ? target.target.hostId : "local"}`}
      {...props}
    />
  )
}
function SandboxDesktopViewerSession({
  connectionId,
  enabled,
  containerId,
  transferTargetId,
  transferFolder,
  managed,
  openDesktop: suppliedOpener,
  observeOnly = false,
  streamDeps,
  allowStreaming = true,
}: SandboxDesktopViewerProps) {
  const t = useTranslations("automation.sandboxConnections.desktopViewer")
  // The keyed session owns this exact Host and generation. Re-reading an
  // unchanged chat projection must not release a live controller lease.
  const [managedOpener] = useState<OpenSandboxDesktop | undefined>(() =>
    managed ? () => openManagedDesktop(managed.target, managed.ref) : undefined
  )
  const openDesktop = suppliedOpener ?? managedOpener
  const mobileObservation = observeOnly
  const [touchScreen] = useState(
    () =>
      isCapacitor() ||
      prefersTouchInput() ||
      (typeof navigator !== "undefined" && /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent))
  )
  const releaseRef = useRef<
    ((expectedLease?: SandboxControlLease) => Promise<void> | undefined) | null
  >(null)
  const leaseChangeEpoch = useRef(0)
  useLayoutEffect(
    () => () => {
      leaseChangeEpoch.current += 1
    },
    [connectionId, enabled, openDesktop, allowStreaming]
  )
  const releaseBeforeRecovery = useCallback(async () => {
    await releaseRef.current?.()
  }, [])
  // Only the client-local Docker desktop has a Selkies variant.
  const {
    grant: streamGrant,
    status: streamStatus,
    attachFrame: attachStreamFrame,
    claim: claimStream,
    reopen: reopenStream,
  } = useSandboxDesktopStream(
    connectionId,
    enabled && allowStreaming && !openDesktop,
    streamDeps,
    releaseBeforeRecovery
  )
  const streaming = streamGrant !== null
  const onLeaseChange = useCallback(
    (lease: SandboxControlLease | null) => {
      const epoch = ++leaseChangeEpoch.current
      if (!lease) {
        void reopenStream()
        return
      }
      // Control the stream cannot carry is control the user cannot use.
      void claimStream(lease).then((claimed) => {
        if (!claimed && leaseChangeEpoch.current === epoch) void releaseRef.current?.(lease)
      })
    },
    [claimStream, reopenStream]
  )
  const nativeStreamHost =
    managed?.target.kind === "remote"
      ? ({ kind: "remote", hostRef: managed.target.hostId } as const)
      : undefined
  const {
    frame,
    controlling,
    acquiring,
    error,
    acquire,
    release,
    refresh,
    input,
    status,
    transport,
    typingHeld,
    resumeTyping,
  } = useSandboxDesktop(
    managed?.ref.desktopId ?? connectionId,
    enabled,
    openDesktop,
    !mobileObservation,
    {
      streaming,
      streamHealthy: streamStatus === "open" && streamGrant?.healthVersion === 1,
      onLeaseChange: openDesktop || !allowStreaming ? undefined : onLeaseChange,
      ...(nativeStreamHost ? { nativeStreamHost } : {}),
    }
  )
  useLayoutEffect(() => {
    releaseRef.current = release
  })
  const [text, setText] = useState("")
  const textErrorId = useId()
  const [sending, setSending] = useState(false)
  const [inputSkipped, setInputSkipped] = useState(false)
  const inputSkippedRef = useRef(false)
  const inputSeqRef = useRef(0)
  const skippedSeqRef = useRef(0)
  const controlEpochRef = useRef(0)
  const skipDismissTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const updateInputSkipped = useCallback((skipped: boolean) => {
    if (skipDismissTimerRef.current) {
      clearTimeout(skipDismissTimerRef.current)
      skipDismissTimerRef.current = null
    }
    if (skipped) {
      skipDismissTimerRef.current = setTimeout(() => {
        skipDismissTimerRef.current = null
        if (inputSkippedRef.current) {
          inputSkippedRef.current = false
          setInputSkipped(false)
        }
      }, 4_000)
    }
    if (inputSkippedRef.current === skipped) return
    inputSkippedRef.current = skipped
    setInputSkipped(skipped)
  }, [])
  const [clipboard, setClipboard] = useState("")
  const [clipboardBusy, setClipboardBusy] = useState(false)
  const clipboardInFlight = useRef(false)
  const [clipboardError, setClipboardError] = useState(false)
  const [doubleClick, setDoubleClick] = useState(false)
  const [transferring, setTransferring] = useState(false)
  const operationEpoch = useRef(0)
  useEffect(() => {
    operationEpoch.current += 1
    return () => {
      operationEpoch.current += 1
    }
  }, [connectionId, managed?.ref.desktopId, managed?.ref.generation, managed?.operationsQualified])
  async function transferClipboard(write: boolean) {
    if (!managed?.operationsQualified || !enabled || clipboardInFlight.current) return
    clipboardInFlight.current = true
    const epoch = operationEpoch.current
    setClipboardBusy(true)
    setClipboardError(false)
    let session: Awaited<ReturnType<typeof openManagedDesktop>> | undefined
    let lease: SandboxControlLease | undefined
    try {
      if (new TextEncoder().encode(clipboard).length > 1024 * 1024)
        throw new Error("managed_desktop_operation_limit")
      await release()
      if (epoch !== operationEpoch.current) return
      session = await openManagedDesktop(managed.target, managed.ref)
      lease = await session.acquire(true)
      if (epoch !== operationEpoch.current) return
      if (write) await session.clipboardSet(lease, clipboard)
      else {
        const result = await session.clipboardGet(lease)
        if (new TextEncoder().encode(result.text).length > 1024 * 1024)
          throw new Error("managed_desktop_operation_limit")
        if (epoch === operationEpoch.current) setClipboard(result.text)
      }
    } catch {
      if (epoch === operationEpoch.current) setClipboardError(true)
    } finally {
      if (lease) await session?.release(lease).catch(() => undefined)
      session?.close()
      clipboardInFlight.current = false
      if (epoch === operationEpoch.current) setClipboardBusy(false)
    }
  }
  const image = useRef<HTMLImageElement>(null)
  const touchSurface = useCallback(() => image.current, [])
  const settleTap = useRef<(() => void) | null>(null)
  /** The pixels the image element shows, which can trail the newest frame. */
  const painted = useRef<string | null>(null)
  const start = useRef<{
    point: Point
    frame: Screenshot
    startedAt: number
    button: PressedButton
    pointerId: number
  } | null>(null)

  const sendInput = useCallback(
    async (
      action: UiAction,
      point: Point | null,
      observed: Screenshot | null
    ): Promise<boolean> => {
      const seq = ++inputSeqRef.current
      const epoch = controlEpochRef.current
      const seen = observed && (!point || painted.current === observed.bytes)
      const accepted = await input(action, point, seen ? observed.capturedAt : null)
      if (epoch !== controlEpochRef.current) return accepted
      if (!accepted) {
        skippedSeqRef.current = Math.max(skippedSeqRef.current, seq)
        updateInputSkipped(true)
      } else if (seq > skippedSeqRef.current) {
        updateInputSkipped(false)
      }
      return accepted
    },
    [input, updateInputSkipped]
  )

  useEffect(() => {
    controlEpochRef.current += 1
    start.current = null
    skippedSeqRef.current = 0
    updateInputSkipped(false)
    return () => {
      controlEpochRef.current += 1
      if (skipDismissTimerRef.current) {
        clearTimeout(skipDismissTimerRef.current)
        skipDismissTimerRef.current = null
      }
    }
  }, [connectionId, controlling, openDesktop, updateInputSkipped])

  useEffect(() => {
    const element = image.current
    if (!element || !controlling || !frame) return
    const wheel = (event: WheelEvent) => {
      const point = framePoint(element, event.clientX, event.clientY, frame)
      if (!point) return
      event.preventDefault()
      void sendInput(wheelAction(event, element.clientHeight), point, frame)
    }
    // React delegates wheel handlers as passive listeners, so suppress native
    // sheet scrolling at the actual desktop surface instead.
    element.addEventListener("wheel", wheel, { passive: false })
    return () => element.removeEventListener("wheel", wheel)
  }, [controlling, frame, sendInput])

  function pointerDown(event: PointerEvent<HTMLImageElement>) {
    const button = pressedButton(event.button)
    if (!controlling || !frame || touchScreen || !button) return
    event.preventDefault()
    event.currentTarget.focus()
    const point = framePoint(event.currentTarget, event.clientX, event.clientY, frame)
    if (!point) return
    start.current = { point, frame, startedAt: Date.now(), button, pointerId: event.pointerId }
    event.currentTarget.setPointerCapture?.(event.pointerId)
  }

  function pointerUp(event: PointerEvent<HTMLImageElement>) {
    const previous = start.current
    if (previous?.pointerId !== event.pointerId) return
    start.current = null
    if (!controlling || !frame || !previous) return
    const point = framePoint(event.currentTarget, event.clientX, event.clientY, frame)
    // Let go outside the picture, the way to call a press off.
    if (!point) return
    const replaced =
      Date.now() - previous.startedAt > 5_000 ||
      previous.frame.bytes !== frame.bytes ||
      previous.frame.width !== frame.width ||
      previous.frame.height !== frame.height ||
      previous.frame.sourceWidth !== frame.sourceWidth ||
      previous.frame.sourceHeight !== frame.sourceHeight
    void sendInput(
      pressAction(previous.point, point, previous.button, doubleClick ? 2 : 1),
      previous.point,
      replaced ? null : frame
    )
  }

  /** Keys and text go behind a tap that still waits for a second one. */
  const sendKeys = (action: UiAction) => {
    settleTap.current?.()
    return sendInput(action, null, frame)
  }

  function keyDown(event: KeyboardEvent<HTMLImageElement>) {
    if (
      !controlling ||
      !frame ||
      event.nativeEvent.isComposing ||
      ["Shift", "Control", "Alt", "Meta", "Dead", "Process", "Unidentified"].includes(event.key)
    )
      return
    // Escape always releases control locally, including when a remote app is hung.
    if (event.key === "Escape") {
      event.preventDefault()
      void release()
      return
    }
    event.preventDefault()
    const modifiers = [
      event.ctrlKey ? "ctrl" : "",
      event.altKey ? "alt" : "",
      event.metaKey ? "meta" : "",
      event.shiftKey ? "shift" : "",
    ].filter(Boolean)
    void sendKeys(
      event.key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey
        ? { kind: "typeText", text: event.key }
        : {
            kind: "pressKey",
            chord: [
              ...modifiers,
              event.key === " " ? "Space" : event.key === "+" ? "Plus" : event.key,
            ].join("+"),
          }
    )
  }

  const textBytes = typedTextBytes(text)
  const textTooLong = textBytes > MAX_TYPED_TEXT_BYTES
  async function sendText() {
    if (!frame || !controlling || !text || textTooLong || sending) return
    const submitted = text
    setSending(true)
    try {
      if (await sendKeys({ kind: "typeText", text: submitted })) {
        setText((current) => (current === submitted ? "" : current))
      }
    } finally {
      setSending(false)
    }
  }

  return (
    <section className="space-y-3" aria-label={t("title")}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{t("title")}</h3>
        <span className="text-xs text-muted-foreground" role="status">
          {controlling
            ? t("controlling")
            : status?.state === "quarantined"
              ? t("quarantined")
              : status?.controllerKind === "human"
                ? t("otherController")
                : t("readOnly")}
        </span>
      </div>
      {streaming || transport === "frames" ? (
        <p className="text-xs text-muted-foreground">
          {streaming ? t("streamCadence") : t("cadence")}
        </p>
      ) : null}
      {streamStatus === "connecting" || streamStatus === "opening" ? (
        <p className="text-xs text-muted-foreground" aria-live="polite">
          {t("streamConnecting")}
        </p>
      ) : streamStatus === "error" ? (
        <p className="text-xs text-destructive" role="alert">
          {t("streamRecovering")}
        </p>
      ) : null}
      {streamStatus === "unmonitored" ? (
        <p className="text-xs text-muted-foreground">{t("streamLegacy")}</p>
      ) : null}
      {status?.agentControlDormant ? (
        <p className="text-xs text-muted-foreground" data-dormant="managed-desktop-agent-control">
          {t("agentDormant")}
        </p>
      ) : null}
      {mobileObservation ? (
        <p className="text-xs text-muted-foreground">{t("mobileObservation")}</p>
      ) : null}
      {status && !status.qualified ? (
        <p className="text-xs text-muted-foreground" data-dormant="managed-desktop-control">
          {t("qualificationRequired")}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {t(
            error === "capture" && streaming && controlling
              ? "error.captureStreaming"
              : `error.${error}`
          )}
        </p>
      ) : controlling && (inputSkipped || typingHeld) ? (
        <div role="status" className="space-y-1 text-xs text-amber-600 dark:text-amber-400">
          {inputSkipped && <p>{t("inputSkipped")}</p>}
          {typingHeld && (
            <>
              <p>{t("typing.held")}</p>
              <Button size="sm" variant="outline" onClick={resumeTyping}>
                {t("typing.resume")}
              </Button>
            </>
          )}
        </div>
      ) : null}
      {streamGrant ? (
        // Remounted per grant: a role change closes Selkies' socket anyway.
        <iframe
          ref={attachStreamFrame}
          key={streamGrant.url}
          src={streamGrant.url}
          title={t("streamTitle")}
          data-sandbox-stream={connectionId}
          data-stream-role={streamGrant.role}
          sandbox="allow-scripts allow-same-origin allow-pointer-lock"
          allow="fullscreen"
          referrerPolicy="no-referrer"
          className="block aspect-[16/10] w-full rounded border bg-black"
        />
      ) : frame ? (
        <div
          className="relative"
          onPointerDownCapture={(event) => {
            // A picture that has not loaded cannot be what the user aimed at,
            // even when it loads before the release.
            if (touchScreen || painted.current === frame.bytes) return
            event.stopPropagation()
            const button = pressedButton(event.button)
            const at = image.current
              ? framePoint(image.current, event.clientX, event.clientY, frame)
              : null
            if (controlling && button && at)
              void sendInput({ kind: "click", button, count: 1 }, at, null)
          }}
        >
          {/* Native img preserves the screenshot pixel aspect ratio for pointer mapping. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            ref={image}
            src={`data:${screenshotMimeType(frame.format)};base64,${frame.bytes}`}
            onLoad={() => {
              painted.current = frame.bytes
            }}
            onError={() => {
              painted.current = null
            }}
            alt={t("screen")}
            width={frame.width}
            height={frame.height}
            tabIndex={controlling ? 0 : -1}
            draggable={false}
            className={`block h-auto w-full rounded border outline-none focus-visible:ring-2 focus-visible:ring-ring ${controlling ? "touch-none cursor-crosshair" : ""}`}
            onPointerDown={pointerDown}
            onPointerUp={pointerUp}
            onPointerCancel={(event) => {
              if (start.current?.pointerId === event.pointerId) start.current = null
            }}
            onContextMenu={(event) => {
              if (controlling) event.preventDefault()
            }}
            onCompositionEnd={(event) => {
              if (controlling && event.data) void sendKeys({ kind: "typeText", text: event.data })
            }}
            onKeyDown={keyDown}
          />
          {controlling && touchScreen ? (
            <NativeTouchControls
              surface={touchSurface}
              width={frame.sourceWidth ?? frame.width}
              height={frame.sourceHeight ?? frame.height}
              labels={(key) => t(key)}
              input={(action, point, seen = true) => {
                void sendInput(action, point, seen ? frame : null)
              }}
              painted={() => painted.current === frame.bytes}
              settleRef={settleTap}
            />
          ) : null}
        </div>
      ) : (
        <div className="rounded border p-6 text-center text-xs text-muted-foreground">
          {!enabled
            ? t("unavailable")
            : error === "open" || error === "session"
              ? t("notConnected")
              : error
                ? t("disconnected")
                : t("loading")}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={!enabled || error === "session"}
          onClick={() => void refresh()}
        >
          {t("refresh")}
        </Button>
        <Button
          size="sm"
          disabled={
            !enabled ||
            (!frame && !controlling) ||
            (!controlling &&
              streaming &&
              streamStatus !== "open" &&
              streamStatus !== "unmonitored") ||
            acquiring ||
            transferring ||
            clipboardBusy ||
            mobileObservation ||
            (Boolean(openDesktop) && !controlling && !status?.canAcquire)
          }
          variant={controlling ? "secondary" : "outline"}
          onClick={() =>
            void (controlling
              ? release()
              : acquire(Boolean(openDesktop) || status?.controllerKind === "agent"))
          }
        >
          {acquiring ? t("acquiring") : controlling ? t("release") : t("takeControl")}
        </Button>
      </div>
      {controlling && streaming ? (
        <p className="text-xs text-muted-foreground">{t("streamControlHelp")}</p>
      ) : null}
      {controlling && !streaming ? (
        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">{t("controlHelp")}</p>
          <Textarea
            aria-label={t("textLabel")}
            placeholder={t("textPlaceholder")}
            value={text}
            aria-invalid={textTooLong}
            aria-describedby={textTooLong ? textErrorId : undefined}
            onChange={(event) => setText(event.target.value)}
          />
          {textTooLong ? (
            <p id={textErrorId} role="alert" className="text-xs text-destructive">
              {t("textTooLong", { size: textBytes, max: MAX_TYPED_TEXT_BYTES })}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              aria-pressed={doubleClick}
              onClick={() => setDoubleClick((value) => !value)}
            >
              {t("doubleClick")}
            </Button>
            <Button
              size="sm"
              disabled={!text || textTooLong || sending}
              onClick={() => void sendText()}
            >
              {t("sendText")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                if (frame) void sendKeys({ kind: "pressKey", chord: "Escape" })
              }}
            >
              {t("sendEscape")}
            </Button>
          </div>
        </div>
      ) : null}
      {!openDesktop || managed ? (
        <SandboxFileTransfer
          connectionId={connectionId}
          managed={managed}
          containerId={transferTargetId ?? containerId}
          defaultFolder={transferFolder}
          enabled={enabled && !clipboardBusy}
          releaseControl={release}
          onBusyChange={setTransferring}
        />
      ) : null}
      {managed ? (
        <section aria-label={t("clipboardTitle")} className="space-y-2">
          <h3 className="text-sm font-medium">{t("clipboardTitle")}</h3>
          <p className="text-xs text-muted-foreground">
            {t(managed.operationsQualified ? "clipboardHelp" : "operationsDormant")}
          </p>
          <Textarea
            aria-label={t("clipboardText")}
            value={clipboard}
            disabled={!enabled || !managed.operationsQualified || clipboardBusy}
            onChange={(event) => setClipboard(event.target.value)}
          />
          <Button
            variant="outline"
            size="sm"
            disabled={!enabled || !managed.operationsQualified || clipboardBusy || transferring}
            onClick={() => void transferClipboard(false)}
          >
            {t("clipboardGet")}
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={!enabled || !managed.operationsQualified || clipboardBusy || transferring}
            onClick={() => void transferClipboard(true)}
          >
            {t("clipboardSet")}
          </Button>
          {clipboardError ? <p role="alert">{t("clipboardFailed")}</p> : null}
        </section>
      ) : null}
    </section>
  )
}
