"use client"

/**
 * The unified global search / command palette (ADR-0129).
 *
 * One dialog for desktop and mobile. It owns its open state (unless a host
 * controls it), listens on the `command-palette-request` seam, registers the
 * rebindable `app.commandPalette.toggle` shortcut, and renders the engine's
 * groups with cmdk's own filtering turned off — ranking is the engine's job.
 *
 * Keyboard: ↑↓ move, ↵ open, ArrowLeft/Right on scope tabs & Alt+1…7 switch
 * scopes, Tab / Shift+Tab traverse modal controls, Backspace on an empty input
 * drops the last filter chip, Esc closes.
 *
 * Touch: the highlight never follows a finger. cmdk moves its active row on
 * every `pointermove` over an item, and a touch scroll is a stream of
 * `pointermove`s (until the browser claims the gesture with `pointercancel`),
 * so dragging the list used to drag the highlight along with it — the row
 * under the finger lit up, and the "selected" styling jumped around while the
 * user was only scrolling. Non-mouse `pointermove`s are stopped before they
 * reach the rows (see `stopTouchPointerSelection`), and while the last input
 * was a touch the active-row styling is suppressed (`data-input-mode="touch"`)
 * because nothing the user did put it there. A tap still opens exactly the
 * row tapped (cmdk's `onClick`), and arrow keys bring the highlight back.
 * `disablePointerSelection` is not used: it is one switch for the whole root,
 * and would also take mouse hover away on desktop and on hybrid touch laptops.
 */

import dynamic from "next/dynamic"
import { useLiveQuery } from "dexie-react-hooks"
import { getDb } from "@/lib/db/schema"
import { SearchIcon } from "lucide-react"
import { useTranslations } from "next-intl"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from "react"
import { Command as CommandPrimitive } from "cmdk"
import { loggers } from "@cognia/logging"

import type { ClearConversationTarget } from "@/components/chat/dialogs/clear-conversation-trigger"
import { PluginExtensionSlot } from "@/components/plugins/plugin-extension-slot"

const ClearConversationDialog = dynamic(
  () =>
    import("@/components/chat/dialogs/clear-conversation-trigger").then(
      (m) => m.ClearConversationDialog
    ),
  { ssr: false }
)
import { CommandGroup, CommandItem, CommandList, CommandSeparator } from "@/components/ui/command"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Spinner } from "@/components/ui/spinner"
import { useSessions } from "@/hooks/chat"
import { useGlobalSearch } from "@/hooks/global-search/use-global-search"
import {
  useGlobalSearchActions,
  type GlobalSearchHost,
} from "@/hooks/global-search/use-global-search-actions"
import { useGlobalSearchContext } from "@/hooks/global-search/use-global-search-context"
import { useKeyboardInsets } from "@/hooks/ui/use-keyboard-insets"
import { useCoarsePointer } from "@/hooks/ui/use-pointer"
import { usePlatform } from "@/hooks/use-platform"
import { invalidateGlobalSearchCaches } from "@/lib/global-search/cache"
import { SCOPED_GROUP_LIMIT } from "@/lib/global-search/engine"
import { removeFilterToken, setFilterToken } from "@/lib/global-search/query-parser"
import { recordRecentQuery, type RecentItem } from "@/lib/global-search/recents"
import { trackEvent } from "@/lib/telemetry/events/track-event"
import { bucketTelemetryCount } from "@/lib/telemetry/settings-metrics"
import {
  primaryScopeOf,
  type GlobalSearchGroup,
  type GlobalSearchItem,
  type GlobalSearchScope,
} from "@/lib/global-search/types"
import { cn } from "@/lib/utils"

import { GlobalSearchEmptyState } from "./global-search-empty-state"
import { GlobalSearchFilterChips } from "./global-search-filter-chips"
import { GlobalSearchFooter } from "./global-search-footer"
import { GlobalSearchResultRow } from "./global-search-result-row"
import { GlobalSearchSyntaxHelp } from "./global-search-syntax-help"
import { isReferenceable, referenceCandidateFor } from "@/lib/global-search/referenceable"
import { GlobalSearchScopeTabs, scopeForDigit } from "./global-search-scope-tabs"

const log = loggers.ui

/**
 * How the user last drove the list. `touch` suppresses the active-row styling;
 * `null` means "nothing yet", which falls back to the primary pointer type.
 */
export type GlobalSearchInputMode = "touch" | "mouse" | "keyboard"

/** Keys cmdk moves its highlight on (arrows, Home/End, and its vim chords). */
const NAVIGATION_KEYS = new Set(["ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"])
const VIM_NAVIGATION_KEYS = new Set(["n", "p", "j", "k"])

/** Whether a keydown is one cmdk treats as moving the active row. */
export function isListNavigationKey(event: {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
}): boolean {
  if (NAVIGATION_KEYS.has(event.key)) return true
  return event.ctrlKey && !event.metaKey && !event.altKey && VIM_NAVIGATION_KEYS.has(event.key)
}

/**
 * Capture-phase `pointermove` filter for the result list: a pointer that is not
 * a mouse (a finger, a pen) never reaches cmdk's per-row `onPointerMove`, so a
 * scroll gesture cannot move the highlight. React honours `stopPropagation()`
 * in the capture phase, so the row handlers below never run for it.
 */
export function stopTouchPointerSelection(event: ReactPointerEvent<HTMLElement>): void {
  if (event.pointerType !== "mouse") event.stopPropagation()
}

export interface GlobalSearchDialogContentProps {
  /** Shell-specific effects (settings routing, mobile picker / drawer). */
  host: GlobalSearchHost
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Seeded query/scope when opened via `onCommandPaletteRequest`. */
  pendingSeed?: {
    id: number
    query?: string
    scope?: GlobalSearchScope
    source: string
  } | null
  isControlled?: boolean
}

export function GlobalSearchDialogContent({
  host,
  open,
  onOpenChange,
  pendingSeed,
  isControlled = false,
}: GlobalSearchDialogContentProps) {
  const t = useTranslations("globalSearch")
  const platform = usePlatform()
  const fullScreen = platform === "mobile"
  const coarsePointer = useCoarsePointer()
  // Overlap of the soft keyboard with the layout viewport. Zero under the
  // shipped `Keyboard.resize: "native"` (the WebView itself shrinks, and with
  // it `100dvh`); non-zero only where the keyboard is drawn over the page, and
  // then the bottom padding keeps the end of the list above it.
  const { keyboardHeight } = useKeyboardInsets()
  const [lastInputMode, setLastInputMode] = useState<GlobalSearchInputMode | null>(null)
  const inputMode: GlobalSearchInputMode = lastInputMode ?? (coarsePointer ? "touch" : "mouse")

  const [rawQuery, setRawQuery] = useState("")
  const [scope, setScope] = useState<GlobalSearchScope>("all")
  const [limit, setLimit] = useState<number | undefined>(undefined)

  // `enabled: open` — this dialog is mounted unconditionally by the desktop
  // shell, and the cross-workspace live query re-reads every full session row
  // on each `sessions` write (once per persisted streaming chunk). The engine
  // below is already gated on `open`; the list feeding it has to be too.
  const {
    sessions: mainSessions,
    select,
    create,
  } = useSessions({ crossWorkspace: true, enabled: open })
  // useSessions intentionally returns main-list rows only. Read the embedded
  // candidates here, solely while discovery is open; the provider still requires
  // an eligible parent before exposing one. No sidebar/agent list is widened.
  const asideSessions = useLiveQuery(
    () => (open ? getDb().sessions.where("kind").equals("resource-workbench").toArray() : []),
    [open]
  )
  const sessions = useMemo(
    () => [...mainSessions, ...(asideSessions ?? [])],
    [mainSessions, asideSessions]
  )
  const ctx = useGlobalSearchContext({ sessions, scope })
  // Named, not just "this workspace": the point of the chip is to say WHICH
  // one, since the reason a hit is missing is that it lives in another.
  const activeWorkspaceName = ctx.workspaces.find(
    (workspace) => workspace.id === ctx.activeProjectId
  )?.name
  const { parsed, outcome, suggestions, loading, error } = useGlobalSearch({
    rawQuery,
    ctx,
    enabled: open,
    limit,
  })

  const setOpen = onOpenChange

  const reset = useCallback(() => {
    setRawQuery("")
    setScope("all")
    setLimit(undefined)
    setLastInputMode(null)
  }, [])

  const close = useCallback(() => {
    setOpen(false)
    reset()
  }, [setOpen, reset])

  // Sync query/scope/reset state from prop transitions during render (React 19
  // pattern avoiding synchronous setState inside effects).
  const [prevOpen, setPrevOpen] = useState(open)
  if (prevOpen !== open) {
    setPrevOpen(open)
    if (!open) {
      setRawQuery("")
      setScope("all")
      setLimit(undefined)
      setLastInputMode(null)
    }
  }

  const [lastSeedId, setLastSeedId] = useState(0)
  if (pendingSeed && pendingSeed.id !== lastSeedId) {
    setLastSeedId(pendingSeed.id)
    setLimit(undefined)
    if (pendingSeed.scope) setScope(pendingSeed.scope)
    if (pendingSeed.query !== undefined) setRawQuery(pendingSeed.query)
  }

  // Side effects for every open transition — both request/shortcut opens (which
  // carry a `pendingSeed`) and controlled opens such as mobile's app-bar button
  // (audit A06). Deduped per open cycle and per seed id.
  const lastTrackedSeedIdRef = useRef(0)
  const wasOpenRef = useRef(false)
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false
      return
    }
    if (pendingSeed && pendingSeed.id !== lastTrackedSeedIdRef.current) {
      lastTrackedSeedIdRef.current = pendingSeed.id
      wasOpenRef.current = true
      log.info("global-search open", {
        source: pendingSeed.source,
        seeded: Boolean(pendingSeed.query),
        scope: pendingSeed.scope,
      })
      void trackEvent("app.search.opened", {
        via: pendingSeed.source,
        scope: pendingSeed.scope ?? "all",
        // The flag only records *that* the opener seeded a query; its text
        // never leaves the renderer.
        seeded: Boolean(pendingSeed.query),
      })
      invalidateGlobalSearchCaches()
      return
    }
    if (!wasOpenRef.current) {
      wasOpenRef.current = true
      if (isControlled) invalidateGlobalSearchCaches()
      log.info("global-search open", {
        source: "button",
        seeded: false,
        scope: "all",
      })
      void trackEvent("app.search.opened", {
        via: "button",
        scope: "all",
        seeded: false,
      })
    }
  }, [isControlled, open, pendingSeed])

  const [pendingClearTarget, setPendingClearTarget] = useState<ClearConversationTarget | null>(null)
  const { runItem, runStoredAction } = useGlobalSearchActions({
    host,
    sessions,
    select,
    create,
    close,
    onRequestClearConversation: setPendingClearTarget,
  })

  const queryStartedAtRef = useRef<number | null>(null)
  const searchActivatedRef = useRef(false)
  const lastSettledQueryRef = useRef<string | null>(null)
  const lastOutcomeCountRef = useRef(0)

  // Derive empty-query state from the live `rawQuery` as well as `parsed` so
  // typing into an empty input hides & blocks empty-query suggestions/recents
  // immediately during the 150ms debounce window (U01).
  const isEmptyQuery =
    rawQuery.trim().length === 0 && parsed.text.length === 0 && parsed.tokens.length === 0
  const hasFreshResults = !isEmptyQuery && !error && !loading && outcome !== null
  const groups = useMemo(
    () => (hasFreshResults && outcome ? outcome.groups : []),
    [hasFreshResults, outcome]
  )

  const handleSelect = useCallback(
    (item: GlobalSearchItem) => {
      if (!isEmptyQuery && !hasFreshResults) return
      searchActivatedRef.current = true
      if (parsed.text) recordRecentQuery(parsed.raw)
      runItem(item)
    },
    [isEmptyQuery, hasFreshResults, parsed, runItem]
  )

  /**
   * Stage a row as context for the active conversation instead of opening it.
   *
   * Closes the dialog like a selection does — the reference is the outcome, and
   * leaving the palette open over a composer that just gained a chip hides the
   * only feedback there is.
   */
  const handleReference = useCallback(
    (item: GlobalSearchItem) => {
      if (!hasFreshResults) return
      const candidate = referenceCandidateFor(item)
      if (!candidate) return
      searchActivatedRef.current = true
      if (parsed.text) recordRecentQuery(parsed.raw)
      runItem({ ...item, action: { type: "reference-in-composer", candidate } })
    },
    [hasFreshResults, parsed, runItem]
  )

  // Track global-search settled hit buckets (including zero-results), latency,
  // and abandonment without ever recording raw query text (audit F07).
  useEffect(() => {
    if (!open) {
      if (queryStartedAtRef.current !== null && !searchActivatedRef.current) {
        void trackEvent("settings.search.abandoned", {
          surface: "global_search",
          hadHits: lastOutcomeCountRef.current > 0,
          durationMs: Math.max(0, Date.now() - queryStartedAtRef.current),
        })
      }
      queryStartedAtRef.current = null
      searchActivatedRef.current = false
      lastSettledQueryRef.current = null
      lastOutcomeCountRef.current = 0
      return
    }
    const trimmed = parsed.text.trim()
    if (!trimmed) {
      if (queryStartedAtRef.current !== null && !searchActivatedRef.current) {
        void trackEvent("settings.search.abandoned", {
          surface: "global_search",
          hadHits: lastOutcomeCountRef.current > 0,
          durationMs: Math.max(0, Date.now() - queryStartedAtRef.current),
        })
      }
      queryStartedAtRef.current = null
      searchActivatedRef.current = false
      lastSettledQueryRef.current = null
      lastOutcomeCountRef.current = 0
      return
    }
    if (queryStartedAtRef.current === null) {
      queryStartedAtRef.current = Date.now()
      searchActivatedRef.current = false
    }
    if (loading || !outcome || outcome.aborted) return
    lastOutcomeCountRef.current = outcome.totalHits
    const settledKey = `${scope}:${trimmed}:${outcome.totalHits}`
    if (lastSettledQueryRef.current === settledKey) return
    lastSettledQueryRef.current = settledKey
    void trackEvent("settings.search.completed", {
      surface: "global_search",
      hitBucket: bucketTelemetryCount(outcome.totalHits),
      durationMs: Math.max(0, Math.round(outcome.tookMs)),
    })
  }, [loading, open, outcome, parsed.text, scope])

  useEffect(
    () => () => {
      if (queryStartedAtRef.current !== null && !searchActivatedRef.current) {
        void trackEvent("settings.search.abandoned", {
          surface: "global_search",
          hadHits: lastOutcomeCountRef.current > 0,
          durationMs: Math.max(0, Date.now() - queryStartedAtRef.current),
        })
      }
    },
    []
  )

  const handleRecent = useCallback(
    (item: RecentItem) => {
      if (!isEmptyQuery) return
      log.info("global-search recent", { id: item.id })
      runStoredAction(item.action as unknown as { type: string } & Record<string, unknown>)
    },
    [isEmptyQuery, runStoredAction]
  )

  const changeScope = useCallback((next: GlobalSearchScope) => {
    setScope(next)
    setLimit(undefined)
  }, [])

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      // A soft keyboard's letters arrive as `Unidentified` / plain characters
      // and do not count; only keys that move cmdk's highlight bring it back.
      if (isListNavigationKey(event)) setLastInputMode("keyboard")
      // Tab / Shift+Tab are deliberately NOT intercepted here so keyboard users
      // can reach every control in the modal (scope tabs, syntax help, filter
      // chip remove buttons) via standard dialog focus traversal (U02).
      if (event.altKey && /^[1-9]$/.test(event.key)) {
        const next = scopeForDigit(Number(event.key))
        if (next) {
          event.preventDefault()
          changeScope(next)
        }
        return
      }
      // ⌘↵ / Ctrl+↵ references the highlighted row rather than opening it —
      // the same secondary action the row's own control performs. `cmdk` marks
      // the active row with `data-selected`, which is the only handle on it
      // from here.
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        // Always consumed, even over a row that cannot be referenced: a
        // modifier that means "reference" on some rows and "open" on others is
        // worse than one that does nothing on the rest, because the two
        // outcomes are not undoable in the same way.
        event.preventDefault()
        if (!hasFreshResults) return
        const selected = (event.currentTarget as HTMLElement).querySelector(
          '[data-testid="global-search-row"][data-selected="true"]'
        )
        const id = selected?.getAttribute("data-item-id")
        const item = groups.flatMap((group) => group.items).find((i) => i.id === id)
        if (item && isReferenceable(item)) handleReference(item)
        return
      }
      if (event.key === "Backspace" && parsed.text === "" && parsed.tokens.length > 0) {
        // Only treat Backspace as chip deletion while focused inside the search input (U02).
        if (!(event.target instanceof HTMLInputElement)) return
        const caret =
          typeof event.target.selectionStart === "number"
            ? event.target.selectionStart
            : rawQuery.length
        if (caret < rawQuery.length) return
        event.preventDefault()
        setRawQuery(removeFilterToken(rawQuery, parsed.tokens[parsed.tokens.length - 1]!))
      }
    },
    [changeScope, rawQuery, parsed.text, parsed.tokens, handleReference, groups, hasFreshResults]
  )

  const showEmpty = !isEmptyQuery && !loading && !error && hasFreshResults && groups.length === 0
  const placeholder = scope === "all" ? t("placeholder") : t(`placeholders.${scope}`)

  // Per-scope hit counts for the tab suffixes (only meaningful in *All*).
  const counts = useMemo(() => {
    if (!outcome || scope !== "all") return undefined
    const acc: Partial<Record<GlobalSearchScope, number>> = { all: outcome.totalHits }
    for (const group of outcome.groups) {
      const key = primaryScopeOf(group.kind)
      acc[key] = (acc[key] ?? 0) + group.total
      // Messages count toward the deep tab as well.
      if (group.kind === "message") acc.messages = (acc.messages ?? 0) + group.total
    }
    return acc
  }, [outcome, scope])

  const handlePointerDownCapture = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    setLastInputMode(event.pointerType === "mouse" ? "mouse" : "touch")
  }, [])

  const handleListPointerMoveCapture = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      stopTouchPointerSelection(event)
      // A mouse moving over the list after a touch or arrow keys hands the
      // highlight back to hover (hybrid touch laptops).
      if (event.pointerType === "mouse" && inputMode !== "mouse") setLastInputMode("mouse")
    },
    [inputMode]
  )

  const groupHeading = (group: GlobalSearchGroup) =>
    group.kind === "message" && scope === "chats"
      ? t("groups.messagesInChats", { query: parsed.text })
      : t(`kinds.${group.kind}`)

  return (
    <>
      <Dialog open={open} onOpenChange={(next) => (next ? setOpen(true) : close())}>
        <DialogContent
          showCloseButton={false}
          className={cn(
            "overflow-hidden p-0",
            fullScreen
              ? "top-0 left-0 h-[100dvh] max-w-none translate-x-0 translate-y-0 rounded-none border-0 pt-[env(safe-area-inset-top)]"
              : "sm:max-w-2xl"
          )}
          style={fullScreen && keyboardHeight > 0 ? { paddingBottom: keyboardHeight } : undefined}
          data-testid="global-search-dialog"
        >
          {/* Inside the content so the accessible name only exists while open. */}
          <DialogHeader className="sr-only">
            <DialogTitle>{t("title")}</DialogTitle>
            <DialogDescription>{t("description")}</DialogDescription>
          </DialogHeader>
          <CommandPrimitive
            shouldFilter={false}
            loop
            label={t("title")}
            onKeyDown={handleKeyDown}
            onPointerDownCapture={handlePointerDownCapture}
            data-slot="command"
            data-input-mode={inputMode}
            className={cn(
              "flex h-full min-h-0 w-full flex-col overflow-hidden rounded-md bg-popover text-popover-foreground [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground [&_[cmdk-group]]:px-2 [&_[cmdk-item]]:px-2 [&_[cmdk-item]_svg]:h-4 [&_[cmdk-item]_svg]:w-4",
              // Touch: the row cmdk keeps "active" was not chosen by the user, so
              // it is not painted as chosen; a press paints the row being
              // pressed instead.
              "data-[input-mode=touch]:[&_[cmdk-item][data-selected=true]]:bg-transparent data-[input-mode=touch]:[&_[cmdk-item][data-selected=true]]:text-inherit data-[input-mode=touch]:[&_[cmdk-item]:active]:bg-accent",
              fullScreen && "rounded-none"
            )}
          >
            <GlobalSearchScopeTabs value={scope} onChange={changeScope} counts={counts} />
            <div
              data-slot="command-input-wrapper"
              className="flex h-11 shrink-0 items-center gap-2 border-b pr-1.5 pl-3"
            >
              <SearchIcon className="size-4 shrink-0 opacity-50" aria-hidden />
              <CommandPrimitive.Input
                value={rawQuery}
                onValueChange={setRawQuery}
                placeholder={placeholder}
                autoFocus
                data-slot="command-input"
                data-testid="global-search-input"
                className={cn(
                  "flex h-10 w-full min-w-0 rounded-md bg-transparent py-3 text-sm outline-hidden placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50",
                  // 16px on the phone: anything smaller makes iOS zoom on focus.
                  fullScreen && "text-base"
                )}
              />
              {loading ? <Spinner className="size-4 shrink-0" aria-hidden /> : null}
              <GlobalSearchSyntaxHelp />
            </div>
            <GlobalSearchFilterChips
              tokens={parsed.tokens}
              onRemove={(token) => setRawQuery(removeFilterToken(rawQuery, token))}
              // Only for the IMPLICIT case: with an explicit `workspace:` token
              // the ordinary removable chip already says it, and two chips for
              // one filter is how a surface starts contradicting itself.
              workspaceScope={
                parsed.filters.workspace === "current" &&
                !parsed.tokens.some((token) => token.key === "workspace") &&
                activeWorkspaceName
                  ? {
                      name: activeWorkspaceName,
                      onWiden: () => setRawQuery(setFilterToken(rawQuery, "workspace", "all")),
                    }
                  : null
              }
              className="shrink-0 pt-2"
            />
            <CommandList
              label={t("suggestions")}
              onPointerMoveCapture={handleListPointerMoveCapture}
              className={cn(
                "max-h-[min(60vh,560px)] overscroll-contain [-webkit-overflow-scrolling:touch]",
                // The list is the one flexible region: when the keyboard shrinks
                // the viewport it shrinks with it and keeps scrolling.
                fullScreen && "max-h-none min-h-0 flex-1 pb-[env(safe-area-inset-bottom)]"
              )}
            >
              {isEmptyQuery ? (
                <GlobalSearchEmptyState
                  suggestions={suggestions}
                  onPickQuery={(query) => setRawQuery(query)}
                  onPickRecent={handleRecent}
                  onSelect={handleSelect}
                />
              ) : null}

              {error ? (
                <div className="px-3 py-6 text-center text-sm text-muted-foreground" role="alert">
                  {t("error", { message: error.message })}
                </div>
              ) : null}

              {showEmpty ? (
                <div className="px-3 py-8 text-center text-sm" data-testid="global-search-empty">
                  {parsed.text ? (
                    <>
                      <p>{t("empty", { query: parsed.text })}</p>
                      <p className="mt-1 text-xs text-muted-foreground">{t("emptyHint")}</p>
                    </>
                  ) : (
                    // Filters only, no words yet.
                    <p className="text-xs text-muted-foreground">{t("emptyFilters")}</p>
                  )}
                </div>
              ) : null}

              {hasFreshResults
                ? groups.map((group, index) => (
                    <div key={group.providerId} data-testid={`global-search-group-${group.kind}`}>
                      {index > 0 ? <CommandSeparator /> : null}
                      <CommandGroup heading={groupHeading(group)}>
                        {group.error ? (
                          <CommandItem disabled value={`error:${group.providerId}`}>
                            <span className="text-xs text-muted-foreground">
                              {t("error", { message: group.error })}
                            </span>
                          </CommandItem>
                        ) : null}
                        {group.items.map((item) => (
                          <GlobalSearchResultRow
                            key={item.id}
                            item={item}
                            onSelect={handleSelect}
                            onReference={handleReference}
                          />
                        ))}
                        {group.truncated && scope === "all" ? (
                          <CommandItem
                            value={`show-all:${group.providerId}`}
                            onSelect={() => changeScope(primaryScopeOf(group.kind))}
                            className="justify-center text-xs text-muted-foreground"
                            data-testid={`global-search-show-all-${group.kind}`}
                          >
                            {t("showAll", {
                              count: group.total,
                              scope: t(`scopes.${primaryScopeOf(group.kind)}`),
                            })}
                          </CommandItem>
                        ) : null}
                        {group.truncated && scope !== "all" ? (
                          <CommandItem
                            value={`show-more:${group.providerId}`}
                            onSelect={() =>
                              setLimit(
                                (current) => (current ?? SCOPED_GROUP_LIMIT) + SCOPED_GROUP_LIMIT
                              )
                            }
                            className="justify-center text-xs text-muted-foreground"
                            data-testid={`global-search-show-more-${group.kind}`}
                          >
                            {t("showMore")}
                          </CommandItem>
                        ) : null}
                      </CommandGroup>
                    </div>
                  ))
                : null}

              <PluginExtensionSlot point="command-palette" className="border-t pt-1 empty:hidden" />
            </CommandList>
            <GlobalSearchFooter
              totalHits={hasFreshResults && outcome ? outcome.totalHits : null}
              tookMs={hasFreshResults && outcome ? outcome.tookMs : null}
              coverage={hasFreshResults && outcome ? outcome.coverage : "complete"}
              loading={loading}
              compact={fullScreen}
            />
          </CommandPrimitive>
        </DialogContent>
      </Dialog>
      {pendingClearTarget ? (
        <ClearConversationDialog
          open
          onOpenChange={(next) => {
            if (!next) setPendingClearTarget(null)
          }}
          target={pendingClearTarget}
          verifySessionExists
        />
      ) : null}
    </>
  )
}
