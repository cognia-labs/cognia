/**
 * Interactive plugin-marketplace browser overlay: live search + section tabs
 * over the fetched catalog, composing {@link FilterableListPanel}.
 */
import React, { useRef, useState } from "react"
import { Text, type DOMElement } from "ink"

import { useCliTranslations } from "../i18n"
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
  type MarketplaceBundle,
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
  presets = [],
  failedSources = [],
  onPreset,
  onAction,
  onCancel,
  isActive = true,
  maxRows = DEFAULT_MAX_ROWS,
  width,
}: {
  entries: MarketplaceBrowseEntry[]
  presets?: MarketplaceBundle[]
  failedSources?: string[]
  onPreset?: (preset: MarketplaceBundle) => void
  onAction: (entry: MarketplaceBrowseEntry, action: MarketplaceAction) => void
  onCancel: () => void
  isActive?: boolean
  maxRows?: number
  width?: number | string
}) {
  const theme = useTheme()
  const t = useCliTranslations("cliUiExtensions")
  const screenReader = useScreenReader()
  const [query, setQuery] = useState("")
  const [section, setSection] = useState<MarketplaceSection | "presets">("all")
  const boxRef = useRef<DOMElement | null>(null)

  const showPresets = presets.length > 0 && Boolean(onPreset)
  const presetById = new Map(presets.map((p) => [p.id, p]))
  const filtered =
    section === "presets"
      ? filterMarketplace(
          presets.map((p) => ({
            name: p.name,
            installRef: p.id,
            description: [
              p.id,
              p.description,
              p.missingPlugins.length ? t("missing", { names: p.missingPlugins.join(", ") }) : "",
            ]
              .filter(Boolean)
              .join(" · "),
          })),
          query,
          "all"
        )
      : filterMarketplace(entries, query, section)
  function select(entry: MarketplaceBrowseEntry) {
    const preset = section === "presets" ? presetById.get(entry.installRef) : undefined
    if (preset) onPreset?.(preset)
    else onAction(entry, primaryAction(entry))
  }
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
        select(target)
      }
    },
    onWheel: (dir) => moveBy(dir === "up" ? -1 : 1),
  })

  useListPanelInput({
    isActive,
    handleMouse,
    onKey: (input, key) => {
      if (key.tab) {
        setSection((s) =>
          s === "presets" ? "all" : s === "signed" && showPresets ? "presets" : nextSection(s)
        )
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
      if (current) select(current)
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
      <Text bold>
        {t("marketplaceTitle", { count: entries.length })}
        {failedSources.length
          ? " · " + t("sourcesFailed", { sources: failedSources.join(", ") })
          : ""}
      </Text>
      <Text>
        {[...MARKETPLACE_SECTIONS, ...(showPresets ? ["presets"] : [])].map((s, i) => (
          <Text key={s} color={s === section ? theme.accent : theme.muted} bold={s === section}>
            {i > 0 ? "  " : ""}
            {s === section
              ? `[${s === "presets" ? t("presets") : s}]`
              : s === "presets"
                ? t("presets")
                : s}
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
      footerHints={section === "presets" ? t("reviewEach") : footerHint(current)}
    />
  )
}
