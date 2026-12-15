/**
 * Interactive plugin-marketplace browser overlay: live search + section tabs
 * over the fetched catalog, composing {@link FilterableListPanel}.
 */
import React, { useRef, useState } from "react"
import { Text, type DOMElement } from "ink"

import { useTheme } from "../theme/context"
import { useScreenReader } from "../render/context"
import { usePanelClick } from "../input/use-panel-click"
import { windowList } from "./list-window"
import {
  FilterableListPanel,
  listPanelBorderRows,
  useListPanelCursor,
  useListPanelInput,
} from "./FilterableListPanel"
import {
  entryHint,
  filterMarketplace,
  nextSection,
  MARKETPLACE_SECTIONS,
  type MarketplaceAction,
  type MarketplaceBrowseEntry,
  type MarketplaceSection,
} from "../runtime/marketplace-filter"

const DEFAULT_MAX_ROWS = 8
// Header rows above the list: title + section tabs + search line.
const HEADER_ROWS = 3

function primaryAction(e: MarketplaceBrowseEntry): MarketplaceAction {
  return e.installed ? "show" : "install"
}

function footerHint(e: MarketplaceBrowseEntry | undefined): string {
  if (e?.installed) {
    const toggle = e.enabled === false ? "Ctrl+E enable" : "Ctrl+E disable"
    const update = e.updatable ? " · Ctrl+U update" : ""
    return `Enter detail · ${toggle}${update} · Ctrl+X uninstall · Tab section · Esc close`
  }
  return "Enter install · type search · Tab section · ↑/↓ move · Esc close"
}

export function MarketplaceBrowser({
  entries,
  onAction,
  onCancel,
  isActive = true,
  maxRows = DEFAULT_MAX_ROWS,
  width,
}: {
  entries: MarketplaceBrowseEntry[]
  onAction: (entry: MarketplaceBrowseEntry, action: MarketplaceAction) => void
  onCancel: () => void
  isActive?: boolean
  maxRows?: number
  width?: number | string
}) {
  const theme = useTheme()
  const screenReader = useScreenReader()
  const [query, setQuery] = useState("")
  const [section, setSection] = useState<MarketplaceSection>("all")
  const boxRef = useRef<DOMElement | null>(null)

  const filtered = filterMarketplace(entries, query, section)
  const { index: safeIndex, setIndex, moveBy } = useListPanelCursor(filtered.length)
  const current = filtered[safeIndex]
  const win = windowList(filtered.length, safeIndex, maxRows)

  const handleMouse = usePanelClick({
    boxRef,
    headerRows: HEADER_ROWS,
    borderRows: listPanelBorderRows(screenReader),
    hasAboveMore: win.above > 0,
    visibleCount: win.end - win.start,
    onPick: (offset) => {
      const target = filtered[win.start + offset]
      if (target) {
        setIndex(win.start + offset)
        onAction(target, primaryAction(target))
      }
    },
    onWheel: (dir) => moveBy(dir === "up" ? -1 : 1),
  })

  useListPanelInput({
    isActive,
    handleMouse,
    onKey: (input, key) => {
      if (key.tab) {
        setSection((s) => nextSection(s))
        setIndex(0)
        return
      }
      if (!key.ctrl || !current?.installed) return
      const ch = input.toLowerCase()
      if (ch === "e") {
        onAction(current, current.enabled === false ? "enable" : "disable")
        return true
      }
      if (ch === "u" && current.updatable) {
        onAction(current, "update")
        return true
      }
      if (ch === "x") {
        onAction(current, "uninstall")
        return true
      }
    },
    onNavigate: moveBy,
    onSelect: () => {
      if (current) onAction(current, primaryAction(current))
    },
    onCancel,
    filter: {
      query,
      onQueryChange: (next) => {
        setQuery(next)
        setIndex(0)
      },
    },
  })

  const header = (
    <>
      <Text bold>Marketplace · {entries.length} plugins</Text>
      <Text>
        {MARKETPLACE_SECTIONS.map((s, i) => (
          <Text key={s} color={s === section ? theme.accent : theme.muted} bold={s === section}>
            {i > 0 ? "  " : ""}
            {s === section ? `[${s}]` : s}
          </Text>
        ))}
      </Text>
    </>
  )

  return (
    <FilterableListPanel
      boxRef={boxRef}
      width={width}
      header={header}
      filter={{ label: "search: ", query, placeholder: "(all)" }}
      window={win}
      items={filtered}
      selectedIndex={safeIndex}
      renderItem={(e, _row, selected) => (
        <Text key={e.installRef} color={selected ? theme.accent : undefined} bold={selected}>
          {selected ? "❯ " : "  "}
          {e.name}
          <Text color={theme.muted}> — {entryHint(e)}</Text>
        </Text>
      )}
      footerHints={footerHint(current)}
    />
  )
}
