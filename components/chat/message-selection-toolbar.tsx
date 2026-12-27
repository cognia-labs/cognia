"use client"

// The capsule that appears over text selected in the transcript.
//
// Selecting part of a reply used to offer one thing: ask about it in an aside —
// and even that lost the quote whenever the aside's composer mounted after the
// event announcing it. What people actually do with a selected passage is
// bring it into the conversation, or find out what it says. So the capsule
// offers exactly those:
//
//   Reference   stage the passage as a chip in THIS conversation's composer
//   Aside       open an aside seeded with the passage as a quote
//   Summarize / Explain / Translate
//               answer in a panel beside the selection, which can then be
//               copied or referenced in turn
//
// The capsule and the panel are portaled popovers anchored to the live selection
// range. They used to be `position: fixed` inside the transcript, whose
// container-query ancestor establishes a containing block for fixed children,
// so the button drifted away from the text it was about.

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  ChevronDownIcon,
  LanguagesIcon,
  MessagesSquareIcon,
  QuoteIcon,
  ScrollTextIcon,
  SparklesIcon,
} from "lucide-react"
import type { SessionSurfaceBinding } from "@cognia/agent-config-types"
import { createLogger } from "@cognia/logging"

import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover"
import { MessageSelectionResultPanel } from "@/components/chat/message-selection-result-panel"
import {
  TARGET_LOCALES,
  type TargetLocale,
} from "@/components/selection-toolbar/selection-toolbar-actions"
import { useMessageSelectionActions } from "@/hooks/chat/use-message-selection-actions"
import { createResourceWorkbenchSession } from "@/lib/db/resource-workbench-sessions"
import {
  isDeliberateSelection,
  quoteSelection,
  selectionTitleFor,
} from "@/lib/chat/selection/selection-text"
import type { SelectionAction } from "@/lib/chat/selection/run-selection-action"
import { selectionPositionIn } from "@/lib/chat/selection/selection-context"
import { getContextResourceKey } from "@cognia/plugin-contract/types/context-workbench"
import { useArtifactDockLayoutStore } from "@/stores/artifact/artifact-dock-layout-store"
import { useChatStore } from "@/stores/chat/chat-store"
import { useComposerIntentStore } from "@/stores/chat/composer-intent-store"
import { useContextWorkbenchStore } from "@/stores/context-workbench/context-workbench-store"

const log = createLogger("chat-selection")

/** A viewport rectangle, detached from the DOM that produced it. */
export interface SelectionRect {
  left: number
  top: number
  right: number
  bottom: number
}

export interface SelectionAnchor {
  text: string
  /** The selection's last line box when it was made — the fallback placement. */
  rect: SelectionRect
  /** Every message the selection touches, in transcript order. */
  messageIds: string[]
  /** True while any touched message row is still streaming and not yet settled in storage. */
  streaming: boolean
  /** The live range, so a popover follows the text as the transcript scrolls. */
  range: Range | null
}

function rectOf(range: Range): SelectionRect | null {
  // Geometry is for placement only, and it is the one part of this a non-browser
  // DOM may not implement (jsdom has no `Range.getClientRects`). Throwing here
  // would abort a `selectionchange` listener over a button position.
  if (typeof range.getClientRects !== "function") return null
  const last = Array.from(range.getClientRects()).at(-1)
  if (!last || (last.width === 0 && last.height === 0)) return null
  return { left: last.left, top: last.top, right: last.right, bottom: last.bottom }
}

/** The rows a range touches, in document order, each once. */
export function messageRowsInRange(container: HTMLElement, range: Range): HTMLElement[] {
  const rows = Array.from(container.querySelectorAll<HTMLElement>("[data-msg-id]"))
  const touched =
    typeof range.intersectsNode === "function"
      ? rows.filter((row) => range.intersectsNode(row))
      : rows.filter((row) => row.contains(range.startContainer) || row.contains(range.endContainer))
  // A row nested inside another row (a live tail inside its wrapper) is the same
  // message; keep the outermost. In document order a row's descendants follow it
  // directly, so the last row kept is the only one that can contain the next.
  const outermost: HTMLElement[] = []
  for (const row of touched) {
    if (!outermost.at(-1)?.contains(row)) outermost.push(row)
  }
  return outermost
}

/** Whether two selections cover the same place, not merely the same words. */
function samePlace(a: SelectionAnchor, b: SelectionAnchor): boolean {
  if (!a.range || !b.range) return a === b
  return (
    a.range.startContainer === b.range.startContainer &&
    a.range.startOffset === b.range.startOffset &&
    a.range.endContainer === b.range.endContainer &&
    a.range.endOffset === b.range.endOffset
  )
}

/**
 * Track the current selection within `containerRef`.
 *
 * Null unless the selection is non-empty, long enough to be deliberate, and
 * entirely inside the transcript — a selection that starts in a message and
 * ends in the composer is not about a message.
 */
export function useTranscriptSelection(
  containerRef: React.RefObject<HTMLElement | null>
): SelectionAnchor | null {
  const [anchor, setAnchor] = useState<SelectionAnchor | null>(null)

  useEffect(() => {
    let observedContainer: HTMLElement | null = null
    const observer =
      typeof MutationObserver !== "undefined" ? new MutationObserver(() => read()) : null
    const syncObserver = (container: HTMLElement | null) => {
      if (!observer || container === observedContainer) return
      observer.disconnect()
      observedContainer = container
      if (container) {
        observer.observe(container, {
          subtree: true,
          attributes: true,
          attributeFilter: ["data-msg-streaming"],
        })
      }
    }

    const read = () => {
      const container = containerRef.current
      syncObserver(container)
      const selection = window.getSelection()
      if (!container || !selection || selection.rangeCount === 0 || selection.isCollapsed) {
        setAnchor(null)
        return
      }
      const range = selection.getRangeAt(0)
      if (!container.contains(range.commonAncestorContainer)) {
        setAnchor(null)
        return
      }
      const text = selection.toString().trim()
      if (!isDeliberateSelection(text)) {
        setAnchor(null)
        return
      }
      const rows = messageRowsInRange(container, range)
      const ids = [...new Set(rows.map((row) => row.dataset.msgId!).filter(Boolean))]
      const streaming = rows.some((row) => row.dataset.msgStreaming === "true")
      setAnchor({
        text,
        rect: rectOf(range) ?? { left: 0, top: 0, right: 0, bottom: 0 },
        messageIds: ids,
        streaming,
        range: range.cloneRange(),
      })
    }

    // A drag reports every pointer move, and a read walks the transcript's rows.
    // The first report is read at once and the rest at most once a frame.
    let frame: number | null = null
    let changed = false
    const onFrame = () => {
      frame = null
      if (!changed) return
      changed = false
      frame = requestAnimationFrame(onFrame)
      read()
    }
    const onSelectionChange = () => {
      if (frame !== null) {
        changed = true
        return
      }
      frame = requestAnimationFrame(onFrame)
      read()
    }

    // `selectionchange` is the only event that fires for keyboard selection and
    // for a drag that ends outside the container. A MutationObserver on
    // `data-msg-streaming` (lazily rebound if `containerRef.current` attaches
    // later) re-evaluates `anchor.streaming` the moment a live tail finishes (#27).
    syncObserver(containerRef.current)
    document.addEventListener("selectionchange", onSelectionChange)
    return () => {
      document.removeEventListener("selectionchange", onSelectionChange)
      if (frame !== null) cancelAnimationFrame(frame)
      observer?.disconnect()
    }
  }, [containerRef])

  return anchor
}

/** A popper anchor that follows the live range, and holds its place once the range is gone. */
function virtualAnchorFor(anchor: SelectionAnchor) {
  let last = anchor.rect
  return {
    getBoundingClientRect: () => {
      const live = anchor.range ? rectOf(anchor.range) : null
      if (live) last = live
      const { left, top, right, bottom } = last
      return {
        x: left,
        y: top,
        left,
        top,
        right,
        bottom,
        width: right - left,
        height: bottom - top,
        toJSON: () => last,
      } as DOMRect
    },
  }
}

function mintId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `sel-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export interface MessageSelectionToolbarProps {
  /** The conversation the selection lives in: chips stage into its composer. */
  sessionId: string
  containerRef: React.RefObject<HTMLElement | null>
  /**
   * Whether "Ask in an aside" is offered. An aside cannot own an aside, so a
   * transcript that IS an aside gets every other action.
   */
  allowAside?: boolean
}

/**
 * One toolbar per conversation. A pane can show another conversation without
 * remounting the transcript around it; a selection, an answer and a chip about
 * to be staged all belong to the conversation they were made in, so they end
 * with it instead of moving to the next one.
 */
export function MessageSelectionToolbar(props: MessageSelectionToolbarProps) {
  return <SessionSelectionToolbar key={props.sessionId} {...props} />
}

function SessionSelectionToolbar({
  sessionId,
  containerRef,
  allowAside = true,
}: MessageSelectionToolbarProps) {
  const t = useTranslations("chat.selection")
  const tLanguage = useTranslations("selectionToolbar.languages")
  const anchor = useTranscriptSelection(containerRef)
  const {
    run,
    start,
    retry,
    stop,
    close,
    targetLocale,
    chooseLocale,
    languageLabel,
    referencePassage,
    referenceResult,
    referencing,
  } = useMessageSelectionActions({ sessionId })
  const [panelAnchor, setPanelAnchor] = useState<SelectionAnchor | null>(null)
  const busyRef = useRef(false)

  const onReference = useCallback(async () => {
    if (!anchor || busyRef.current) return
    busyRef.current = true
    try {
      if (await referencePassage(anchor)) window.getSelection()?.removeAllRanges()
    } finally {
      busyRef.current = false
    }
  }, [anchor, referencePassage])

  const onAsk = useCallback(async () => {
    if (!anchor || busyRef.current) return
    busyRef.current = true
    try {
      const binding: SessionSurfaceBinding = { kind: "session", sessionId }
      const aside = await createResourceWorkbenchSession(binding, selectionTitleFor(anchor.text))
      // Staged against the aside's id rather than dispatched as an event: the
      // aside's composer mounts AFTER this, and an event fired now reached no
      // one. The composer consumes a pending intent once its draft hydrates.
      useComposerIntentStore
        .getState()
        .stage(aside.id, { candidateId: mintId(), prompt: `${quoteSelection(anchor.text)}\n\n` })
      useContextWorkbenchStore
        .getState()
        .setSessionOverride(
          getContextResourceKey({ kind: "session", capabilities: ["ai"], sessionId }),
          aside.id
        )
      // The dock follows the focused conversation, so only bring it forward
      // when that is the one the selection was made in.
      if (useChatStore.getState().activeSessionId === sessionId) {
        useArtifactDockLayoutStore.getState().revealSidechat()
      }
      window.getSelection()?.removeAllRanges()
    } catch (err) {
      log.error("selection-aside-failed", { sessionId, error: String(err) })
      toast.error(t("askError"))
    } finally {
      busyRef.current = false
    }
  }, [anchor, sessionId, t])

  const onRun = useCallback(
    (action: SelectionAction, chosenLocale?: TargetLocale) => {
      if (!anchor || anchor.messageIds.length === 0 || anchor.streaming) return
      setPanelAnchor(anchor)
      const row =
        action === "explain" && anchor.range && containerRef.current
          ? messageRowsInRange(containerRef.current, anchor.range)[0]
          : undefined
      const position = row && anchor.range ? selectionPositionIn(row, anchor.range) : undefined
      start(
        action,
        { text: anchor.text, messageIds: anchor.messageIds, ...(position ? { position } : {}) },
        chosenLocale
      )
    },
    [anchor, containerRef, start]
  )

  const onReferenceResult = useCallback(
    async (text: string) => {
      if (!(await referenceResult(text))) return
      // Unless another answer opened in the meantime.
      setPanelAnchor((current) => (current === panelAnchor ? null : current))
    },
    [panelAnchor, referenceResult]
  )

  const onClosePanel = useCallback(() => {
    close()
    setPanelAnchor(null)
  }, [close])

  const panelOpen = run.status !== "idle" && panelAnchor !== null
  // The capsule steps aside while its own answer is showing for the same place;
  // a new selection brings it back, the same words elsewhere included.
  const capsuleOpen = anchor !== null && !(panelOpen && samePlace(panelAnchor, anchor))
  const capsuleVirtual = useMemo(() => (anchor ? virtualAnchorFor(anchor) : null), [anchor])
  const panelVirtual = useMemo(
    () => (panelAnchor ? virtualAnchorFor(panelAnchor) : null),
    [panelAnchor]
  )
  const canReference = Boolean(anchor && anchor.messageIds.length > 0)
  const canRunActions = Boolean(anchor && anchor.messageIds.length > 0 && !anchor.streaming)
  const actionDisabledHint = anchor?.streaming ? t("waitingForStream") : undefined

  return (
    <>
      <Popover open={capsuleOpen}>
        {capsuleVirtual ? <PopoverAnchor virtualRef={{ current: capsuleVirtual }} /> : null}
        <PopoverContent
          side="bottom"
          align="end"
          sideOffset={6}
          collisionPadding={16}
          className="w-auto max-w-[min(92vw,560px)] rounded-lg p-1"
          data-testid="message-selection-toolbar"
          // Focus stays in the transcript: moving it would not clear the
          // selection, but it would steal the keyboard from someone extending it.
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onEscapeKeyDown={() => window.getSelection()?.removeAllRanges()}
        >
          <div
            role="toolbar"
            aria-label={t("toolbarLabel")}
            className="flex flex-wrap items-center gap-0.5"
            // A mouse-down anywhere in the capsule would otherwise collapse the
            // selection before a button's click handler reads it.
            onMouseDown={(event) => event.preventDefault()}
          >
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7 gap-1.5 px-2 text-xs"
              disabled={!canReference}
              onClick={() => void onReference()}
            >
              <QuoteIcon className="size-3.5" />
              {t("reference")}
            </Button>
            {allowAside ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7 gap-1.5 px-2 text-xs"
                onClick={() => void onAsk()}
              >
                <MessagesSquareIcon className="size-3.5" />
                {t("askInAside")}
              </Button>
            ) : null}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7 gap-1.5 px-2 text-xs"
              disabled={!canRunActions}
              title={actionDisabledHint}
              onClick={() => onRun("summarize")}
            >
              <ScrollTextIcon className="size-3.5" />
              {t("summarize")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7 gap-1.5 px-2 text-xs"
              disabled={!canRunActions}
              title={actionDisabledHint}
              onClick={() => onRun("explain")}
            >
              <SparklesIcon className="size-3.5" />
              {t("explain")}
            </Button>
            <div className="flex items-center">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7 gap-1.5 rounded-e-none px-2 text-xs"
                disabled={!canRunActions}
                title={
                  actionDisabledHint ?? t("translateInto", { language: tLanguage(targetLocale) })
                }
                onClick={() => onRun("translate")}
              >
                <LanguagesIcon className="size-3.5" />
                {t("translate")}
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-7 rounded-s-none px-1"
                    disabled={!canRunActions}
                    title={actionDisabledHint}
                    aria-label={t("chooseLanguage")}
                  >
                    <ChevronDownIcon className="size-3" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  onCloseAutoFocus={(event) => event.preventDefault()}
                >
                  <DropdownMenuLabel className="text-xs">{t("chooseLanguage")}</DropdownMenuLabel>
                  <DropdownMenuRadioGroup
                    value={targetLocale}
                    onValueChange={(next) => {
                      chooseLocale(next)
                      onRun("translate", next as TargetLocale)
                    }}
                  >
                    {TARGET_LOCALES.map((tag) => (
                      <DropdownMenuRadioItem key={tag} value={tag} className="text-xs">
                        {tLanguage(tag)}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
            {anchor?.streaming ? (
              <span
                role="status"
                className="px-2 text-[11px] text-muted-foreground"
                data-testid="message-selection-streaming-wait"
              >
                {t("waitingForStream")}
              </span>
            ) : null}
          </div>
        </PopoverContent>
      </Popover>

      <Popover open={panelOpen}>
        {panelVirtual ? <PopoverAnchor virtualRef={{ current: panelVirtual }} /> : null}
        {run.status !== "idle" ? (
          <PopoverContent
            side="bottom"
            align="start"
            sideOffset={8}
            collisionPadding={16}
            className="w-auto p-3"
            onOpenAutoFocus={(event) => event.preventDefault()}
            onCloseAutoFocus={(event) => event.preventDefault()}
            // Reading an answer and then selecting more of the transcript must
            // not throw the answer away; the panel closes on Escape or its ✕.
            onInteractOutside={(event) => event.preventDefault()}
            onEscapeKeyDown={onClosePanel}
          >
            <MessageSelectionResultPanel
              run={run}
              languageLabel={languageLabel(run.request.targetLocale)}
              onStop={stop}
              onRetry={retry}
              onClose={onClosePanel}
              onReference={(text) => void onReferenceResult(text)}
              referencing={referencing}
            />
          </PopoverContent>
        ) : null}
      </Popover>
    </>
  )
}
