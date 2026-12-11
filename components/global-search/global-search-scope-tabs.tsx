"use client"

/**
 * Scope tab row (ADR-0129): All · Chats · Messages · Commands · Pages · People
 * · Library. A `role="tablist"` of pills with standard WAI-ARIA roving tabindex
 * (`ArrowLeft` / `ArrowRight` / `Home` / `End`) alongside the dialog's
 * `Alt+1…7` shortcut, so `Tab` / `Shift+Tab` stays free for keyboard traversal
 * across every control in the modal (U02).
 */

import { useRef } from "react"
import type { KeyboardEvent as ReactKeyboardEvent } from "react"
import { useTranslations } from "next-intl"

import { GLOBAL_SEARCH_SCOPES, type GlobalSearchScope } from "@/lib/global-search/types"
import { cn } from "@/lib/utils"

export interface GlobalSearchScopeTabsProps {
  value: GlobalSearchScope
  onChange: (scope: GlobalSearchScope) => void
  /** Optional per-scope hit counts shown as a small suffix. */
  counts?: Partial<Record<GlobalSearchScope, number>>
  className?: string
}

export function GlobalSearchScopeTabs({
  value,
  onChange,
  counts,
  className,
}: GlobalSearchScopeTabsProps) {
  const t = useTranslations("globalSearch")
  const tabRefs = useRef<Partial<Record<GlobalSearchScope, HTMLButtonElement | null>>>({})

  const handleTabKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    scope: GlobalSearchScope
  ) => {
    // Prevent Enter/Space on a focused tab from bubbling to cmdk's root handler (U02).
    if (event.key === "Enter" || event.key === " ") {
      event.stopPropagation()
      return
    }
    let next: GlobalSearchScope | null = null
    if (event.key === "ArrowRight") next = cycleScope(scope, 1)
    else if (event.key === "ArrowLeft") next = cycleScope(scope, -1)
    else if (event.key === "Home") next = GLOBAL_SEARCH_SCOPES[0]!
    else if (event.key === "End") next = GLOBAL_SEARCH_SCOPES[GLOBAL_SEARCH_SCOPES.length - 1]!
    if (!next) return
    event.preventDefault()
    event.stopPropagation()
    onChange(next)
    tabRefs.current[next]?.focus()
  }

  return (
    <div
      role="tablist"
      aria-label={t("footer.scopes")}
      className={cn(
        // Seven pills overflow a phone's width: the row scrolls sideways with no
        // visible scrollbar (`scrollbar-width` for current engines, the
        // `::-webkit-scrollbar` rule for older Android WebViews), and a sideways
        // fling does not chain into the dialog.
        "flex shrink-0 items-center gap-1 overflow-x-auto overscroll-x-contain px-3 py-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
        className
      )}
      data-testid="global-search-scope-tabs"
    >
      {GLOBAL_SEARCH_SCOPES.map((scope, index) => {
        const active = scope === value
        const count = counts?.[scope]
        return (
          <button
            key={scope}
            ref={(node) => {
              tabRefs.current[scope] = node
            }}
            type="button"
            role="tab"
            aria-selected={active}
            tabIndex={active ? 0 : -1}
            data-scope={scope}
            data-state={active ? "active" : "inactive"}
            aria-keyshortcuts={`Alt+${index + 1}`}
            // Pointer clicks keep focus on the input while keyboard Tab / Arrow
            // users can focus and traverse the tablist normally.
            onPointerDown={(event) => event.preventDefault()}
            onKeyDown={(event) => handleTabKeyDown(event, scope)}
            onClick={() => onChange(scope)}
            className={cn(
              "flex h-6 shrink-0 items-center gap-1 rounded-pill px-2.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              active
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:bg-muted hover:text-foreground"
            )}
          >
            <span>{t(`scopes.${scope}`)}</span>
            {count !== undefined && count > 0 ? (
              <span className={cn("tabular-nums", active ? "opacity-80" : "opacity-60")}>
                {count}
              </span>
            ) : null}
          </button>
        )
      })}
    </div>
  )
}

/** Next scope in tab order (wraps). */
export function cycleScope(current: GlobalSearchScope, delta: 1 | -1): GlobalSearchScope {
  const index = GLOBAL_SEARCH_SCOPES.indexOf(current)
  const next = (index + delta + GLOBAL_SEARCH_SCOPES.length) % GLOBAL_SEARCH_SCOPES.length
  return GLOBAL_SEARCH_SCOPES[next]!
}

/** Scope for an `Alt+<digit>` chord, or null when the digit is out of range. */
export function scopeForDigit(digit: number): GlobalSearchScope | null {
  return GLOBAL_SEARCH_SCOPES[digit - 1] ?? null
}
