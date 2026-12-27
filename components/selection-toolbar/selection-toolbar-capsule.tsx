"use client"

/**
 * The visible pill and its menus. Purely presentational:
 * `SelectionToolbarView` owns what is on offer and what happens.
 *
 * Icons first, because the toolbar appears over the user's own text and six
 * labelled buttons covered three times the area. Hovering expands the one
 * button under the pointer. The window is sized once for the widest of those
 * states (see `useSelectionToolbarGeometry`), so that costs no resize.
 *
 * Tint, radius and elevation come from `selection-surface.tsx`, so the pill and
 * its menus stay one object over a moving desktop.
 */

import { useEffect, useRef, useState } from "react"
import { AnimatePresence, motion, useIsPresent } from "motion/react"
import { useFormatter, useTranslations } from "next-intl"
import {
  ArrowLeftIcon,
  CheckIcon,
  ChevronDownIcon,
  ClipboardIcon,
  InfoIcon,
  Loader2Icon,
  ScanTextIcon,
  TriangleAlertIcon,
} from "lucide-react"

import { Surface } from "@/components/surface/surface"
import { formatKeybinding } from "@/lib/shortcuts/utils"
import type { ExternalSelectionCandidate } from "@/lib/tauri/selection-toolbar"
import { MOBILE_DURATION, MOBILE_EASE, MOBILE_SPRING } from "@/lib/ui/motion"
import { cn } from "@/lib/utils"
import {
  MORE_ACTION_ID,
  type SelectionActionDescriptor,
  type TargetLocale,
} from "./selection-toolbar-actions"
import {
  moveRovingFocus,
  SELECTION_ELEVATION,
  SELECTION_GLASS,
  SELECTION_GLASS_TINT,
  SelectionDivider,
  SelectionListItem,
  SelectionListPanel,
} from "./selection-surface"
import type { SelectionToolbarGeometryHandles } from "./use-selection-toolbar-geometry"
import type { SelectionToolbarPhase } from "./use-selection-toolbar-requests"

/** Shared id for the hover highlight that slides between buttons. */
const HIGHLIGHT_LAYOUT_ID = "selection-toolbar-highlight"
const WAVEFORM_BARS = [0.35, 0.7, 1, 0.55, 0.85, 0.4] as const
/** Enough recognised or copied text to tell whether it is the right one. */
const SOURCE_EXCERPT_CHARS = 80

/** The open menu: everything without a button, or the choices of one action. */
export interface SelectionToolbarMenu {
  parentId: string | null
  /** The choices were opened from the list of everything, so Back returns there. */
  nested: boolean
}

export interface SelectionToolbarCapsuleProps {
  geometry: SelectionToolbarGeometryHandles
  source: Pick<ExternalSelectionCandidate, "origin" | "text" | "truncated">
  /** The buttons, More included when there is anything in it. */
  actions: readonly SelectionActionDescriptor[]
  overflowActions?: readonly SelectionActionDescriptor[]
  /** Where an action leads, in a sentence. */
  describe: (action: SelectionActionDescriptor) => string
  phase: SelectionToolbarPhase
  menu: SelectionToolbarMenu | null
  onMenuChange: (menu: SelectionToolbarMenu | null) => void
  hovered: string | null
  onHoverChange: (id: string | null) => void
  onAction: (id: string) => void
  onCancel: () => void
  onRetry: () => void
  onOpenMemory: () => void
  onStopSpeech: () => void
  chords: Record<string, string>
  isMac: boolean
  targetLocale: TargetLocale
  /** The user summoned the toolbar to work it from the keyboard. */
  keyboard?: boolean
  reduceMotion: boolean
}

/**
 * Which band of the row an action belongs to: the stable ones the user has
 * habits on, those this selection called for, a plugin's, and the handle that
 * opens the rest. Same-size icons need a mark between them, or a contextual
 * action looks like a button that moved.
 */
function bandOf(action: SelectionActionDescriptor): string {
  if (action.isMore) return "more"
  if (action.attribution) return "plugin"
  return action.requires ? "contextual" : "generic"
}

/** True when a hairline belongs before `actions[index]`. */
function startsBand(actions: readonly SelectionActionDescriptor[], index: number): boolean {
  return index > 0 && bandOf(actions[index]) !== bandOf(actions[index - 1])
}

const languageMenuKey = (id: string) => `${id}:languages`

const CAPSULE_CLASS = "pointer-events-auto flex items-center gap-0.5 p-1"
const BAR_BUTTON_CLASS =
  "h-7 shrink-0 rounded-pill px-2 text-xs font-medium text-foreground outline-none transition-colors hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50"

export function SelectionToolbarCapsule({
  geometry,
  source,
  actions,
  overflowActions = [],
  describe,
  phase,
  menu,
  onMenuChange,
  hovered,
  onHoverChange,
  onAction,
  onCancel,
  onRetry,
  onOpenMemory,
  onStopSpeech,
  chords,
  isMac,
  targetLocale,
  keyboard = false,
  reduceMotion,
}: SelectionToolbarCapsuleProps) {
  const t = useTranslations("selectionToolbar")
  const isPresent = useIsPresent()
  const { shellRef, capsuleRef, panelRef, ghostRef, placement } = geometry

  const enter = reduceMotion
    ? { opacity: 1, scale: 1, y: 0 }
    : { opacity: 0, scale: 0.9, y: placement === "above" ? 8 : -8 }
  const exit = reduceMotion
    ? { opacity: 0 }
    : { opacity: 0, scale: 0.96, y: placement === "above" ? 4 : -4 }

  const labelOf = (action: SelectionActionDescriptor) =>
    action.label ?? (action.labelKey ? t(action.labelKey) : action.id)
  const chordOf = (action: SelectionActionDescriptor) =>
    action.shortcutId ? chords[action.shortcutId] : action.accelerator
  const localeLabel = t(`languages.${targetLocale}`)
  const all = [...actions, ...overflowActions]
  const progressOf = (id: string, slow: boolean): string => {
    const action = all.find(
      (entry) => entry.id === id || entry.children?.some((child) => child.id === id)
    )
    if (!action) return t("pending.unnamed")
    return t(slow ? "pending.slow" : "pending.running", { name: labelOf(action) })
  }

  const showsRow =
    phase.kind === "idle" || phase.kind === "ok" || (phase.kind === "pending" && !phase.waiting)
  const menuPanel =
    menu && showsRow ? (
      <ActionMenu
        containerRef={panelRef}
        placement={placement}
        menu={menu}
        onMenuChange={onMenuChange}
        actions={overflowActions}
        parent={all.find((action) => action.id === menu.parentId)}
        label={labelOf}
        describe={describe}
        chordOf={chordOf}
        isMac={isMac}
        onAction={(id) => {
          onMenuChange(null)
          onAction(id)
        }}
        reduceMotion={reduceMotion}
      />
    ) : null

  return (
    <>
      <RowGhost
        ref={isPresent ? ghostRef : undefined}
        actions={actions}
        // Where the row will come to rest, not where its animation is.
        current={showsRow ? (hovered ?? "") : null}
        source={source}
        label={labelOf}
        chordOf={chordOf}
        isMac={isMac}
        localeLabel={localeLabel}
      />

      <div
        ref={isPresent ? shellRef : undefined}
        className={cn(
          // The window follows this size, so the window must never shape it.
          "flex w-max shrink-0 flex-col items-center gap-1.5",
          !isPresent && "absolute",
          placement === "above" ? "justify-end" : "justify-start"
        )}
      >
        {placement === "above" ? menuPanel : null}
        {/* Measure the layout box, not the animated scale/translation. */}
        <div ref={isPresent ? capsuleRef : undefined}>
          <Surface asChild layer="overlay" radius="pill" elevation={SELECTION_ELEVATION}>
            <motion.div
              layout={!reduceMotion}
              initial={enter}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={exit}
              // Spring in, tween out. The entrance grows out of the selection
              // and reads as physical. The exit cannot have a spring's tail:
              // Rust only holds the window for EXIT_ANIMATION_MS.
              transition={
                reduceMotion
                  ? { duration: 0 }
                  : { ...MOBILE_SPRING, opacity: { duration: MOBILE_DURATION.fast } }
              }
              style={{
                ...SELECTION_GLASS_TINT,
                transformOrigin: placement === "above" ? "bottom center" : "top center",
              }}
              className={cn(CAPSULE_CLASS, SELECTION_GLASS)}
              data-testid="selection-toolbar-capsule"
              data-placement={placement}
            >
              <AnimatePresence mode="popLayout" initial={false}>
                {showsRow ? (
                  <ActionRow
                    key="actions"
                    actions={actions}
                    source={source}
                    label={labelOf}
                    describe={describe}
                    chordOf={chordOf}
                    isMac={isMac}
                    localeLabel={localeLabel}
                    phase={phase}
                    menu={menu}
                    onMenuChange={onMenuChange}
                    hovered={hovered}
                    onHoverChange={onHoverChange}
                    onAction={onAction}
                    keyboard={keyboard}
                    reduceMotion={reduceMotion}
                  />
                ) : phase.kind === "speaking" ? (
                  <SpeechBar
                    key="speech"
                    progress={phase.progress}
                    onStop={onStopSpeech}
                    label={t("stopSpeaking")}
                    keyboard={keyboard}
                    reduceMotion={reduceMotion}
                  />
                ) : phase.kind === "pending" ? (
                  <MessageBar
                    key="pending"
                    tone="pending"
                    message={progressOf(phase.action, phase.slow)}
                    action={
                      phase.committed ? undefined : { label: t("pending.cancel"), run: onCancel }
                    }
                    keyboard={keyboard}
                    reduceMotion={reduceMotion}
                  />
                ) : phase.kind === "error" ? (
                  <MessageBar
                    key="error"
                    tone="error"
                    message={phase.reason}
                    action={phase.retry ? { label: t("retry"), run: onRetry } : undefined}
                    keyboard={keyboard}
                    reduceMotion={reduceMotion}
                  />
                ) : (
                  <MessageBar
                    key="status"
                    tone="status"
                    message={phase.message}
                    action={
                      phase.memory ? { label: t("viewMemory"), run: onOpenMemory } : undefined
                    }
                    keyboard={keyboard}
                    reduceMotion={reduceMotion}
                  />
                )}
              </AnimatePresence>
            </motion.div>
          </Surface>
        </div>
        {placement === "below" ? menuPanel : null}
      </div>
    </>
  )
}

/**
 * What the text is, where that is in doubt. Recognised text can be wrong and
 * the clipboard can hold something else than the user thinks, so both show
 * what an action is about to use before one runs.
 */
function SourceBadge({ source }: { source: SelectionToolbarCapsuleProps["source"] }) {
  const t = useTranslations("selectionToolbar")
  if (source.origin === "accessibility") return null
  const Icon = source.origin === "ocr" ? ScanTextIcon : ClipboardIcon
  const excerpt = source.text
    .slice(0, SOURCE_EXCERPT_CHARS * 2)
    .replace(/\s+/g, " ")
    .trim()
  return (
    <span
      className="mr-0.5 flex h-6 max-w-52 shrink-0 items-center gap-1 rounded-pill bg-muted px-2 text-[10px] text-muted-foreground"
      title={t(`result.sourceWarning.${source.origin}`)}
    >
      <Icon className="size-3 shrink-0" />
      <span className="shrink-0 font-medium">{t(`origins.${source.origin}`)}</span>
      <span className="truncate">{excerpt.slice(0, SOURCE_EXCERPT_CHARS)}</span>
    </span>
  )
}

function TruncatedBadge({ source }: { source: SelectionToolbarCapsuleProps["source"] }) {
  const t = useTranslations("selectionToolbar")
  if (!source.truncated) return null
  return (
    <span
      className="ml-0.5 shrink-0 rounded-pill bg-warning/15 px-1.5 py-0.5 text-[10px] font-medium text-warning-ink"
      title={t("truncatedHint")}
    >
      {t("truncated")}
    </span>
  )
}

interface RowLabels {
  label: (action: SelectionActionDescriptor) => string
  chordOf: (action: SelectionActionDescriptor) => string | undefined
  isMac: boolean
  localeLabel: string
}

/**
 * Off-screen copy of every state hovering can put the row in: nothing expanded,
 * then each action in turn. The container is as wide as the widest, which is
 * the width the window is given, and the row for `current` is where the visible
 * one will come to rest. Everything the real row draws has to be here too, or
 * the window clips it.
 */
function RowGhost({
  ref,
  actions,
  current,
  source,
  label,
  chordOf,
  isMac,
  localeLabel,
}: RowLabels & {
  ref?: React.RefObject<HTMLDivElement | null>
  actions: readonly SelectionActionDescriptor[]
  /** The expanded action, "" for none, or null while the row is not shown. */
  current: string | null
  source: SelectionToolbarCapsuleProps["source"]
}) {
  return (
    <div
      ref={ref}
      aria-hidden
      className="pointer-events-none fixed -top-[9999px] left-0 flex w-max flex-col items-start"
    >
      {["", ...actions.map((action) => action.id)].map((expandedId) => (
        <div
          key={expandedId}
          data-ghost-row={expandedId}
          data-ghost-current={expandedId === current ? "" : undefined}
          className="flex w-max items-center gap-0.5 border border-transparent p-1"
        >
          <SourceBadge source={source} />
          {actions.map((action, index) => (
            <Band key={action.id}>
              {startsBand(actions, index) ? <SelectionDivider /> : null}
              <span className="flex items-center">
                <span
                  className={cn(
                    "flex h-8 items-center gap-1.5 px-2 text-xs font-medium",
                    action.hasLocalePicker && "pr-1"
                  )}
                >
                  <action.icon className="size-4" />
                  {action.id === expandedId ? (
                    <ExpandedLabel
                      action={action}
                      label={label(action)}
                      chord={chordOf(action)}
                      isMac={isMac}
                      localeLabel={localeLabel}
                    />
                  ) : null}
                </span>
                {action.hasLocalePicker ? <span className="w-5" /> : null}
              </span>
            </Band>
          ))}
          <TruncatedBadge source={source} />
        </div>
      ))}
    </div>
  )
}

function ExpandedLabel({
  action,
  label,
  chord,
  isMac,
  localeLabel,
}: {
  action: SelectionActionDescriptor
  label: string
  chord: string | undefined
  isMac: boolean
  localeLabel: string
}) {
  return (
    <span className="flex items-center gap-1.5 whitespace-nowrap">
      <span>{label}</span>
      {action.hasLocalePicker ? (
        <span className="text-muted-foreground">· {localeLabel}</span>
      ) : null}
      {chord ? (
        <kbd className="rounded-control bg-foreground/10 px-1 py-px font-mono text-[10px] leading-none text-muted-foreground">
          {formatKeybinding(chord, isMac, "global")}
        </kbd>
      ) : null}
    </span>
  )
}

/**
 * A keyed pair of siblings: an optional band divider and the button after it.
 *
 * `motion` reads its children to drive layout animation, and a fragment is
 * transparent to that, so the two stay independently animated boxes.
 */
function Band({ children }: { children: React.ReactNode }) {
  return <>{children}</>
}

/**
 * The row of buttons. One of them can be tabbed to and the arrows move between
 * them, so a user who summoned the toolbar by keyboard never needs the pointer.
 */
function ActionRow({
  ref,
  actions,
  source,
  describe,
  phase,
  menu,
  onMenuChange,
  hovered,
  onHoverChange,
  onAction,
  keyboard,
  reduceMotion,
  ...labels
}: RowLabels &
  Pick<
    SelectionToolbarCapsuleProps,
    | "actions"
    | "source"
    | "describe"
    | "phase"
    | "menu"
    | "onMenuChange"
    | "hovered"
    | "onHoverChange"
    | "onAction"
    | "reduceMotion"
  > & {
    /** Given by `AnimatePresence`, which takes the row out of the layout as it leaves. */
    ref?: React.Ref<HTMLDivElement>
    keyboard: boolean
  }) {
  const t = useTranslations("selectionToolbar")
  const [stop, setStop] = useState<string | null>(null)
  const rowRef = useRef<HTMLDivElement | null>(null)
  const keys = actions.flatMap((action) =>
    action.hasLocalePicker ? [action.id, languageMenuKey(action.id)] : [action.id]
  )
  const tabStop = stop && keys.includes(stop) ? stop : keys[0]

  // Take the focus when the keyboard has it to give, and take it back from a
  // menu that closed, which returns it to the button the menu came from.
  const hadMenu = useRef(false)
  const idle = phase.kind === "idle"
  useEffect(() => {
    if (idle && !menu && (keyboard || hadMenu.current)) {
      rowRef.current
        ?.querySelector<HTMLElement>(`[data-toolbar-item="${CSS.escape(tabStop)}"]`)
        ?.focus()
    }
    hadMenu.current = menu !== null
  }, [idle, keyboard, menu, tabStop])

  return (
    <motion.div
      ref={ref}
      layout={!reduceMotion}
      initial={reduceMotion ? false : { opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={reduceMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96 }}
      transition={{ duration: reduceMotion ? 0 : MOBILE_DURATION.fast }}
    >
      <div
        ref={rowRef}
        role="toolbar"
        aria-orientation="horizontal"
        aria-label={t("title")}
        className="flex items-center gap-0.5"
        // Only leaving the row collapses a label. Every width change moves the
        // buttons beside it, and the language arrow is narrower than that move:
        // collapsing in the gap between two buttons, or expanding for the arrow
        // itself, put a click aimed at it on the neighbour and ran a translation.
        onPointerLeave={() => onHoverChange(null)}
        onKeyDown={(event) =>
          void moveRovingFocus(
            event,
            Array.from(
              event.currentTarget.querySelectorAll<HTMLElement>(
                "[data-toolbar-item]:not(:disabled)"
              )
            ),
            "horizontal"
          )
        }
        onFocus={(event) => setStop(event.target.dataset.toolbarItem ?? null)}
      >
        <SourceBadge source={source} />
        {actions.map((action, index) => (
          <Band key={action.id}>
            {startsBand(actions, index) ? <SelectionDivider /> : null}
            <ActionButton
              index={index}
              action={action}
              label={labels.label(action)}
              description={action.isMore ? undefined : describe(action)}
              chord={labels.chordOf(action)}
              isMac={labels.isMac}
              localeLabel={labels.localeLabel}
              expanded={hovered === action.id}
              phase={phase}
              tabStop={tabStop}
              menu={menu}
              onMenuChange={(next, from) => {
                setStop(from)
                onMenuChange(next)
              }}
              onHoverChange={onHoverChange}
              onAction={onAction}
              reduceMotion={reduceMotion}
            />
          </Band>
        ))}
        <TruncatedBadge source={source} />
      </div>
    </motion.div>
  )
}

function ActionButton({
  index,
  action,
  label,
  description,
  chord,
  isMac,
  localeLabel,
  expanded,
  phase,
  tabStop,
  menu,
  onMenuChange,
  onHoverChange,
  onAction,
  reduceMotion,
}: {
  index: number
  action: SelectionActionDescriptor
  label: string
  description: string | undefined
  chord: string | undefined
  isMac: boolean
  localeLabel: string
  expanded: boolean
  phase: SelectionToolbarPhase
  tabStop: string
  menu: SelectionToolbarMenu | null
  onMenuChange: (menu: SelectionToolbarMenu | null, from: string) => void
  onHoverChange: (id: string | null) => void
  onAction: (id: string) => void
  reduceMotion: boolean
}) {
  const t = useTranslations("selectionToolbar")
  const pending = phase.kind === "pending"
  const acts = (id: string) => id === action.id || action.children?.some((child) => child.id === id)
  const busy = pending && acts(phase.action)
  const done = phase.kind === "ok" && acts(phase.action)
  const Icon = action.icon
  const languageKey = languageMenuKey(action.id)

  // This button's own menu, and whether it is the one that is open.
  const ownMenu: SelectionToolbarMenu | null = action.isMore
    ? { parentId: null, nested: false }
    : action.children && !action.hasLocalePicker
      ? { parentId: action.id, nested: false }
      : null
  const ownMenuOpen =
    menu !== null &&
    (action.isMore ? menu.parentId === null || menu.nested : menu.parentId === action.id)
  const languagesOpen = action.hasLocalePicker && ownMenuOpen && !menu.nested

  return (
    <motion.div
      layout={!reduceMotion}
      className="relative flex items-center"
      initial={reduceMotion ? false : { opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={
        reduceMotion
          ? { duration: 0 }
          : { duration: MOBILE_DURATION.fast, ease: MOBILE_EASE, delay: index * 0.025 }
      }
    >
      {/*
        A raw button rather than `components/ui/button`: the shared sliding
        highlight below already paints the hover state, and Button's own
        `hover:bg-accent` would double it.
      */}
      <motion.button
        type="button"
        layout={!reduceMotion}
        data-toolbar-item={action.id}
        tabIndex={tabStop === action.id ? 0 : -1}
        aria-label={label}
        aria-description={description}
        title={description}
        aria-keyshortcuts={chord}
        aria-haspopup={ownMenu ? "menu" : undefined}
        aria-expanded={ownMenu ? ownMenuOpen : undefined}
        disabled={pending}
        onPointerEnter={() => onHoverChange(action.id)}
        whileTap={reduceMotion ? undefined : { scale: 0.96 }}
        onClick={() => {
          if (ownMenu) onMenuChange(ownMenuOpen ? null : ownMenu, action.id)
          else onAction(action.id)
        }}
        className={cn(
          "relative z-10 flex h-8 items-center gap-1.5 rounded-pill px-2 text-xs font-medium",
          "outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50",
          "disabled:pointer-events-none disabled:opacity-60",
          action.hasLocalePicker && "pr-1"
        )}
      >
        {busy ? (
          <Loader2Icon className="size-4 animate-spin" />
        ) : done ? (
          <motion.span
            initial={reduceMotion ? false : { scale: 0.6, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            transition={reduceMotion ? { duration: 0 } : MOBILE_SPRING}
            className="flex text-success"
          >
            <CheckIcon className="size-4" />
          </motion.span>
        ) : (
          <Icon className="size-4" />
        )}
        <AnimatePresence initial={false}>
          {expanded ? (
            <motion.span
              key="label"
              initial={reduceMotion ? false : { opacity: 0, width: 0 }}
              animate={{ opacity: 1, width: "auto" }}
              exit={reduceMotion ? { opacity: 0 } : { opacity: 0, width: 0 }}
              transition={
                reduceMotion
                  ? { duration: 0 }
                  : { duration: MOBILE_DURATION.fast, ease: MOBILE_EASE }
              }
              className="overflow-hidden"
            >
              <ExpandedLabel
                action={action}
                label={label}
                chord={chord}
                isMac={isMac}
                localeLabel={localeLabel}
              />
            </motion.span>
          ) : null}
        </AnimatePresence>
      </motion.button>

      {action.hasLocalePicker ? (
        <motion.button
          type="button"
          layout={!reduceMotion}
          data-toolbar-item={languageKey}
          tabIndex={tabStop === languageKey ? 0 : -1}
          aria-label={t("chooseLanguage")}
          title={t("chooseLanguage")}
          aria-haspopup="menu"
          aria-expanded={languagesOpen}
          disabled={pending}
          whileTap={reduceMotion ? undefined : { scale: 0.96 }}
          onClick={() =>
            onMenuChange(languagesOpen ? null : { parentId: action.id, nested: false }, languageKey)
          }
          className="relative z-10 flex h-8 w-5 items-center justify-center rounded-pill outline-none hover:bg-foreground/10 focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-60"
        >
          <motion.span
            animate={{ rotate: languagesOpen ? 180 : 0 }}
            transition={reduceMotion ? { duration: 0 } : MOBILE_SPRING}
            className="flex"
          >
            <ChevronDownIcon className="size-3" />
          </motion.span>
        </motion.button>
      ) : null}

      {expanded ? (
        <motion.span
          layoutId={reduceMotion ? undefined : HIGHLIGHT_LAYOUT_ID}
          transition={MOBILE_SPRING}
          className="absolute inset-0 rounded-pill bg-accent"
          aria-hidden
        />
      ) : null}
    </motion.div>
  )
}

/**
 * Everything without a button, or the choices of one action.
 *
 * Choices are a second page rather than a flyout: the window is sized from the
 * shell's box (ADR-0093), so anything beside it would be cropped.
 */
function ActionMenu({
  containerRef,
  placement,
  menu,
  onMenuChange,
  actions,
  parent,
  label,
  describe,
  chordOf,
  isMac,
  onAction,
  reduceMotion,
}: {
  containerRef: React.RefObject<HTMLElement | null>
  placement: SelectionToolbarGeometryHandles["placement"]
  menu: SelectionToolbarMenu
  onMenuChange: (menu: SelectionToolbarMenu) => void
  actions: readonly SelectionActionDescriptor[]
  parent: SelectionActionDescriptor | undefined
  label: (action: SelectionActionDescriptor) => string
  describe: (action: SelectionActionDescriptor) => string
  chordOf: (action: SelectionActionDescriptor) => string | undefined
  isMac: boolean
  onAction: (id: string) => void
  reduceMotion: boolean
}) {
  const t = useTranslations("selectionToolbar")
  /** The row to land on after coming back from its choices. */
  const [left, setLeft] = useState<string | null>(null)
  const panel = { containerRef, placement, reduceMotion }

  if (parent?.children) {
    const chosen = parent.children.findIndex((child) => child.selected)
    return (
      <SelectionListPanel
        {...panel}
        label={parent.hasLocalePicker ? t("chooseLanguage") : label(parent)}
        // Never Back: it is a way out, not what the user came for.
        focusIndex={Math.max(chosen, 0) + (menu.nested ? 1 : 0)}
        pageKey={parent.id}
        className="min-w-44"
      >
        {menu.nested ? (
          <>
            <SelectionListItem
              label={t("back")}
              icon={<ArrowLeftIcon className="size-4" />}
              onClick={() => {
                setLeft(parent.id)
                onMenuChange({ parentId: null, nested: false })
              }}
            />
            <SelectionDivider className="mx-1 my-1 h-px w-auto" />
          </>
        ) : null}
        {parent.children.map((child) => (
          <SelectionListItem
            key={child.id}
            label={child.title}
            selected={parent.hasLocalePicker ? Boolean(child.selected) : undefined}
            icon={parent.hasLocalePicker ? undefined : <parent.icon className="size-4" />}
            onClick={() => onAction(child.id)}
            trailing={child.selected ? <CheckIcon className="size-3.5 shrink-0" /> : null}
          />
        ))}
      </SelectionListPanel>
    )
  }

  return (
    <SelectionListPanel
      {...panel}
      label={t("more")}
      focusIndex={Math.max(
        actions.findIndex((action) => action.id === left),
        0
      )}
      pageKey={MORE_ACTION_ID}
      className="min-w-52 max-w-72"
    >
      {actions.map((action) => {
        const chord = chordOf(action)
        const opens = Boolean(action.children?.length)
        return (
          <SelectionListItem
            key={action.id}
            label={label(action)}
            description={describe(action)}
            icon={<action.icon className="size-4" />}
            hasMenu={opens}
            hint={
              chord ? (
                <kbd className="font-mono">{formatKeybinding(chord, isMac, "global")}</kbd>
              ) : (
                action.attribution
              )
            }
            trailing={
              opens ? <ChevronDownIcon className="size-3 -rotate-90 text-muted-foreground" /> : null
            }
            onClick={() => {
              if (opens) onMenuChange({ parentId: action.id, nested: true })
              else onAction(action.id)
            }}
          />
        )
      })}
    </SelectionListPanel>
  )
}

function SpeechBar({
  ref,
  progress,
  onStop,
  label,
  keyboard,
  reduceMotion,
}: {
  ref?: React.Ref<HTMLDivElement>
  progress?: number
  onStop: () => void
  label: string
  keyboard: boolean
  reduceMotion: boolean
}) {
  const format = useFormatter()
  return (
    <motion.div
      ref={ref}
      layout={!reduceMotion}
      initial={reduceMotion ? false : { opacity: 0, scale: 0.96 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={reduceMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96 }}
      transition={
        reduceMotion ? { duration: 0 } : { duration: MOBILE_DURATION.fast, ease: MOBILE_EASE }
      }
      className="flex items-center gap-2 px-1"
    >
      <motion.button
        type="button"
        aria-label={label}
        autoFocus={keyboard}
        whileTap={reduceMotion ? undefined : { scale: 0.96 }}
        onClick={onStop}
        className="flex size-8 items-center justify-center rounded-full transition-colors hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
      >
        {/*
          A filled `SquareIcon` reads as a solid block against the pill, too
          heavy, and closer to a record indicator than a stop button. A small
          rounded rect is the transport convention and sits with the capsule's
          own radius.
        */}
        <span className="size-3 rounded-[3px] bg-current" />
      </motion.button>
      <div
        className="flex h-8 items-end gap-0.5 pb-2"
        role="progressbar"
        aria-label={label}
        aria-valuenow={progress === undefined ? undefined : Math.round(progress * 100)}
      >
        {WAVEFORM_BARS.map((peak, index) => (
          <motion.span
            key={index}
            className="w-0.5 rounded-full bg-foreground/60"
            // Baseline 6px, not 4: at the trough of the loop the bars are the
            // only thing saying "still playing", and 4px reads as a dotted
            // line rather than as a waveform.
            initial={{ height: 6 }}
            animate={
              reduceMotion
                ? { height: 6 + peak * 6 }
                : { height: [6, 6 + peak * 11, 6], opacity: [0.55, 1, 0.55] }
            }
            transition={
              reduceMotion
                ? { duration: 0 }
                : {
                    duration: 0.9,
                    repeat: Infinity,
                    ease: "easeInOut",
                    delay: index * 0.08,
                  }
            }
          />
        ))}
      </div>
      {progress !== undefined ? (
        <span className="pr-1 font-mono text-[10px] text-muted-foreground">
          {format.number(progress, { style: "percent", maximumFractionDigits: 0 })}
        </span>
      ) : null}
    </motion.div>
  )
}

/**
 * The one shape a sentence takes inside the pill: what is running, what went
 * wrong, or how it went, with the one thing the user can do about it.
 */
function MessageBar({
  ref,
  tone,
  message,
  action,
  keyboard,
  reduceMotion,
}: {
  ref?: React.Ref<HTMLDivElement>
  tone: "pending" | "error" | "status"
  message: string
  action?: { label: string; run: () => void }
  keyboard: boolean
  reduceMotion: boolean
}) {
  const Icon = { pending: Loader2Icon, error: TriangleAlertIcon, status: InfoIcon }[tone]
  return (
    <motion.div
      ref={ref}
      layout={!reduceMotion}
      initial={reduceMotion ? false : { opacity: 0, scale: 0.96 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={reduceMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96 }}
      transition={
        reduceMotion ? { duration: 0 } : { duration: MOBILE_DURATION.fast, ease: MOBILE_EASE }
      }
      className="flex min-h-8 items-center gap-2 pl-2 pr-1"
    >
      <div
        role={tone === "error" ? "alert" : "status"}
        className={cn(
          "flex items-center gap-2 text-xs",
          tone === "error" ? "text-warning-ink" : "text-muted-foreground"
        )}
      >
        <Icon className={cn("size-4 shrink-0", tone === "pending" && "animate-spin")} />
        <span className="line-clamp-3 max-w-80">{message}</span>
      </div>
      {action ? (
        <button
          type="button"
          // Only when the user is on the keyboard already, never on appearing alone.
          autoFocus={keyboard}
          onClick={action.run}
          className={BAR_BUTTON_CLASS}
        >
          {action.label}
        </button>
      ) : null}
    </motion.div>
  )
}
