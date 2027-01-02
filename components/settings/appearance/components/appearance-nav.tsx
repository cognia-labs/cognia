"use client"

// The Appearance section's nav: an icon and a name per panel, a rule between
// the two groups. Deliberately not `role="tab"`: this is a list that drives a
// detail pane, not a tablist.
//
// Focus is roving, so the list is one tab stop on the way to the panel, and the
// arrow keys move within it. Activation stays manual (Enter / Space / click):
// every selection swaps the whole panel and rewrites the URL, which is too much
// to fire on an arrow key.

import { Fragment, useRef, useState, type KeyboardEvent } from "react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { useSettingsPaneDensity } from "@/components/settings/common/settings-master-detail"
import { cn } from "@/lib/utils"
import type { AppearanceNavItem, AppearancePanelId } from "../nav-config"

export interface AppearanceNavProps {
  groups: ReadonlyArray<readonly AppearanceNavItem[]>
  activeId: AppearancePanelId
  onSelect: (id: AppearancePanelId) => void
  /** Panels to omit — the plugins entry is hidden when nothing contributes. */
  hiddenIds?: readonly AppearancePanelId[]
}

/** Arrow keys that move focus within the nav, and by how many entries. */
const ROVING_KEYS: Record<string, number> = {
  ArrowDown: 1,
  ArrowRight: 1,
  ArrowUp: -1,
  ArrowLeft: -1,
}

export function AppearanceNav({ groups, activeId, onSelect, hiddenIds = [] }: AppearanceNavProps) {
  const t = useTranslations("settings.appearance.nav")
  const hidden = new Set(hiddenIds)
  const itemRefs = useRef<Partial<Record<AppearancePanelId, HTMLButtonElement | null>>>({})

  // Which entry currently owns the single tab stop. Null means "the active
  // one", which is where focus should land when you tab in cold.
  const [focusedId, setFocusedId] = useState<AppearancePanelId | null>(null)
  // Selection moving (a click here, a deep link, the mobile sheet) hands the
  // tab stop back to the active entry. Derived during render — the React 19
  // way to sync state to a changed prop without an effect.
  const [activeSeed, setActiveSeed] = useState(activeId)
  if (activeSeed !== activeId) {
    setActiveSeed(activeId)
    setFocusedId(null)
  }
  const rovingId = focusedId ?? activeId

  // Flattened visible order — arrow keys cross group boundaries, because the
  // groups are a visual grouping and not separate widgets.
  const order = groups.flatMap((group) =>
    group.filter((item) => !hidden.has(item.id)).map((item) => item.id)
  )

  const handleKeyDown = (event: KeyboardEvent, id: AppearancePanelId) => {
    const index = order.indexOf(id)
    if (index < 0) return
    const delta = ROVING_KEYS[event.key]
    let nextIndex: number | null = null
    if (delta !== undefined) nextIndex = (index + delta + order.length) % order.length
    else if (event.key === "Home") nextIndex = 0
    else if (event.key === "End") nextIndex = order.length - 1
    if (nextIndex === null) return
    event.preventDefault()
    const nextId = order[nextIndex]
    if (!nextId) return
    setFocusedId(nextId)
    itemRefs.current[nextId]?.focus()
  }

  return (
    <div
      className="flex-1 overflow-x-hidden overflow-y-auto p-0.5"
      role="list"
      aria-label={t("title")}
    >
      {groups.map((group, index) => (
        <Fragment key={index}>
          {index > 0 ? <div role="presentation" className="mx-1.5 my-2 border-t" /> : null}
          {group
            .filter((item) => !hidden.has(item.id))
            .map((item) => (
              <NavRow
                key={item.id}
                item={item}
                label={t(`items.${item.id}`)}
                isSelected={item.id === activeId}
                isRoving={item.id === rovingId}
                onSelect={onSelect}
                onKeyDown={handleKeyDown}
                registerRef={(node) => {
                  itemRefs.current[item.id] = node
                }}
              />
            ))}
        </Fragment>
      ))}
    </div>
  )
}

function NavRow({
  item: { id, icon: Icon },
  label,
  isSelected,
  isRoving,
  onSelect,
  onKeyDown,
  registerRef,
}: {
  item: AppearanceNavItem
  label: string
  isSelected: boolean
  isRoving: boolean
  onSelect: (id: AppearancePanelId) => void
  onKeyDown: (event: KeyboardEvent, id: AppearancePanelId) => void
  registerRef: (node: HTMLButtonElement | null) => void
}) {
  // At the frame's icon tier only the glyph is painted; the label stays in the
  // accessible name (`sr-only`, not `hidden`) and the mouse gets a title.
  const density = useSettingsPaneDensity()

  return (
    <div role="listitem">
      <Button
        ref={registerRef}
        type="button"
        variant="ghost"
        aria-current={isSelected ? "true" : undefined}
        data-testid={`appearance-nav-item-${id}`}
        data-active={isSelected}
        data-nav-row
        title={density === "icon" ? label : undefined}
        tabIndex={isRoving ? 0 : -1}
        onClick={() => onSelect(id)}
        onKeyDown={(event) => onKeyDown(event, id)}
        className={cn(
          "h-8 w-full justify-start gap-2.5 px-2.5 text-left font-normal text-muted-foreground pointer-coarse:h-11",
          "hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
          "data-[active=true]:bg-accent data-[active=true]:font-medium data-[active=true]:text-accent-foreground"
        )}
      >
        <Icon className="size-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate" data-nav-text>
          {label}
        </span>
      </Button>
    </div>
  )
}
