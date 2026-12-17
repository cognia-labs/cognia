"use client"

import { Fragment, useCallback, useLayoutEffect, useRef, type ReactNode } from "react"
import Image from "next/image"
import { useTranslations, useFormatter, useNow } from "next-intl"
import { motion, useReducedMotion } from "motion/react"
import { Suggestion } from "@/components/ai-elements/suggestion"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import {
  PluginExtensionSlot,
  usePluginSlotHasExtensions,
} from "@/components/plugins/plugin-extension-slot"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { AtSignIcon, EllipsisIcon, PlusIcon, SparklesIcon, XIcon } from "lucide-react"
import type { LucideIcon } from "lucide-react"
import { STAGGER_CHILD, STAGGER_CONTAINER } from "@/lib/ui/motion"
import { greetingSlot } from "@/lib/chat/greeting"
import { splitWelcomeStarters } from "@/lib/chat/welcome-starters"
import { cn } from "@/lib/utils"

export interface StarterSample {
  /** Stable key for React + accessible test ids. */
  key: string
  title: string
  prompt: string
  icon: LucideIcon
}

/**
 * Per-surface overrides for the empty state. When a field is omitted the
 * generic chat copy / dev-tool starters are used. The workflow-editor chat
 * tab supplies workflow-specific copy + starter cards through this.
 */
export interface EmptyStateOverride {
  /** Welcome heading (defaults to the time-of-day greeting). */
  title?: string
  subtitle?: string
  /** Replace the generic dev-tool starter cards. */
  samples?: readonly StarterSample[]
}

/** Visual density of the welcome page. */
export type WelcomeStyle = "rich" | "minimal"
/** Dismissable welcome sections (persisted in `AppSettings.welcomeHidden`). */
export type WelcomeSection = "tryPrompt"

const NO_STARTERS: readonly StarterSample[] = []

/** A group chat's @-mention examples, each addressed to a member in turn. */
const ROOM_STARTER_KEYS = ["approach", "review", "research"] as const

interface Props {
  onCreate: () => void
  /**
   * A starter was picked. The chat welcome puts it in its composer and never
   * sends (ADR-0270 §6); a surface with no composer of its own may send it.
   */
  onUseSample: (prompt: string) => void
  /**
   * Exemplar prompts from the active character (ADR-0030 `persona.exemplarPrompts`).
   * A chosen character brings its own examples, so they take the place of the
   * built-in starters (ADR-0270 §6). Hidden when empty/omitted.
   */
  characterSamples?: readonly string[]
  /**
   * Member names of the group chat this welcome starts in. The starter row
   * becomes @-mention examples addressed to them, ahead of a character's or
   * the built-in ones (ADR-0270 §6). Hidden when empty/omitted.
   */
  roomMembers?: readonly string[]
  /**
   * AI-generated starter prompts (ADR — composer assistance). Rendered as
   * quick-start chips above the character / dev-tool starters. Hidden when
   * empty/omitted; the feature is opt-out via `composerAssistance.suggestions`.
   */
  aiSamples?: readonly string[]
  /**
   * Surface-specific copy / starter overrides. Lets the workflow-editor chat
   * tab show workflow-specific heading + starter cards instead of the generic
   * dev-tool ones. Each field falls back to the generic chat copy when omitted.
   */
  override?: EmptyStateOverride
  /**
   * Suppress the built-in starters. The chat pane sets it on a welcome with no
   * composer for them to fill; every shell's welcome offers them otherwise
   * (ADR-0270 §6, §12).
   */
  hideSamples?: boolean
  /**
   * The welcome's own starters in row order (`useWelcomeStarters`): the coding
   * set where the conversation has a working directory with a shell and the
   * general set where it has none, so a host-less phone is offered a document
   * to draft, not `git diff`, with the modules' starters among them (ADR-0270
   * amendment A4). The first four go on the row, the rest behind More
   * suggestions. A surface's own `override.samples` replace them, all of them
   * on the row.
   */
  starters?: readonly StarterSample[]
  /**
   * Drop the demoted "New chat" button under the composer.
   *
   * The compact shell already reaches a new conversation three other ways (the
   * app bar's overflow menu, the quick-action grid, and simply typing into the
   * composer, which creates the session on send). A fourth control that also
   * discards the draft cost a whole row on a screen that has none to spare.
   * The execution-controls slot beside it is untouched: it is a real per-turn
   * choice with no other home on this surface.
   */
  hideCreateAction?: boolean
  /**
   * Rendered above the greeting — the mobile home injects an active-runs card +
   * search bar here. Hidden when omitted.
   */
  headerExtraSlot?: ReactNode
  /**
   * Rendered between the composer/prompts and the sample cards — the mobile
   * home injects its customizable quick-action grid here. Hidden when omitted.
   */
  quickActionsSlot?: ReactNode
  /**
   * The rich desktop welcome's Glance overview (ADR-0270 amendment A3), drawn
   * in a band under the first screen. The desktop shell renders it (the
   * Glance modules are not this kernel's to import) and the chat pane passes
   * it only in the rich style; surfaces with their own copy (the
   * workflow-editor chat tab) leave it off.
   */
  overviewSlot?: ReactNode
  /**
   * The summary after the date on the rich welcome, such as "2 things need
   * you · 1 task running" (ADR-0270 amendment A3). A part with `onSelect` is a
   * button (the desktop shell brings the overview's fleet card into view);
   * without one it is plain text. Empty or absent: no summary.
   */
  summary?: readonly WelcomeSummaryPart[]
  /**
   * Mount the `welcome.section` plugin point at the end of the rich welcome
   * (ADR-0270 amendment A5): plugins, and modules through their UI manifest's
   * `slots`, draw full-width sections there, under the Glance overview on the
   * desktop and under the Glance home on the phone. The chat pane sets it on
   * the shells' own welcome only; the minimal style never mounts the point.
   */
  pluginSection?: boolean
  /** New-chat execution controls shown beside the primary creation action. */
  executionControlsSlot?: ReactNode
  /**
   * A notice that takes the starter row (ADR-0270 amendment A2): a missing
   * model on a first run, drawn as the ways to connect, since no starter could
   * be sent anyway. Replaces every chip while present. A notice on the strip
   * is the composer's, not this component's.
   */
  startersNoticeSlot?: ReactNode
  /**
   * A live composer, rendered directly under the greeting.
   *
   * This is the welcome screen's primary affordance when present: a user can
   * type their first message without creating a session first, the way Claude
   * and Codex both open. The chat pane supplies the real `<Composer>` (not a
   * lookalike), so attachments, slash commands and `@`-mentions all work from
   * the first keystroke.
   */
  composerSlot?: ReactNode
  /**
   * Dock `composerSlot` at the bottom of the surface instead of under the
   * greeting (fullscreen variant only).
   *
   * The phone home uses this. There the composer sits where it sits in every
   * conversation, at the thumb's reach above the tab bar, so starting a chat
   * moves nothing. Centred under the greeting it landed in the top quarter of
   * a tall screen and jumped to the bottom as soon as the first turn opened
   * the conversation. The greeting and `quickActionsSlot` scroll above it on
   * their own; the composer never scrolls away.
   */
  composerDock?: boolean
  /**
   * Density — of information, not just of decoration (ADR-0270 §6).
   *
   * `"minimal"` (default) is the launcher: greeting, composer, starters.
   *
   * `"rich"` adds the ambient bloom, a display-size greeting with today's date
   * under it, and what the shell adds for it: the summary and the Glance
   * overview on the desktop (`summary`, `overviewSlot`), the Glance home on the
   * phone (`quickActionsSlot`). The chat pane passes each only in this style.
   */
  welcomeStyle?: WelcomeStyle
  /**
   * When provided, a two-state Minimal | Rich switch showing the current
   * style is drawn top right, on every shell. The chat pane wires this to
   * persist `AppSettings.welcomeStyle`.
   */
  onToggleStyle?: (next: WelcomeStyle) => void
  /** Optional display name woven into the time-of-day greeting. */
  userName?: string
  /** Persisted per-section dismissals. A truthy flag hides that section. */
  hiddenSections?: { tryPrompt?: boolean }
  /**
   * When provided, the "Try a prompt" section header shows a ✕ that calls
   * this. The chat pane persists the dismissal so the section stays hidden
   * across reloads.
   */
  onDismissSection?: (section: WelcomeSection) => void
}

/** One part of the rich welcome's summary line (`EmptyChatState.summary`). */
export interface WelcomeSummaryPart {
  id: string
  label: string
  /** Tooltip for a selectable part: what selecting it does. */
  hint?: string
  /** Makes the part a button. Receives the button, so a shell can find what is near it. */
  onSelect?: (origin: HTMLElement) => void
}

const NO_SUMMARY: readonly WelcomeSummaryPart[] = []

const HEADING_TEXT_CLASS =
  "shrink-0 text-xs font-medium uppercase tracking-wide text-muted-foreground"

/**
 * Section heading with a hairline rule and an optional dismiss (✕). The rule
 * is what separates groups now that the sections no longer sit inside cards.
 *
 * `actions` renders between the rule and the ✕ — the Glance overview hangs its
 * Customize control there so every welcome section keeps one heading
 * treatment. Exported for that reuse.
 */
export function SectionHeading({
  label,
  dismissLabel,
  onDismiss,
  actions,
}: {
  label: string
  dismissLabel?: string
  onDismiss?: () => void
  /** Trailing controls, right-aligned before the dismiss affordance. */
  actions?: ReactNode
}) {
  return (
    <div className="mb-2 flex items-center gap-3">
      <h3 className={HEADING_TEXT_CLASS}>{label}</h3>
      <span className="h-px flex-1 bg-border/60" aria-hidden />
      {actions ? <div className="flex shrink-0 items-center gap-1">{actions}</div> : null}
      {onDismiss ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          onClick={onDismiss}
          aria-label={dismissLabel}
          className="-mr-1 size-5 shrink-0 text-muted-foreground/70 hover:text-foreground"
        >
          <XIcon className="size-3.5" aria-hidden />
        </Button>
      ) : null}
    </div>
  )
}

/** Viewport top of the welcome composer (or the first screen holding it). */
function welcomeComposerTop(screen: HTMLElement | null): number | null {
  const anchor = screen?.querySelector("[data-testid=welcome-composer]") ?? screen
  return anchor ? anchor.getBoundingClientRect().top : null
}

export function EmptyChatState({
  onCreate,
  onUseSample,
  characterSamples,
  roomMembers,
  aiSamples,
  override,
  hideSamples,
  starters: welcomeStarters = NO_STARTERS,
  hideCreateAction,
  headerExtraSlot,
  quickActionsSlot,
  overviewSlot,
  summary = NO_SUMMARY,
  pluginSection = false,
  executionControlsSlot,
  startersNoticeSlot,
  composerSlot,
  composerDock,
  welcomeStyle = "minimal",
  onToggleStyle,
  userName,
  hiddenSections,
  onDismissSection,
}: Props) {
  const t = useTranslations("chat.empty")
  const format = useFormatter()
  // Anchor relative timestamps to a single render-time "now" so next-intl
  // doesn't fall back to an implicit current time (ENVIRONMENT_FALLBACK).
  const now = useNow()
  const reduce = useReducedMotion()

  const rich = welcomeStyle === "rich"

  // Rich and minimal place the first screen differently (a larger hero, the
  // optical centre over a dashboard), so switching moves the composer. Glide
  // it there instead of snapping: the composer's offset is read just before
  // the switch, and once the new layout commits the first screen plays from
  // that offset back to rest (FLIP, one compositor transform). A switch from
  // anywhere else (settings) has no "before" and simply lands.
  const firstScreenRef = useRef<HTMLDivElement>(null)
  const glideFromRef = useRef<number | null>(null)
  const toggleStyle = useCallback(
    (next: WelcomeStyle) => {
      glideFromRef.current = welcomeComposerTop(firstScreenRef.current)
      onToggleStyle?.(next)
    },
    [onToggleStyle]
  )
  useLayoutEffect(() => {
    const from = glideFromRef.current
    glideFromRef.current = null
    const screen = firstScreenRef.current
    const to = welcomeComposerTop(screen)
    if (from === null || to === null || !screen || reduce) return
    const delta = from - to
    if (Math.abs(delta) < 1 || typeof screen.animate !== "function") return
    screen.animate([{ transform: `translateY(${delta}px)` }, { transform: "translateY(0)" }], {
      duration: 240,
      easing: "cubic-bezier(.215,.61,.355,1)",
    })
    // The switch itself is the trigger; `reduce` is read, not watched.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rich])

  const charPrompts = (characterSamples ?? []).filter((p) => p.trim().length > 0)
  const aiPrompts = (aiSamples ?? []).filter((p) => p.trim().length > 0)

  // Surface-specific overrides fall back to the time-of-day greeting / generic
  // copy when omitted, so existing callers render unchanged.
  const trimmedName = userName?.trim()
  const baseGreeting = t(`greeting.${greetingSlot(now)}`)
  const greeting = trimmedName
    ? t("greeting.named", { greeting: baseGreeting, name: trimmedName })
    : baseGreeting
  const heading = override?.title ?? greeting
  // The row follows the context (ADR-0270 §6): a group chat's @-examples, else
  // the chosen character's own examples, else the built-in set for this
  // workspace — coding with a working directory, general without one.
  const roomNames = (roomMembers ?? []).map((n) => n.trim()).filter((n) => n.length > 0)
  const roomPrompts =
    roomNames.length > 0
      ? ROOM_STARTER_KEYS.map((key, i) =>
          t(`roomSamples.${key}`, { name: roomNames[i % roomNames.length] })
        )
      : []
  const contextPrompts = roomPrompts.length > 0 ? roomPrompts : charPrompts
  // The welcome's own starters, the modules' among them (ADR-0270 amendment
  // A4): the first four on the row, the rest behind More suggestions. A
  // surface's own `override.samples` all go on the row.
  const {
    shown: starters,
    more: moreStarters,
  }: {
    shown: readonly StarterSample[]
    more: readonly StarterSample[]
  } = override?.samples
    ? { shown: override.samples, more: [] }
    : splitWelcomeStarters(welcomeStarters)
  const showStarters =
    contextPrompts.length === 0 && !hideSamples && !hiddenSections?.tryPrompt && starters.length > 0
  // A pick from More suggestions fills the composer once the menu has closed:
  // until then its focus trap would pull the focus back from the composer,
  // and closing would hand it to the chip.
  const pickedMoreRef = useRef<string | null>(null)

  // Where the "New chat" action lives. A live composer already creates the
  // conversation on first send — a second, louder button for the same outcome
  // is redundant (and throws away a draft). It stays the primary action only
  // on surfaces that render no composer at all; an existing empty conversation
  // (its own composer below) passes `hideCreateAction`.
  const showHeroAction = !composerSlot && !hideCreateAction

  // The centered welcome (ADR-0270 §6): greeting, one big composer, one wrap
  // of prompt chips. Every section below the composer is compressed so the
  // box is the only thing competing for the eye; the Glance overview (rich)
  // sits in a band below the fold, peeking in at the bottom of the first
  // screen. An existing empty conversation draws this same layout with no
  // composer of its own (its conversation composer sits below).
  const showChips = aiPrompts.length > 0 || contextPrompts.length > 0 || showStarters
  // The plugin point closes the rich welcome (ADR-0270 amendment A5). It is
  // mounted whenever it is on, even empty: a plugin that activates on
  // `onView:welcome.section` is only woken by the mount. It joins the
  // dashboard band once something fills it, so an empty point never moves
  // the first screen.
  const sectionOn = rich && pluginSection
  const sectionFilled = usePluginSlotHasExtensions("welcome.section")
  const section = sectionOn ? (
    <PluginExtensionSlot point="welcome.section" className="flex w-full flex-col gap-8" />
  ) : null
  const dashboard = Boolean(overviewSlot) || (sectionOn && sectionFilled)
  // Docked, the composer leaves the column (see `composerDock`): the rest
  // sits on 1:2 spacers, a third of the way down the space above the box,
  // and collapses to the top once the modules outgrow it.
  const docked = Boolean(composerDock && composerSlot)
  const scroller = (
    <div
      className={cn(
        "@container relative flex flex-1 flex-col overflow-x-hidden overflow-y-auto",
        docked && "min-h-0 overscroll-contain"
      )}
      data-testid={docked ? "welcome-body" : undefined}
    >
      {/* Minimal | Rich, showing the current style. Each half reaches the
        44px touch floor under a coarse pointer. */}
      {onToggleStyle ? (
        <div className="absolute right-3 top-3 z-20 sm:right-5 sm:top-5">
          <ToggleGroup
            type="single"
            size="sm"
            value={welcomeStyle}
            onValueChange={(value) => {
              if ((value === "minimal" || value === "rich") && value !== welcomeStyle) {
                toggleStyle(value)
              }
            }}
            aria-label={t("style.toggleLabel")}
            data-testid="welcome-style-switch"
            className="text-muted-foreground"
          >
            <ToggleGroupItem
              value="minimal"
              className="h-7 px-2 text-xs pointer-coarse:h-11 pointer-coarse:px-3"
              data-testid="welcome-style-minimal"
            >
              {t("style.minimal")}
            </ToggleGroupItem>
            <ToggleGroupItem
              value="rich"
              className="h-7 px-2 text-xs pointer-coarse:h-11 pointer-coarse:px-3"
              data-testid="welcome-style-rich"
            >
              {t("style.rich")}
            </ToggleGroupItem>
          </ToggleGroup>
        </div>
      ) : null}

      {headerExtraSlot}

      {/* First screen: hero, composer and chips. With a dashboard below,
          the band follows the chips directly and the first screen sits on
          2:3 spacers, the optical centre, collapsing to the top once the
          page outgrows the pane. Stretching the first screen to the
          viewport instead left a screen-tall gap under the chips and pushed
          the band out of sight. With nothing below, the first screen fills
          the pane and its own equal spacers simply centre the column.

          The band rides INSIDE the lower spacer rather than between the
          first screen and it. Centring the whole stack made the composer's
          position depend on the band's height, and that height changes
          after the first frame (the overview paints its loading state, then
          its data; recents arrive late): the composer jumped ~20px
          every time Rich was switched on. Now the band only moves the
          composer once it is taller than the lower spacer's share. */}
      {dashboard ? (
        <div aria-hidden className={cn("min-h-0", docked ? "flex-[1_1_0%]" : "flex-[2_1_0%]")} />
      ) : null}
      <div
        className={cn("relative flex w-full shrink-0 flex-col", dashboard ? null : "flex-1")}
        ref={firstScreenRef}
        data-testid="welcome-first-screen"
      >
        {/* Ambient bloom — texture only, carries no information. Rich style
            only; minimal keeps the same layout with no decorative media.
            Centred behind the composer so the glow pulls the eye to the
            box rather than above it. */}
        {rich ? (
          <div
            aria-hidden
            data-testid="welcome-bloom"
            data-ambient-glow
            className="pointer-events-none absolute left-1/2 top-[48%] size-[34rem] -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary/[0.03] blur-3xl"
          />
        ) : null}
        <div
          aria-hidden
          className={cn("min-h-6", dashboard ? null : docked ? "flex-[1_1_0%]" : "flex-1")}
        />

        <motion.div
          className="relative z-10 mx-auto flex w-full max-w-[46rem] flex-col items-center gap-6 px-4 py-4"
          initial={reduce ? false : "initial"}
          animate="animate"
          variants={STAGGER_CONTAINER}
        >
          <motion.div
            className="flex flex-col items-center gap-6"
            variants={STAGGER_CHILD}
            data-testid="welcome-hero"
          >
            <div className="flex items-center gap-2.5">
              <Image
                src="/icons/icon-512.png"
                alt=""
                width={28}
                height={28}
                className="size-7 rounded-lg"
              />
              <span className="text-xs font-medium uppercase tracking-[0.18em] text-muted-foreground">
                {t("brandAlt")}
              </span>
            </div>
            {/* One line, one job: the greeting IS the headline. No generic
              subtitle — the composer's typewriter hints do that work. An
              override subtitle is deliberate per-surface copy, so it still
              renders. */}
            <h2
              className={cn(
                // Medium, not semibold: at display size the greeting carries by scale
                // and tight tracking alone; a heavy weight made it shout.
                "text-balance text-center font-medium leading-[1.06] tracking-[-0.03em]",
                rich ? "text-4xl @lg:text-5xl" : "text-2xl @lg:text-3xl"
              )}
            >
              {heading}
            </h2>
            {/* Rich only: today's date under the greeting — a fact the page
              can state that the composer's hints cannot, formatted by the
              locale rather than spelled out in copy — then the shell's
              summary of what needs the user and what runs. */}
            {rich ? (
              <p
                className="-mt-3 flex flex-wrap items-center justify-center gap-x-1.5 text-center text-sm text-muted-foreground tabular-nums"
                data-testid="welcome-dateline"
              >
                <span data-testid="welcome-date">
                  {format.dateTime(now, { weekday: "long", month: "long", day: "numeric" })}
                </span>
                {summary.map((part) => (
                  <Fragment key={part.id}>
                    <span aria-hidden>·</span>
                    {part.onSelect ? (
                      <button
                        type="button"
                        title={part.hint}
                        onClick={(event) => part.onSelect?.(event.currentTarget)}
                        className="cursor-pointer rounded-sm text-foreground/80 underline-offset-4 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                        data-testid={`welcome-summary-${part.id}`}
                      >
                        {part.label}
                      </button>
                    ) : (
                      <span data-testid={`welcome-summary-${part.id}`}>{part.label}</span>
                    )}
                  </Fragment>
                ))}
              </p>
            ) : null}
            {override?.subtitle ? (
              <p className="-mt-3 text-center text-sm text-muted-foreground text-pretty">
                {override.subtitle}
              </p>
            ) : null}
          </motion.div>

          {/* The primary affordance: the live composer (floored at ~4 lines —
            this surface's only job is that box), or the New chat button on
            surfaces that render no composer. */}
          {!docked && (composerSlot || showHeroAction || executionControlsSlot) ? (
            <motion.div
              className="w-full [&_textarea]:min-h-24 [&_[data-testid=composer-param-preview]]:min-h-24"
              variants={STAGGER_CHILD}
              data-testid={composerSlot ? "welcome-composer" : undefined}
            >
              {composerSlot ?? (
                <div className="flex flex-wrap items-center justify-center gap-2">
                  {executionControlsSlot}
                  {showHeroAction ? (
                    <Button onClick={onCreate} className="gap-2">
                      <PlusIcon className="size-4" aria-hidden />
                      {t("newChat")}
                    </Button>
                  ) : null}
                </div>
              )}
            </motion.div>
          ) : null}

          {/* Every prompt surface compressed into one wrapped chip row: AI
            starters first, then the context's own (a group chat's
            @-examples or the character's), else the built-in set and the ✕
            that dismisses it. */}
          {startersNoticeSlot ? (
            <motion.div className="w-full" variants={STAGGER_CHILD} data-testid="welcome-notice">
              {startersNoticeSlot}
            </motion.div>
          ) : showChips ? (
            <motion.div
              className="flex flex-wrap items-center justify-center gap-1.5"
              variants={STAGGER_CHILD}
              data-testid="welcome-chips"
            >
              {aiPrompts.map((prompt, i) => (
                <Suggestion
                  key={`ai-${i}-${prompt.slice(0, 24)}`}
                  suggestion={prompt}
                  onClick={onUseSample}
                  aria-label={prompt}
                  className="max-w-[20rem] gap-2"
                >
                  <SparklesIcon className="size-3.5 shrink-0 text-primary" aria-hidden />
                  <span className="truncate">{prompt}</span>
                </Suggestion>
              ))}
              {contextPrompts.map((prompt, i) => (
                <Suggestion
                  key={`${roomPrompts.length > 0 ? "room" : "char"}-${i}-${prompt.slice(0, 24)}`}
                  suggestion={prompt}
                  onClick={onUseSample}
                  aria-label={prompt}
                  className="max-w-[20rem] gap-2"
                >
                  {roomPrompts.length > 0 ? (
                    <AtSignIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                  ) : (
                    <SparklesIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                  )}
                  <span className="truncate">{prompt}</span>
                </Suggestion>
              ))}
              {showStarters
                ? starters.map(({ key, icon: Icon, title, prompt }) => (
                    <Suggestion
                      key={key}
                      suggestion={prompt}
                      onClick={onUseSample}
                      aria-label={title}
                      className="gap-1.5 px-3 text-muted-foreground hover:text-foreground"
                    >
                      <Icon className="size-3.5 shrink-0" aria-hidden />
                      <span className="truncate">{title}</span>
                    </Suggestion>
                  ))
                : null}
              {showStarters && (moreStarters.length > 0 || onDismissSection) ? (
                <span
                  className="inline-flex shrink-0 items-center gap-1"
                  data-testid="welcome-starter-controls"
                >
                  {moreStarters.length > 0 ? (
                    <DropdownMenu>
                      {/* A glyph, like the ✕ beside it: a spelled-out chip
                        pushed itself and the ✕ onto a second line under the
                        four starters even at desktop widths. */}
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <DropdownMenuTrigger asChild>
                            <Button
                              type="button"
                              variant="outline"
                              size="icon-sm"
                              aria-label={t("moreSamples")}
                              className="cursor-pointer rounded-pill text-muted-foreground hover:text-foreground pointer-coarse:size-11"
                              data-testid="welcome-more-starters"
                            >
                              <EllipsisIcon className="size-4" aria-hidden />
                            </Button>
                          </DropdownMenuTrigger>
                        </TooltipTrigger>
                        <TooltipContent>{t("moreSamples")}</TooltipContent>
                      </Tooltip>
                      <DropdownMenuContent
                        align="center"
                        className="w-72 max-w-[calc(100vw-2rem)]"
                        onCloseAutoFocus={(event) => {
                          const picked = pickedMoreRef.current
                          if (picked === null) return
                          pickedMoreRef.current = null
                          event.preventDefault()
                          onUseSample(picked)
                        }}
                      >
                        {moreStarters.map(({ key, icon: Icon, title, prompt }) => (
                          <DropdownMenuItem
                            key={key}
                            className="items-start gap-2"
                            onSelect={() => {
                              pickedMoreRef.current = prompt
                            }}
                          >
                            <Icon className="mt-0.5 size-4 shrink-0" aria-hidden />
                            <span className="flex min-w-0 flex-col gap-0.5">
                              <span>{title}</span>
                              <span className="line-clamp-2 text-xs text-muted-foreground">
                                {prompt}
                              </span>
                            </span>
                          </DropdownMenuItem>
                        ))}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : null}
                  {onDismissSection ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      onClick={() => onDismissSection("tryPrompt")}
                      aria-label={t("dismiss")}
                      className="size-6 shrink-0 text-muted-foreground/70 hover:text-foreground pointer-coarse:size-11"
                    >
                      <XIcon className="size-3.5" aria-hidden />
                    </Button>
                  ) : null}
                </span>
              ) : null}
            </motion.div>
          ) : null}

          {quickActionsSlot ? (
            <motion.div className="w-full" variants={STAGGER_CHILD}>
              {quickActionsSlot}
            </motion.div>
          ) : null}

          {/* Execution controls park under the composer they configure — no
            "New chat" button here: the first send already creates the
            session, so a second control for the same outcome is redundant
            and discards the draft. */}
          {composerSlot && executionControlsSlot && !docked ? (
            <motion.div
              className="flex w-full flex-wrap items-center justify-center gap-2"
              variants={STAGGER_CHILD}
              data-testid="welcome-actions"
            >
              {executionControlsSlot}
            </motion.div>
          ) : null}
        </motion.div>
        <div
          aria-hidden
          className={cn("min-h-6", dashboard ? null : docked ? "flex-[2_1_0%]" : "flex-1")}
        />
      </div>

      {/* The dashboard band: the Glance overview, then the plugins'
          sections. One width and one left edge, the composer's, so the page
          hangs on a single axis. Keeping the wrapper at a fixed tree position
          whenever `sectionOn` is true lets an empty `welcome.section` wake
          `onView:` plugins with zero layout footprint (`contents`) and avoids
          unmounting/remounting the slot once an extension appears. */}
      {dashboard || sectionOn ? (
        // `flex-[3_1_0%]` (desktop 2:3) or `flex-[2_1_0%]` (docked 1:2) with
        // default `min-height: auto` takes the lower share without shrinking
        // below the band's content.
        <div
          className={
            dashboard ? cn("flex flex-col", docked ? "flex-[2_1_0%]" : "flex-[3_1_0%]") : "contents"
          }
          data-testid={dashboard ? "welcome-lower" : undefined}
        >
          <div
            className={
              dashboard
                ? "relative z-10 mx-auto flex w-full max-w-[46rem] shrink-0 flex-col gap-8 px-4 pb-10"
                : "contents"
            }
            data-testid={dashboard ? "welcome-dashboard" : undefined}
          >
            {overviewSlot ? (
              <div className="w-full" data-testid="welcome-overview-slot">
                {overviewSlot}
              </div>
            ) : null}
            {section}
          </div>
        </div>
      ) : null}
    </div>
  )
  if (!docked) return scroller
  return (
    <div className="relative flex min-h-0 flex-1 flex-col" data-testid="welcome-docked">
      {scroller}
      {/* The execution picker rides the composer's top edge: it configures
          the turn this box sends, so it stays with the box rather than
          scrolling away with the greeting. */}
      {executionControlsSlot ? (
        <div
          className="mx-auto flex w-full max-w-[46rem] shrink-0 flex-wrap items-center justify-center gap-2 px-4 pt-2"
          data-testid="welcome-actions"
        >
          {executionControlsSlot}
        </div>
      ) : null}
      <div className="w-full shrink-0" data-testid="welcome-composer">
        {composerSlot}
      </div>
    </div>
  )
}
