import fs from "node:fs"
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { sessionTranscriptPath } from "../../../agent/transcript"
import { fsReader, resolveConfig } from "../../../config/load"
import { isTrusted } from "../../../config/trusted-folders"
import type { ResolvedConfig } from "../../../config/schema"
import { readGitBranch } from "../../format/status-bar"
import { useTerminalSize } from "../../hooks/useTerminalSize"
import { createCliTranslator } from "../../i18n"
import { formatKeySpec } from "../../input/keybindings"
import { createSidebarCatalog, type SidebarSession } from "../../runtime/sidebar-catalog"
import type { TuiAction, TuiState } from "../../state/types"
import { SessionSidebar, type SidebarControls } from "../SessionSidebar"
import { titleFrom } from "../sessions-list"

type Pane = {
  /** Stable React key that never shifts when earlier panes close (P13). */
  paneKey?: string
  sessionId: string
  config: ResolvedConfig
  trusted: boolean
  replay?: boolean
}

type Owner = {
  dispatch: React.Dispatch<TuiAction>
  close: () => Promise<void>
}

interface WorkspaceViewState {
  panes: Pane[]
  selected: number
  previous?: number
}

/** A pane survives /clear and /resume, so its position is independent of the
 * current session id. Only the selected pane paints or receives keystrokes. */
export function useSessionWorkspace(first: Pane, home: string, persistent: boolean) {
  const size = useTerminalSize()
  const seqRef = useRef(1)
  // Merge `panes` and `selected` into ONE state object so consecutive `open()`
  // calls never suffer stale-closure index races (P13).
  const [view, setView] = useState<WorkspaceViewState>(() => ({
    panes: [{ ...first, paneKey: first.paneKey ?? `pane-0` }],
    selected: 0,
  }))
  const select = useCallback((index: number) => {
    setView((cur) => {
      if (index < 0 || index >= cur.panes.length || cur.selected === index) return cur
      return { ...cur, selected: index, previous: cur.selected }
    })
  }, [])
  const [recent, setRecent] = useState(false)
  const [compact, setCompact] = useState(false)
  const [folded, setFolded] = useState(new Set<string>())
  const [owners] = useState(() => new Map<number, Owner>())
  const [ids] = useState(() => new Map<string, number>())
  const [catalog] = useState(() => createSidebarCatalog(home, persistent))
  const [listeners] = useState(() => new Set<() => void>())
  const refresh = useCallback(() => listeners.forEach((notify) => notify()), [listeners])
  useEffect(() => () => catalog.close(), [catalog])

  const open = useCallback(
    (sessionId: string, config: ResolvedConfig, workspace?: string) => {
      const live = ids.get(sessionId)
      if (live !== undefined) {
        select(live)
        return
      }
      const cwd = workspace || config.cwd
      const trusted = cwd === config.cwd || isTrusted(home, cwd)
      const paneKey = `pane-${seqRef.current++}`
      const pane: Pane = {
        paneKey,
        sessionId,
        // A different project has its own tools, provider and permissions.
        // Carry over only the preferences of the shared terminal.
        config:
          cwd === config.cwd
            ? config
            : {
                ...resolveConfig({
                  home,
                  cwd,
                  env: process.env,
                  readFile: fsReader,
                  projectTrusted: trusted,
                }),
                layout: config.layout,
                sidebar: config.sidebar,
                mouse: config.mouse,
                selection: config.selection,
                screenReader: config.screenReader,
              },
        trusted,
        replay: workspace !== undefined,
      }
      setView((cur) => ({
        panes: [...cur.panes, pane],
        selected: cur.panes.length,
        previous: cur.selected,
      }))
    },
    [home, ids, select]
  )

  /** Close an open workspace pane, tearing down its session & freeing memory/subscriptions (P13). */
  const closePane = useCallback(
    async (target: number | string) => {
      const targetIndex = typeof target === "number" ? target : ids.get(target)
      if (targetIndex === undefined) return
      const owner = owners.get(targetIndex)
      if (owner) {
        try {
          await owner.close()
        } catch {
          // Best-effort teardown.
        }
      }
      setView((cur) => {
        if (cur.panes.length <= 1 || targetIndex < 0 || targetIndex >= cur.panes.length) return cur
        const nextPanes = cur.panes.filter((_, i) => i !== targetIndex)
        const nextSelected =
          cur.selected === targetIndex
            ? Math.min(targetIndex, nextPanes.length - 1)
            : cur.selected > targetIndex
              ? cur.selected - 1
              : cur.selected
        const nextPrevious =
          cur.previous === undefined || cur.previous === targetIndex
            ? undefined
            : cur.previous > targetIndex
              ? cur.previous - 1
              : cur.previous
        // Re-index owners and session id maps to match the shifted pane indices.
        const prevOwners = [...owners.entries()]
        owners.clear()
        for (const [idx, o] of prevOwners) {
          if (idx < targetIndex) owners.set(idx, o)
          else if (idx > targetIndex) owners.set(idx - 1, o)
        }
        const prevIds = [...ids.entries()]
        ids.clear()
        for (const [sid, idx] of prevIds) {
          if (idx < targetIndex) ids.set(sid, idx)
          else if (idx > targetIndex) ids.set(sid, idx - 1)
        }
        return { panes: nextPanes, selected: nextSelected, previous: nextPrevious }
      })
      refresh()
    },
    [ids, owners, refresh]
  )

  const shutdown = useCallback(async () => {
    await Promise.all([...owners.values()].map((owner) => owner.close()))
  }, [owners])

  // Changes to the single physical terminal must not close another pane's modal.
  const syncTerminal = useCallback(
    (source: number, patch: Partial<ResolvedConfig>) => {
      for (const [index, owner] of owners) {
        if (index !== source) owner.dispatch({ type: "SET_CONFIG_PATCH", patch })
      }
    },
    [owners]
  )

  return {
    panes: view.panes,
    selected: view.selected,
    back: view.previous === undefined ? undefined : () => select(view.previous!),
    recent,
    setRecent,
    compact,
    setCompact,
    size,
    folded,
    setFolded,
    home,
    owners,
    ids,
    catalog,
    listeners,
    refresh,
    open,
    closePane,
    shutdown,
    syncTerminal,
  }
}

export type Workspace = ReturnType<typeof useSessionWorkspace>

export function useSessionSidebar({
  workspace,
  index,
  state,
  dispatch,
  close,
  fullscreen,
  status,
  persist,
  mintId,
  shortcut,
  onCopyId,
}: {
  workspace: Workspace
  index: number
  state: TuiState
  dispatch: React.Dispatch<TuiAction>
  close: Owner["close"]
  fullscreen: boolean
  status: SidebarSession["status"]
  persist: (key: string, value: string) => boolean
  mintId: () => string
  shortcut: string
  onCopyId: (id: string) => void
}) {
  const { home, owners, ids, catalog, listeners, refresh, open, size, syncTerminal } = workspace
  const { sessionId, config, phase } = state
  const { cwd, locale } = config
  const active = workspace.selected === index
  const width =
    fullscreen && size.columns >= 96 && size.rows >= 10
      ? Math.min(46, Math.max(30, Math.floor(size.columns * 0.3)))
      : 0
  const visible = active && phase === "chat" && config.sidebar && width > 0
  const [focused, setFocus] = useState(false)
  const controls = useRef<SidebarControls | null>(null)
  const t = useMemo(() => createCliTranslator(locale, "cliUiCommon"), [locale])
  const firstUser = state.cells.find((cell) => cell.kind === "user")
  const title = firstUser ? titleFrom(firstUser.text) : t("sidebar.newSession")

  useEffect(() => {
    owners.set(index, { dispatch, close })
    return () => {
      owners.delete(index)
    }
  }, [owners, index, dispatch, close])

  useEffect(() => {
    ids.set(sessionId, index)
    return () => {
      ids.delete(sessionId)
      catalog.remove(sessionId)
    }
  }, [ids, index, sessionId, catalog])

  useEffect(() => {
    if (phase !== "chat") return
    catalog.publish({
      sessionId,
      workspace: cwd,
      title,
      updatedAt: Date.now(),
      status,
      branch: readGitBranch(cwd) ?? undefined,
    })
    refresh()
  }, [catalog, cwd, phase, title, status, sessionId, refresh])

  // A foreground completion stays read when the user leaves the pane.
  const { lastCompletion } = state
  const seen = useRef(lastCompletion)
  useEffect(() => {
    if (active) seen.current = lastCompletion
    const unread =
      lastCompletion !== seen.current && !!lastCompletion && lastCompletion.status !== "aborted"
    if (catalog.setUnread(sessionId, unread)) refresh()
  }, [active, catalog, lastCompletion, refresh, sessionId])

  const sidebar = useCallback(
    (action: "on" | "off" | "toggle" | "focus") => {
      const enabled = action === "toggle" ? !config.sidebar : action !== "off"
      if (enabled !== Boolean(config.sidebar)) {
        dispatch({ type: "SET_CONFIG_PATCH", patch: { sidebar: enabled } })
        syncTerminal(index, { sidebar: enabled })
        if (!persist("sidebar", String(enabled)))
          dispatch({ type: "NOTICE", message: t("sidebar.unsaved") })
      }
      if (enabled && !width) dispatch({ type: "NOTICE", message: t("sidebar.narrow") })
      setFocus(enabled && !!width)
    },
    [config.sidebar, dispatch, index, persist, syncTerminal, t, width]
  )

  /**
   * Whether another process writes the session: a peer terminal shows it live,
   * or a headless run holds its writer lease. Every way of opening a session
   * here (the sidebar, `/resume`, `/sessions`, `/continue`, `--resume`) asks
   * this, so two processes never append to one transcript.
   */
  const heldElsewhere = useCallback(
    (id: string) => {
      const item = catalog.list().find((row) => row.sessionId === id)
      return item !== undefined && (item.remote === true || item.status === "locked")
    },
    [catalog]
  )

  const selectSession = (id: string) => {
    setFocus(false)
    if (ids.has(id)) {
      open(id, config)
      return
    }
    const item = catalog.list().find((row) => row.sessionId === id)
    if (!item) return
    if (heldElsewhere(id)) {
      dispatch({ type: "NOTICE", message: t("sidebar.inUse") })
      return
    }
    try {
      open(id, config, item.workspace)
    } catch (error) {
      dispatch({
        type: "NOTICE",
        severity: "error",
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const panel = visible ? (
    <CatalogSidebar
      controls={controls}
      catalog={catalog}
      listeners={listeners}
      recent={workspace.recent}
      onRecent={workspace.setRecent}
      onCopyId={onCopyId}
      compact={workspace.compact}
      onCompact={workspace.setCompact}
      folded={workspace.folded}
      onFold={workspace.setFolded}
      activeId={sessionId}
      width={width}
      rows={size.rows}
      focused={focused}
      shortcut={formatKeySpec(shortcut)}
      onFocus={setFocus}
      onSelect={selectSession}
      onBack={() => {
        if (workspace.back) {
          setFocus(false)
          workspace.back()
        } else dispatch({ type: "NOTICE", message: t("sidebar.noPrevious") })
      }}
      onNew={() => {
        setFocus(false)
        open(mintId(), config)
      }}
      onEdit={(id, patch) => {
        catalog.edit(id, patch)
        refresh()
      }}
      onDelete={(id) => {
        try {
          fs.rmSync(sessionTranscriptPath(home, id), { force: true })
        } catch {
          // Best-effort removal for absent/ephemeral transcript files.
        }
        catalog.remove(id)
        void workspace.closePane(id)
        refresh()
      }}
      onFork={(id) => {
        const nextId = mintId()
        try {
          const src = sessionTranscriptPath(home, id)
          const dst = sessionTranscriptPath(home, nextId)
          if (fs.existsSync(src)) fs.copyFileSync(src, dst)
        } catch {
          // If no transcript file exists yet, start a clean forked pane.
        }
        setFocus(false)
        open(nextId, config)
        refresh()
      }}
      onClosePane={(id) => {
        void workspace.closePane(id)
      }}
      onClose={() => sidebar("off")}
    />
  ) : null
  return {
    panel,
    sidebar,
    heldElsewhere,
    controls,
    setFocus,
    width: visible ? width : 0,
    focused: Boolean(visible && focused),
  }
}

// Poll only while mounted. A status refresh must not re-render the transcript
// or retain a separate history snapshot for every background conversation.
function CatalogSidebar({
  catalog,
  listeners,
  ...props
}: Omit<React.ComponentProps<typeof SessionSidebar>, "sessions"> &
  Pick<Workspace, "catalog" | "listeners">) {
  const [sessions, setSessions] = useState<SidebarSession[]>([])
  useEffect(() => {
    const scan = () => setSessions(catalog.list())
    const update = () => setSessions(catalog.list(false))
    listeners.add(update)
    scan()
    const timer = setInterval(scan, 3000)
    return () => {
      listeners.delete(update)
      clearInterval(timer)
    }
  }, [catalog, listeners])
  return <SessionSidebar {...props} sessions={sessions} />
}
