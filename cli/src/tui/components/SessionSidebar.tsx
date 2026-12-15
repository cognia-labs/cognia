import React, { useImperativeHandle, useMemo, useState } from "react"
import { Box, Text, type Key } from "ink"

import { shortenCwd } from "../format/usage"
import { useCliLocale, useCliTranslations } from "../i18n"
import { fitToWidth, stringWidth, truncateToWidth } from "../markdown/width"
import { sanitizeTerminalText, wrapTerminalText } from "../render/terminal-block"
import type { SidebarSession } from "../runtime/sidebar-catalog"
import { previousGraphemeBoundary } from "../text/graphemes"
import { useTheme } from "../theme/context"
import { useScreenReader } from "../render/context"
import { OverlayFooter } from "./OverlayFooter"
import { windowByWrappedRows } from "./overlay-layout"
import { clampTop } from "./scroll-view-state"
import { clampIndex, filterRowsByQuery, moveIndex } from "./select-list-state"

export interface SidebarControls {
  input(input: string, key: Key): void
  mouse(x: number, y: number, event: "click" | "up" | "down"): void
}

interface SessionSidebarProps {
  recent: boolean
  onRecent: (recent: boolean) => void
  onCopyId: (id: string) => void
  compact: boolean
  onCompact: (compact: boolean) => void
  folded: Set<string>
  onFold: (next: Set<string>) => void
  sessions: SidebarSession[]
  activeId: string
  width: number
  rows: number
  focused: boolean
  shortcut: string
  onFocus: (focus: boolean) => void
  onSelect: (sessionId: string) => void
  onNew: () => void
  onBack: () => void
  onEdit: (
    sessionId: string,
    patch: { title?: string; pinned?: boolean; archived?: boolean }
  ) => void
  /** Delete a session after two-step confirmation (P22). */
  onDelete?: (sessionId: string) => void
  /** Fork the highlighted session into a new branch (P22). */
  onFork?: (sessionId: string) => void
  /** Close an open workspace pane from the sidebar (P13/P22). */
  onClosePane?: (sessionId: string) => void
  onClose: () => void
  controls: React.MutableRefObject<SidebarControls | null>
}

const filters = ["all", "needsYou", "running", "archived", "unread", "pinned", "openHere"] as const
const helpRows = [
  "previous",
  "actions",
  "navigate",
  "jump",
  "fold",
  "compact",
  "showUnread",
  "manage",
  "unarchive",
  "inspect",
  "sort",
  "waiting",
  "leave",
]
type Row = { id: string; workspace: string } & ({ session: SidebarSession } | { count: number })

function sessionRow(session: SidebarSession) {
  return { id: "session:" + session.sessionId, workspace: session.workspace, session }
}

function projectRows(items: SidebarSession[], folded?: Set<string>) {
  const groups = new Map<string, SidebarSession[]>()
  for (const item of items) {
    const group = groups.get(item.workspace)
    if (group) group.push(item)
    else groups.set(item.workspace, [item])
  }
  const rows: Row[] = []
  for (const [workspace, group] of groups) {
    rows.push({ id: "project:" + workspace, workspace, count: group.length })
    if (!folded?.has(workspace)) {
      for (const session of group) {
        rows.push(sessionRow(session))
      }
    }
  }
  return rows
}

function oneLine(value: string) {
  return sanitizeTerminalText(value).replace(/\n/g, " ")
}

/** The app forwards events through its existing input router, so an approval
 * or composer can never consume the same keystroke as the sidebar. */
export function SessionSidebar({
  sessions,
  recent,
  onRecent,
  onCopyId,
  compact,
  onCompact,
  folded,
  onFold,
  activeId,
  width,
  rows,
  focused,
  shortcut,
  onFocus,
  onSelect,
  onNew,
  onBack,
  onEdit,
  onDelete,
  onFork,
  onClosePane,
  onClose,
  controls,
}: SessionSidebarProps) {
  const t = useCliTranslations("cliUiCommon")
  const locale = useCliLocale()
  const theme = useTheme()
  const screenReader = useScreenReader()
  const [tab, setTab] = useState(0)
  const [page, setPage] = useState<{ id?: string; top: number }>()
  const [pendingDelete, setPendingDelete] = useState<{ id: string; title: string }>()
  const [cursor, setCursor] = useState<string>()
  const [editor, setEditor] = useState<{ id?: string; value: string }>()
  const query = editor && !editor.id ? editor.value : ""
  const filter = filters[tab]
  const tabs = useMemo(() => {
    const all = sessions.filter((item) => !item.archived)
    return {
      all,
      needsYou: sessions.filter((item) => item.status === "needsYou"),
      running: sessions.filter((item) => item.status === "working"),
      archived: sessions.filter((item) => item.archived),
      unread: sessions.filter((item) => item.unread),
      pinned: all.filter((item) => item.pinned),
      openHere: sessions.filter(
        (item) => !item.remote && item.status !== "inactive" && item.status !== "locked"
      ),
    }
  }, [sessions])
  const list = useMemo<Row[]>(() => {
    const matches = filterRowsByQuery(tabs[filter], query, (item) =>
      [item.title, item.workspace, item.branch, item.sessionId].join(" ")
    )
    if (recent) return [...matches].sort((a, b) => b.updatedAt - a.updatedAt).map(sessionRow)
    return projectRows(matches, query ? undefined : folded)
  }, [tabs, filter, query, folded, recent])
  // Track the highlighted ID rather than an index as live sessions reorder.
  const target = (focused && cursor) || "session:" + activeId
  let index = list.findIndex((row) => row.id === target)
  if (index < 0)
    index = Math.max(
      0,
      list.findIndex((row) => "session" in row)
    )
  const current = list[index]
  const session = current && "session" in current ? current.session : undefined

  const columns = width - 2
  const bodyRows = rows - 5
  const height = (row: Row) => (!compact && "session" in row ? 2 : 1)
  const statusLabel = (item: SidebarSession) =>
    t(item.status === "working" ? "working" : "sidebar." + item.status)
  const inspected = page?.id ? sessions.find((item) => item.sessionId === page.id) : undefined
  function pageContent() {
    if (!page) return []
    if (!page.id) return helpRows.map((name) => t("sidebar." + name))
    if (!inspected) return [t("sidebar.unavailable")]
    const tags = [
      statusLabel(inspected),
      inspected.remote && t("sidebar.remote"),
      inspected.pinned && t("sidebar.pinned"),
      inspected.archived && t("sidebar.archived"),
      inspected.unread && t("sidebar.unread"),
    ]
      .filter(Boolean)
      .join(" · ")
    return [
      oneLine(inspected.title),
      tags,
      t("sidebar.id") + " " + oneLine(inspected.sessionId),
      t("sidebar.updated") + " " + new Date(inspected.updatedAt).toLocaleString(locale),
      inspected.branch ? t("sidebar.branch") + " " + oneLine(inspected.branch) : "",
      t("sidebar.workspace") + " " + (oneLine(inspected.workspace) || t("sidebar.unknown")),
    ]
      .filter(Boolean)
      .flatMap((line) => wrapTerminalText(line, columns))
  }
  const lines = pageContent()
  const top = clampTop(page?.top ?? 0, lines.length, bodyRows)
  const scrollPage = (delta: number) =>
    setPage({ ...page, top: clampTop(top + delta, lines.length, bodyRows) })
  // Bound measurements to the rows that could fit around the selection.
  const start = Math.max(0, index - bodyRows)
  const nearby = list.slice(start, index + bodyRows)
  const win = windowByWrappedRows(
    nearby.map((row) => (height(row) === 2 ? "\n" : "")),
    index - start,
    bodyRows,
    columns
  )
  const visible = nearby.slice(win.start, win.start + win.count)
  const move = (delta: number) => setCursor(list[clampIndex(index + delta, list.length)]?.id)
  function toggle(workspace: string, collapse: boolean, all = false) {
    const next = new Set(folded)
    const projects = all ? list.filter((row) => "count" in row) : [{ workspace }]
    for (const project of projects) {
      if (collapse) next.add(project.workspace)
      else next.delete(project.workspace)
    }
    onFold(next)
    setCursor("project:" + workspace)
  }
  function activate(row: Row) {
    setEditor(undefined)
    if ("session" in row) {
      if (!recent && folded.has(row.workspace)) toggle(row.workspace, false)
      setCursor(row.id)
      onSelect(row.session.sessionId)
    } else toggle(row.workspace, Boolean(query) || !folded.has(row.workspace))
  }
  function switchTab(next: number) {
    setTab(next)
    setCursor(undefined)
  }

  function toggleUnread() {
    switchTab(filter === "unread" ? 0 : filters.indexOf("unread"))
  }

  function input(input: string, key: Key) {
    if (page) {
      if (key.escape || input === (page.id ? "i" : "?")) setPage(undefined)
      else if (key.home || key.end) scrollPage(key.home ? -lines.length : lines.length)
      else if (key.pageUp || key.pageDown) scrollPage(key.pageUp ? -bodyRows : bodyRows)
      else if (key.upArrow || key.downArrow) scrollPage(key.upArrow ? -1 : 1)
      else if (inspected && key.return) {
        setPage(undefined)
        activate(sessionRow(inspected))
      } else if (inspected && input === "y" && !key.ctrl && !key.meta) onCopyId(inspected.sessionId)
      return
    }
    if (editor) {
      if (key.escape) setEditor(undefined)
      else if (key.return) {
        if (editor.id && editor.value.trim()) onEdit(editor.id, { title: editor.value.trim() })
        if (!editor.id && current) activate(current)
        else setEditor(undefined)
      } else if (!editor.id && (key.upArrow || key.downArrow)) move(key.upArrow ? -1 : 1)
      else if (!key.ctrl && !key.meta && !key.tab) {
        const text = editor.value
        const value =
          key.backspace || key.delete
            ? text.slice(0, previousGraphemeBoundary(text, text.length))
            : text + oneLine(input)
        setEditor({ ...editor, value })
        if (!editor.id) setCursor(undefined)
      }
      return
    }
    if (pendingDelete) {
      if (input === "d" && !key.ctrl && !key.meta) {
        const target = pendingDelete.id
        setPendingDelete(undefined)
        onDelete?.(target)
      } else {
        setPendingDelete(undefined)
      }
      return
    }
    if (key.escape) onFocus(false)
    else if (key.tab) switchTab(moveIndex(tab, key.shift ? -1 : 1, filters.length))
    else if (key.home || key.end) move(key.home ? -list.length : list.length)
    else if (key.pageUp || key.pageDown) move(key.pageUp ? -visible.length : visible.length)
    else if (key.upArrow || key.downArrow) move(key.upArrow ? -1 : 1)
    else if (!recent && current && (key.leftArrow || key.rightArrow))
      toggle(current.workspace, key.leftArrow)
    else if (current && key.return) activate(current)
    else if (!key.ctrl && !key.meta) {
      if (input === "q") onClose()
      if (input === "n") onNew()
      if (input === "b") onBack()
      if (input === "u") toggleUnread()
      if (input === "c") onCompact(!compact)
      if (input === "z" && !recent && current)
        toggle(
          current.workspace,
          list.some((row) => "session" in row),
          true
        )
      if (input === "?") setPage({ top: 0 })
      if (input === "i" && session) setPage({ id: session.sessionId, top: 0 })
      if (input === "y" && session) onCopyId(session.sessionId)
      if (input === "s") onRecent(!recent)
      if (input === "w") {
        const waiting = tabs.needsYou.find((item) => !item.remote && item.sessionId !== activeId)
        if (waiting) activate(sessionRow(waiting))
        else switchTab(filters.indexOf("needsYou"))
      }
      if (input === "/") setEditor({ value: "" })
      if (input === "r" && session) setEditor({ id: session.sessionId, value: session.title ?? "" })
      if (input === "p" && session) onEdit(session.sessionId, { pinned: !session.pinned })
      if (input === "a" && session) onEdit(session.sessionId, { archived: !session.archived })
      if (input === "d" && session && onDelete)
        setPendingDelete({ id: session.sessionId, title: session.title || session.sessionId })
      if (input === "f" && session && onFork) onFork(session.sessionId)
      if (input === "x" && session && onClosePane) onClosePane(session.sessionId)
    }
  }

  function mouse(x: number, y: number, event: "click" | "up" | "down") {
    onFocus(true)
    if (page) {
      if (event === "click") setPage(undefined)
      else scrollPage(event === "up" ? -1 : 1)
      return
    }
    if (editor?.id) return
    if (event !== "click") return move(event === "up" ? -1 : 1)
    if (y === 0) {
      if (x >= columns - 2) onClose()
      else if (x >= columns - 5) onNew()
      else if (!editor) onRecent(!recent)
    } else if (y === 1) switchTab(moveIndex(tab, 1, filters.length))
    else if (y === 2) {
      if (!editor && unreadLabel && x >= columns - stringWidth(unreadLabel)) toggleUnread()
      else setEditor({ value: query })
    } else {
      let top = 3
      for (const row of visible) {
        top += height(row)
        if (y < top) return activate(row)
      }
    }
  }

  useImperativeHandle(controls, () => ({ input, mouse }))

  const next = filters[moveIndex(tab, 1, filters.length)]
  const tabLabel = (name: typeof filter) => t("sidebar." + name) + " " + tabs[name].length
  const unreadLabel =
    tabs.unread.length && filter !== "unread" ? " u " + tabLabel("unread") + " " : ""
  const statusColor = {
    working: theme.statusRunning,
    needsYou: theme.warning,
    ready: theme.statusDone,
    inactive: theme.muted,
    locked: theme.secondary,
  }
  const mode = recent ? "recent" : compact ? "compactMode" : "project"
  const hint = session ? (session.archived ? "restore" : "manage") : "group"
  return (
    <Box
      width={width}
      height={rows}
      flexDirection="column"
      flexShrink={0}
      borderStyle={screenReader ? undefined : "single"}
      borderLeft={false}
      borderBottom={false}
      borderTop={false}
      borderColor={focused ? theme.accent : theme.borderSubtle}
      paddingRight={1}
    >
      <Text>
        <Text bold color={theme.accent}>
          {t("sidebar.title")}
        </Text>
        <Text color={theme.muted}>
          {fitToWidth("  " + t("sidebar." + mode), columns - 5 - stringWidth(t("sidebar.title")))}
        </Text>
        <Text color={theme.accent}>{"+  ‹ "}</Text>
      </Text>
      <Text wrap="truncate-end">
        <Text inverse bold>
          {tabLabel(filter)}
        </Text>
        <Text color={theme.muted}>
          {"  " + fitToWidth(tabLabel(next), columns - 4 - stringWidth(tabLabel(filter))) + " ›"}
        </Text>
      </Text>
      {page ? (
        <Text bold color={theme.accent}>
          {t(page.id ? "sidebar.details" : "sidebar.help")}
        </Text>
      ) : editor ? (
        <Text color={theme.accent} wrap="truncate-start">
          {editor.id ? t("sidebar.rename") + " " : t("sidebar.search") + " /"}
          {editor.value}▏
        </Text>
      ) : (
        <Text color={theme.borderSubtle}>
          {"─".repeat(columns - stringWidth(unreadLabel))}
          <Text color={theme.accent}>{unreadLabel}</Text>
        </Text>
      )}
      <Box height={bodyRows} flexDirection="column" overflow="hidden">
        {page ? (
          lines.slice(top, top + bodyRows).map((line, offset) => (
            <Text key={top + offset} wrap="truncate-end">
              {line}
            </Text>
          ))
        ) : (
          <>
            {visible.length === 0 && <Text color={theme.muted}>{t("sidebar.empty")}</Text>}
            {visible.map((row) => {
              const selected = row === current && focused
              if (!("session" in row)) {
                const count = " " + row.count
                const size = columns - 2 - count.length
                return (
                  <Text key={row.id} bold={selected} color={selected ? theme.accent : theme.muted}>
                    {!query && folded.has(row.workspace) ? "▸ " : "▾ "}
                    {fitToWidth(
                      shortenCwd(oneLine(row.workspace) || t("sidebar.unknown"), size),
                      size
                    )}
                    {count}
                  </Text>
                )
              }
              const item = row.session
              const active = item.sessionId === activeId
              const detail = [
                statusLabel(item),
                item.remote && t("sidebar.remote"),
                recent &&
                  shortenCwd(
                    oneLine(item.workspace) || t("sidebar.unknown"),
                    Math.floor(columns / 2)
                  ),
                item.branch,
              ]
                .filter(Boolean)
                .join(" · ")
              return (
                <React.Fragment key={row.id}>
                  <Text bold={active || selected} inverse={selected}>
                    {active ? "› " : item.unread ? <Text color={theme.accent}>{"◆ "}</Text> : "  "}
                    <Text color={statusColor[item.status]}>
                      {item.pinned ? "★ " : item.status === "inactive" ? "○ " : "● "}
                    </Text>
                    {fitToWidth(oneLine(item.title), columns - 4)}
                  </Text>
                  {!compact && (
                    <Text color={theme.muted}>
                      {"    " + truncateToWidth(oneLine(detail), columns - 4)}
                    </Text>
                  )}
                </React.Fragment>
              )
            })}
          </>
        )}
      </Box>
      <OverlayFooter
        hint={truncateToWidth(
          page
            ? t(inspected ? "sidebar.detailActions" : "sidebar.helpScroll")
            : focused
              ? t("sidebar.actions")
              : t("sidebar.focus", { key: shortcut }),
          columns
        )}
      />
      <OverlayFooter
        hint={truncateToWidth(
          page
            ? t(page.id ? "sidebar.detailClose" : "sidebar.helpClose")
            : pendingDelete
              ? t("sidebar.confirmDelete", { title: oneLine(pendingDelete.title) })
              : editor
                ? t("sidebar.cancel")
                : t("sidebar." + hint),
          columns
        )}
      />
    </Box>
  )
}
