import { randomUUID } from "node:crypto"
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { realTranscriptFs, type TranscriptFs } from "../../../agent/transcript"
import { forkTranscript } from "../../../agent/transcript-cut"
import { resolveWorkspaceConfig } from "../../../config/load"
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
  /**
   * The pane's identity for its whole life: the React key, and the key of its
   * owner, its session registration and the launch request. Positions shift
   * when an earlier pane closes; this never does.
   */
  paneKey: string
  sessionId: string
  config: ResolvedConfig
  trusted: boolean
  replay?: boolean
  /** A prompt to send once the replayed session has resumed (a launch prompt that followed it). */
  launchPrompt?: string
}

type Owner = {
  dispatch: React.Dispatch<TuiAction>
  close: () => Promise<void>
  config?: ResolvedConfig
  trusted?: boolean
}

interface WorkspaceViewState {
  panes: Pane[]
  /** The paneKey of the pane that paints and receives keystrokes. */
  selected: string
  previous?: string
}

/** The launch pane's key: the `--continue`/`--resume`/prompt request belongs to it alone. */
export const LAUNCH_PANE_KEY = "pane-0"

/** A pane survives /clear and /resume, so its position is independent of the
 * current session id. Only the selected pane paints or receives keystrokes. */
export function useSessionWorkspace(
  first: Omit<Pane, "paneKey">,
  home: string,
  persistent: boolean,
  mintId: () => string
) {
  const size = useTerminalSize()
  const seqRef = useRef(1)
  // Merge `panes` and `selected` into ONE state object so consecutive `open()`
  // calls never suffer stale-closure races.
  const [view, setView] = useState<WorkspaceViewState>(() => ({
    panes: [{ ...first, paneKey: LAUNCH_PANE_KEY }],
    selected: LAUNCH_PANE_KEY,
  }))
  const select = useCallback((paneKey: string) => {
    setView((cur) => {
      if (cur.selected === paneKey || !cur.panes.some((pane) => pane.paneKey === paneKey))
        return cur
      return { ...cur, selected: paneKey, previous: cur.selected }
    })
  }, [])
  const [recent, setRecent] = useState(false)
  const [compact, setCompact] = useState(false)
  const [folded, setFolded] = useState(new Set<string>())
  /** Each mounted pane's controls, by paneKey. */
  const [owners] = useState(() => new Map<string, Owner>())
  /** Which pane shows each session, sessionId → paneKey. */
  const [ids] = useState(() => new Map<string, string>())
  const [catalog] = useState(() => createSidebarCatalog(home, persistent))
  /** A message-text search hit waiting for its session to come on screen. */
  const [findOnOpen, setFindOnOpen] = useState<{ sessionId: string; query: string }>()
  const [listeners] = useState(() => new Set<() => void>())
  const refresh = useCallback(() => listeners.forEach((notify) => notify()), [listeners])
  useEffect(() => () => catalog.close(), [catalog])

  const open = useCallback(
    (sessionId: string, config: ResolvedConfig, workspace?: string, launchPrompt?: string) => {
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
        config: cwd === config.cwd ? config : resolveWorkspaceConfig(home, cwd, config, trusted),
        trusted,
        replay: workspace !== undefined,
        ...(launchPrompt ? { launchPrompt } : {}),
      }
      setView((cur) => ({
        panes: [...cur.panes, pane],
        selected: paneKey,
        previous: cur.selected,
      }))
    },
    [home, ids, select]
  )

  /**
   * Close the pane that shows `sessionId`, tearing down its session.
   *
   * The last pane is replaced, not kept: its owner is closed for good (a closed
   * agent drops every later send), so leaving the pane on screen left a
   * composer that accepted input and sent nothing. A fresh session in the same
   * project takes its place instead.
   */
  const closePane = useCallback(
    async (sessionId: string) => {
      const paneKey = ids.get(sessionId)
      if (paneKey === undefined) return
      const owner = owners.get(paneKey)
      const replacement = { paneKey: `pane-${seqRef.current++}`, sessionId: mintId() }
      try {
        await owners.get(paneKey)?.close()
      } catch {
        // Best-effort teardown: the pane goes either way.
      }
      setView((cur) => {
        const index = cur.panes.findIndex((pane) => pane.paneKey === paneKey)
        if (index < 0) return cur
        const closed = cur.panes[index]!
        const rest = cur.panes.filter((pane) => pane.paneKey !== paneKey)
        if (rest.length === 0) {
          const fresh: Pane = {
            ...replacement,
            config: owner?.config ?? closed.config,
            trusted: owner?.trusted ?? closed.trusted,
          }
          return { panes: [fresh], selected: fresh.paneKey }
        }
        const selected =
          cur.selected === paneKey ? rest[Math.min(index, rest.length - 1)]!.paneKey : cur.selected
        const previous =
          cur.previous === paneKey || cur.previous === selected ? undefined : cur.previous
        return { panes: rest, selected, ...(previous ? { previous } : {}) }
      })
      refresh()
    },
    [ids, mintId, owners, refresh]
  )

  const shutdown = useCallback(async () => {
    await Promise.all([...owners.values()].map((owner) => owner.close()))
  }, [owners])

  // Changes to the single physical terminal must not close another pane's modal.
  const syncTerminal = useCallback(
    (source: string, patch: Partial<ResolvedConfig>) => {
      for (const [paneKey, owner] of owners) {
        if (paneKey !== source) owner.dispatch({ type: "SET_CONFIG_PATCH", patch })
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
    findOnOpen,
    setFindOnOpen,
    listeners,
    refresh,
    open,
    closePane,
    shutdown,
    syncTerminal,
  }
}

export type Workspace = ReturnType<typeof useSessionWorkspace>

/** How a fork branches off its source (see `forkSession`). */
export interface SessionBranch {
  /** Carry only the first this-many user turns of the source. All of them when omitted. */
  keepUserTurns?: number
  /** Send this in the new session once it has opened. */
  prompt?: string
}

export function useSessionSidebar({
  workspace,
  paneKey,
  state,
  dispatch,
  close,
  fullscreen,
  status,
  persist,
  mintId,
  shortcut,
  onCopyId,
  transcriptFs = realTranscriptFs,
}: {
  workspace: Workspace
  paneKey: string
  state: TuiState
  dispatch: React.Dispatch<TuiAction>
  close: Owner["close"]
  fullscreen: boolean
  status: SidebarSession["status"]
  persist: (key: string, value: string) => boolean
  mintId: () => string
  shortcut: string
  onCopyId: (id: string) => void
  /** Where the sessions keep their transcripts: the in-memory store under `--no-session`. */
  transcriptFs?: TranscriptFs
}) {
  const { home, owners, ids, catalog, listeners, refresh, open, size, syncTerminal } = workspace
  // A Host id belongs to a different store and may match a local transcript.
  const [attachedKey] = useState(() => randomUUID())
  const { config, phase } = state
  const sessionId = state.attached ? attachedKey : state.sessionId
  const { cwd, locale } = config
  const active = workspace.selected === paneKey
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
    owners.set(paneKey, { dispatch, close, config, trusted: phase !== "startup" })
    return () => {
      owners.delete(paneKey)
    }
  }, [owners, paneKey, dispatch, close, config, phase])

  // Keyed by the stable paneKey: closing an earlier pane shifts this pane's
  // position but must not unregister its session (that emptied the sidebar).
  useEffect(() => {
    ids.set(sessionId, paneKey)
    return () => {
      if (ids.get(sessionId) === paneKey) ids.delete(sessionId)
      catalog.remove(sessionId)
    }
  }, [ids, paneKey, sessionId, catalog])

  // Host projection replaces a sidebar row, but leaves its local runner alive.
  // Tie the writer lifetime to the local conversation, independent of the row.
  const writerId = state.parkedSessionId ?? state.sessionId
  useEffect(() => () => catalog.releaseWriter(writerId, paneKey), [catalog, writerId, paneKey])

  useEffect(() => {
    if (phase !== "chat") return
    catalog.publish({
      sessionId,
      ...(state.attached ? { attachedId: state.sessionId, parkedSessionId: writerId } : {}),
      workspace: cwd,
      title,
      updatedAt: Date.now(),
      status,
      branch: readGitBranch(cwd) ?? undefined,
    })
    refresh()
  }, [
    catalog,
    cwd,
    phase,
    title,
    status,
    sessionId,
    refresh,
    state.attached,
    state.sessionId,
    writerId,
  ])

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
        syncTerminal(paneKey, { sidebar: enabled })
        if (!persist("sidebar", String(enabled)))
          dispatch({ type: "NOTICE", message: t("sidebar.unsaved") })
      }
      if (enabled && !width) dispatch({ type: "NOTICE", message: t("sidebar.narrow") })
      setFocus(enabled && !!width)
    },
    [config.sidebar, dispatch, paneKey, persist, syncTerminal, t, width]
  )

  const selectSession = (id: string, find?: string) => {
    setFocus(false)
    // Found by what was said: the find bar lands on it once it is on screen.
    const landOn = () => {
      if (find) workspace.setFindOnOpen({ sessionId: id, query: find })
    }
    if (ids.has(id)) {
      landOn()
      open(id, config)
      return
    }
    const item = catalog.lookup(id)
    if (item.held) {
      dispatch({ type: "NOTICE", message: t("sidebar.inUse") })
      return
    }
    try {
      landOn()
      open(id, config, item.workspace ?? cwd)
    } catch (error) {
      dispatch({
        type: "NOTICE",
        severity: "error",
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const deleteSession = async (id: string) => {
    // Checked again at deletion time, not from the row focused earlier.
    if (catalog.lookup(id).held) {
      dispatch({ type: "NOTICE", message: t("sidebar.deleteInUse") })
      return
    }
    // A pane of ours closes first, so its teardown cannot write the transcript
    // back after the file is gone.
    if (ids.has(id)) await workspace.closePane(id)
    catalog.releaseWriter(id)
    const deleted = catalog.delete(id, transcriptFs)
    if (!deleted.ok) {
      dispatch({
        type: "NOTICE",
        severity: "error",
        message:
          deleted.reason === "in-use"
            ? t("sidebar.deleteInUse")
            : t("sidebar.deleteFailed", { detail: deleted.detail }),
      })
    }
    refresh()
  }

  /**
   * Branch session `id` into a new session and open it in a pane of its own.
   * The source is only read: its transcript, its pane and its runtime
   * conversation stay as they are. `keepUserTurns` carries only the history
   * before that user turn (an edited earlier message branches off right before
   * itself), and `prompt` is sent in the new session once it has opened. Says
   * why when the session cannot be branched; returns whether a pane opened.
   */
  const forkSession = useCallback(
    (id: string, branch: SessionBranch = {}): boolean => {
      const nextId = mintId()
      const source = catalog.lookup(id)
      let forked: ReturnType<typeof forkTranscript>
      try {
        forked = forkTranscript(home, id, nextId, transcriptFs, branch.keepUserTurns)
      } catch (error) {
        dispatch({
          type: "NOTICE",
          severity: "error",
          message: t("sidebar.forkFailed", {
            detail: error instanceof Error ? error.message : String(error),
          }),
        })
        return false
      }
      // A branch before the first message carries no history: the new session
      // simply starts with the prompt, with nothing to replay.
      const fresh = !forked.ok && forked.reason === "empty" && branch.keepUserTurns === 0
      if (!forked.ok && !fresh) {
        dispatch({
          type: "NOTICE",
          severity: "error",
          message:
            forked.reason === "native-entry-missing"
              ? t("sidebar.forkNativeEntryMissing")
              : forked.reason === "empty"
                ? t("sidebar.forkEmpty")
                : t("sidebar.forkFailed", { detail: nextId }),
        })
        return false
      }
      setFocus(false)
      // Opened in the source's project and replayed, like opening the source.
      if (fresh) open(nextId, config, undefined, branch.prompt)
      else open(nextId, config, source.workspace ?? cwd, branch.prompt)
      refresh()
      return true
    },
    [catalog, config, cwd, dispatch, home, mintId, open, refresh, t, transcriptFs]
  )

  // A message-text hit asked for this session: hand its query to the find bar
  // once the session is in front with its conversation loaded (a resume
  // lands its cells after the pane opens).
  const { findOnOpen, setFindOnOpen } = workspace
  const pendingFind =
    findOnOpen?.sessionId === sessionId &&
    active &&
    state.cells.some((cell) => cell.kind !== "notice")
      ? findOnOpen.query
      : undefined
  const requestFind = useCallback(
    (id: string, query: string) => setFindOnOpen({ sessionId: id, query }),
    [setFindOnOpen]
  )
  const clearFind = useCallback(() => setFindOnOpen(undefined), [setFindOnOpen])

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
      onDelete={(id) => void deleteSession(id)}
      onFork={(id) => void forkSession(id)}
      onClosePane={(id) => {
        void workspace.closePane(id)
      }}
      onClose={() => sidebar("off")}
    />
  ) : null
  return {
    panel,
    sidebar,
    /**
     * Where a session lives and whether another process writes it: a peer
     * terminal shows it live, or a headless run holds its writer lease. Every
     * way of opening a session here (the sidebar, `/resume`, `/sessions`,
     * `/continue`, `--resume`) asks this, so two processes never append to one
     * transcript.
     */
    lookup: catalog.lookup,
    /** Branch a session into a new pane, leaving the source as it is (`forkSession`). */
    fork: forkSession,
    /** Search what past sessions said; absent when no sessions are saved. */
    searchBodies: catalog.searchBodies,
    /** Ask for the find bar to land on `query` once `id` is on screen. */
    findOnOpen: requestFind,
    /** The query a message-text hit left for this pane's find bar, until taken. */
    pendingFind,
    /** Take `pendingFind`: the find bar has it now. */
    clearFind,
    controls,
    setFocus,
    width: visible ? width : 0,
    focused: Boolean(visible && focused),
  }
}

// Poll only while mounted. A status refresh must not re-render the transcript
// or retain a separate history snapshot for every background conversation.
function sameSidebarSessions(
  prev: readonly SidebarSession[],
  next: readonly SidebarSession[]
): boolean {
  if (prev.length !== next.length) return false
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]!
    const b = next[i]!
    if (
      a.sessionId !== b.sessionId ||
      a.title !== b.title ||
      a.status !== b.status ||
      a.updatedAt !== b.updatedAt ||
      a.unread !== b.unread ||
      a.pinned !== b.pinned ||
      a.archived !== b.archived ||
      a.branch !== b.branch ||
      a.workspace !== b.workspace ||
      a.attachedId !== b.attachedId ||
      a.remote !== b.remote
    ) {
      return false
    }
  }
  return true
}

function CatalogSidebar({
  catalog,
  listeners,
  ...props
}: Omit<React.ComponentProps<typeof SessionSidebar>, "sessions"> &
  Pick<Workspace, "catalog" | "listeners">) {
  const [sessions, setSessions] = useState<SidebarSession[]>([])
  useEffect(() => {
    // Paint what is already known (this terminal's panes, the last scan) at
    // once, then rescan in the background: a cold or long history is read in
    // slices that keep keystrokes flowing, and one rescan runs at a time.
    const controller = new AbortController()
    let scanning = false
    const update = () => {
      const next = catalog.list()
      setSessions((prev) => (sameSidebarSessions(prev, next) ? prev : next))
    }
    const scan = async () => {
      if (scanning) return
      scanning = true
      try {
        await catalog.refresh(controller.signal)
        // Read the rows when the scan lands, not the ones it started with: a
        // pane may have changed its unread or title state while it ran.
        if (!controller.signal.aborted) update()
      } catch {
        // Aborted on unmount; an unreadable directory keeps the last rows.
      } finally {
        scanning = false
      }
    }
    listeners.add(update)
    update()
    void scan()
    const timer = setInterval(() => void scan(), 3000)
    return () => {
      controller.abort()
      listeners.delete(update)
      clearInterval(timer)
    }
  }, [catalog, listeners])
  return <SessionSidebar {...props} sessions={sessions} searchBodies={catalog.searchBodies} />
}
