"use client"

/**
 * Keep the open conversation in lockstep with the selected chat scope — the
 * one rule both shells follow (desktop workspace and the phone shell).
 *
 * The scope lives in `useUIStore`, the active session in `useChatStore`; when
 * they disagree, whichever the user touched last wins (`planGuildReconcile`):
 * a team the user picks opens its latest conversation, a team with nothing in
 * it shows the welcome, a conversation opened elsewhere pulls the scope over,
 * a New-chat request (`chatHomeEpoch` newest) lands on the welcome and clears
 * the open one. A cold start resumes nothing (ADR-0270 §1): until a
 * conversation is chosen in this run the home is the welcome.
 *
 * Only conversations of the workspace that owns the chat pane are resumed. The
 * list may reach every workspace (grouping by workspace, a cross-workspace
 * search), and resuming a foreign row re-selects an id the pane cannot
 * resolve on every epoch update — a maximum-update-depth loop.
 */

import { useEffect, useMemo } from "react"
import type { ChatSession } from "@cognia/agent-config-types"
import { loggers } from "@cognia/logging"
import type { ActiveSessionState } from "@/hooks/chat/use-sessions"
import { isChatHomeActive, planGuildReconcile } from "@/lib/shell/guild-session-sync"
import { useChatStore } from "@/stores/chat"
import { useProjectStore } from "@/stores/project/project-store"
import { useUIStore } from "@/stores/ui"

const log = loggers.shell

export interface GuildSessionReconcileInput {
  /** False until the shell has mounted; nothing is decided before that. */
  enabled: boolean
  /** The shell's session list (`useSessions`). */
  sessions: readonly ChatSession[]
  /** The resolved active session row, or null. */
  activeSession: ChatSession | null
  /** `"pending"` while the active id has not been resolved to a row yet. */
  activeSessionState: ActiveSessionState
  /** Open a conversation (stamps the session epoch). */
  select: (sessionId: string) => void
}

export function useGuildSessionReconcile({
  enabled,
  sessions,
  activeSession,
  activeSessionState,
  select,
}: GuildSessionReconcileInput): void {
  const selectedGuild = useUIStore((s) => s.selectedGuild)
  const selectedGuildEpoch = useUIStore((s) => s.selectedGuildEpoch)
  const setSelectedGuild = useUIStore((s) => s.setSelectedGuild)
  const chatHomeEpoch = useUIStore((s) => s.chatHomeEpoch)
  const activeSessionEpoch = useChatStore((s) => s.activeSessionEpoch)
  const clearActiveSession = useChatStore((s) => s.clearActiveSession)
  const activeProjectId = useProjectStore((s) => s.activeProjectId)

  const paneSessions = useMemo(
    () =>
      activeProjectId
        ? sessions.filter((session) => !session.projectId || session.projectId === activeProjectId)
        : sessions,
    [sessions, activeProjectId]
  )

  useEffect(() => {
    if (!enabled) return
    const action = planGuildReconcile({
      guild: selectedGuild,
      guildWins: selectedGuildEpoch > activeSessionEpoch,
      activeSession,
      // `useSessions` resolves the active id against Dexie, not against the
      // (eventually-consistent) list, so a conversation that was just created
      // reconciles as itself instead of looking deleted for a render.
      activeSessionPending: activeSessionState === "pending",
      homeRequested: isChatHomeActive(chatHomeEpoch, selectedGuildEpoch, activeSessionEpoch),
      conversationChosen: activeSessionEpoch > 0,
      sessions: paneSessions,
    })
    switch (action.type) {
      case "none":
        break
      case "select":
        log.info("auto-select session", { sessionId: action.sessionId })
        select(action.sessionId)
        break
      case "clear":
        // A reconcile-driven clear must not stamp a nav epoch — doing so
        // would outrank the intent that produced it and bounce straight back.
        clearActiveSession()
        break
      case "sync-guild":
        log.info("auto guild-switch from active session", { target: action.guild })
        setSelectedGuild(action.guild)
        break
    }
  }, [
    enabled,
    selectedGuild,
    selectedGuildEpoch,
    chatHomeEpoch,
    activeSessionEpoch,
    paneSessions,
    activeSession,
    activeSessionState,
    select,
    clearActiveSession,
    setSelectedGuild,
  ])
}
