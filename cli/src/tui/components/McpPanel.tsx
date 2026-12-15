/**
 * MCP configuration and runtime inventory. Session evidence owns the primary
 * badge; short-lived Cognia connectivity probes are labelled independently.
 * Agent-native and internal bridge entries expose inspection only.
 */
import React, { useRef, useState } from "react"
import { Box, Text, type DOMElement } from "ink"

import { Spinner } from "./Spinner"
import { useCliTranslations, useCliLocale } from "../i18n"
import { useTheme } from "../theme/context"
import { useScreenReader } from "../render/context"
import { usePanelClick } from "../input/use-panel-click"
import { windowListWithinRows } from "./list-window"
import { OVERLAY_CHROME_ROWS, panelColumns, wrappedRows } from "./overlay-layout"
import {
  FilterableListPanel,
  listPanelBorderRows,
  useListPanelCursor,
  useListPanelInput,
} from "./FilterableListPanel"
import {
  enterAction,
  filterMcpServers,
  statusBadge,
  type McpPanelServer,
} from "../runtime/mcp-panel-model"

const DEFAULT_MAX_ROWS = 8

export interface McpPanelProps {
  servers: McpPanelServer[]
  probing: boolean
  runtimeBackend?: string
  onRefresh?: () => void
  onApply?: () => void
  onTools: (name: string) => void
  onAuth: (name: string) => void
  onReconnect: (name: string) => void
  onToggle: (name: string) => void
  onAdd: () => void
  onRemove: (name: string) => void
  onCancel: () => void
  isActive?: boolean
  maxRows?: number
  width?: number | string
}

export function McpPanel({
  servers,
  probing,
  runtimeBackend,
  onRefresh,
  onApply,
  onTools,
  onAuth,
  onReconnect,
  onToggle,
  onAdd,
  onRemove,
  onCancel,
  isActive = true,
  maxRows = DEFAULT_MAX_ROWS,
  width,
}: McpPanelProps) {
  const theme = useTheme()
  const screenReader = useScreenReader()
  const t = useCliTranslations("cliUiCommon")
  const locale = useCliLocale()
  const [query, setQuery] = useState("")
  const boxRef = useRef<DOMElement | null>(null)

  const filtered = filterMcpServers(servers, query)
  const { index: safeIndex, setIndex, moveBy } = useListPanelCursor(filtered.length)
  const current = filtered[safeIndex]
  const editable = (server: McpPanelServer) =>
    !server.readOnly && (!server.source || server.source === "cognia")
  const rowId = (server: McpPanelServer) => server.id ?? server.name
  const detailLines: string[] = []
  if (current) {
    if (current.sessionStatus && current.sessionScope !== "agent")
      detailLines.push(
        t("mcp.session", { status: t(`mcp.sessionStatus.${current.sessionStatus}`) })
      )
    if (current.sessionStatus && editable(current))
      detailLines.push(
        t("mcp.probe", {
          status: t(`mcp.probeStatus.${current.enabled ? current.status : "disabled"}`),
        })
      )
    if (current.sessionScope === "agent")
      detailLines.push(
        t("mcp.agentInventory", {
          status: t(`mcp.sessionStatus.${current.sessionStatus ?? "unknown"}`),
        })
      )
    if (current.conflict) detailLines.push(t("mcp.conflict", { detail: current.conflict }))
    if (current.sessionError)
      detailLines.push(t("mcp.sessionError", { error: current.sessionError }))
    if (editable(current) && current.enabled && current.status === "needs_auth")
      detailLines.push(t("mcp.authDetail", { transport: current.transport }))
    if (editable(current) && current.enabled && current.status === "failed") {
      const errors = (current.error ?? t("mcp.noError"))
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(-3)
      detailLines.push(
        t(errors.some((line) => /timed out|timeout/i.test(line)) ? "mcp.timeout" : "mcp.failed", {
          transport: current.transport,
        }),
        ...errors
      )
    }
    if (current.probedAt)
      detailLines.push(
        t("mcp.probeTime", { time: new Date(current.probedAt).toLocaleTimeString(locale) })
      )
  }
  const hintFor = (server: McpPanelServer): string | null => {
    if (!editable(server))
      return server.sessionStatus === "available"
        ? t("mcp.runtimeTools", { count: server.sessionToolCount ?? 0 })
        : t("mcp.readonly")
    switch (enterAction(server)) {
      case "tools":
        return server.toolCount == null
          ? t("mcp.toolsAction")
          : t("mcp.tools", { count: server.toolCount })
      case "auth":
        return t("mcp.auth")
      case "reconnect":
        return t("mcp.reconnect")
      case "enable":
        return t("mcp.enable")
      default:
        return null
    }
  }

  const activate = (s: McpPanelServer) => {
    switch (enterAction(s)) {
      case "tools":
        return onTools(rowId(s))
      case "auth":
        return onAuth(rowId(s))
      case "reconnect":
        return onReconnect(rowId(s))
      case "enable":
        return onToggle(rowId(s))
      case "none":
        return
    }
  }

  // Detail rows share the overlay's row budget with the server list.
  const scopeText = runtimeBackend
    ? t("mcp.scope", { backend: runtimeBackend })
    : t("mcp.localScope")
  const innerWidth = Math.max(1, panelColumns(width) - 4)
  const fixedRows =
    4 +
    wrappedRows(t("mcp.footer"), innerWidth) +
    wrappedRows(scopeText, innerWidth) +
    (onApply || onRefresh ? wrappedRows(t("mcp.sessionFooter"), innerWidth) : 0)
  const bodyRows = Math.max(1, maxRows + OVERLAY_CHROME_ROWS - fixedRows)
  const shownDetails = detailLines.slice(0, Math.max(0, bodyRows - 4))
  const listRows = Math.max(1, bodyRows - (shownDetails.length ? shownDetails.length + 2 : 0))
  const win = windowListWithinRows(filtered.length, safeIndex, listRows)

  const handleMouse = usePanelClick({
    boxRef,
    headerRows: 2,
    borderRows: listPanelBorderRows(screenReader),
    hasAboveMore: win.above > 0,
    visibleCount: win.end - win.start,
    onPick: (offset) => {
      const target = filtered[win.start + offset]
      if (target) {
        setIndex(win.start + offset)
        activate(target)
      }
    },
    onWheel: (dir) => moveBy(dir === "up" ? -1 : 1),
  })

  useListPanelInput({
    isActive,
    handleMouse,
    onKey: (input, key) => {
      if (input === " ") {
        if (current && editable(current)) onToggle(rowId(current))
        return true
      }
      if (!key.ctrl) return
      const ch = input.toLowerCase()
      if (ch === "r") return onRefresh?.()
      if (ch === "a") return onApply?.()
      if (ch === "n") return onAdd()
      if (ch === "x" && current && editable(current)) onRemove(rowId(current))
    },
    onNavigate: moveBy,
    onSelect: () => {
      if (current) activate(current)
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

  const aboveFooter = (
    <>
      {current && shownDetails.length > 0 ? (
        <Box flexDirection="column" marginTop={1}>
          <Text
            bold
            wrap="truncate-end"
            color={
              current.status === "needs_auth"
                ? theme.warning
                : current.status === "failed"
                  ? theme.danger
                  : theme.muted
            }
          >
            {t(
              current.status === "failed" || current.status === "needs_auth"
                ? "mcp.issue"
                : "mcp.detailsTitle",
              { name: current.name }
            )}
          </Text>
          {shownDetails.map((line, i) => (
            <Text key={`${current.name}-detail-${i}`} color={theme.muted} wrap="truncate-end">
              {i === 0 ? "  " : "  ↳ "}
              {line}
            </Text>
          ))}
        </Box>
      ) : null}
      <Text color={theme.muted} wrap="wrap">
        {scopeText}
      </Text>
    </>
  )

  return (
    <FilterableListPanel
      boxRef={boxRef}
      width={width}
      header={
        <Text bold wrap="truncate-end">
          {t("mcp.title", { count: servers.length })}
          {probing ? (
            <Text color={theme.info}>
              {"  "}
              <Spinner /> {t("mcp.probing")}
            </Text>
          ) : null}
        </Text>
      }
      filter={{ label: t("mcp.filter"), query, placeholder: t("mcp.all") }}
      noMatchesMessage={t("mcp.noMatches")}
      window={win}
      items={filtered}
      selectedIndex={safeIndex}
      renderItem={(s, _row, selected) => {
        const badge = statusBadge(s)
        const hint = hintFor(s)
        return (
          <Text
            key={rowId(s)}
            color={selected ? theme.accent : undefined}
            bold={selected}
            wrap="truncate-end"
          >
            {selected ? "❯ " : "  "}
            <Text color={theme[badge.token]}>{badge.glyph}</Text> {s.name}
            <Text color={theme.muted}>
              {" "}
              · {s.transport} · {t(`mcp.sourceStatus.${s.source ?? "cognia"}`)}
              {s.sessionStatus
                ? ` · ${t(s.sessionScope === "agent" ? "mcp.agentInventory" : "mcp.session", { status: t(`mcp.sessionStatus.${s.sessionStatus}`) })}`
                : ""}
              {editable(s)
                ? ` · ${t("mcp.probe", { status: t(`mcp.probeStatus.${s.enabled ? s.status : "disabled"}`) })}`
                : ""}
              {s.sessionToolCount != null && editable(s)
                ? ` · ${t("mcp.sessionTools", { count: s.sessionToolCount })}`
                : ""}
              {hint ? ` · ${hint}` : ""}
            </Text>
          </Text>
        )
      }}
      aboveFooter={aboveFooter}
      footerHints={[t("mcp.footer"), Boolean(onApply || onRefresh) && t("mcp.sessionFooter")]}
    />
  )
}
