// Terminal activity → pet events. Tracks per-session status so already-running
// commands project immediately on mount (F33), non-zero exit codes emit `error`
// with 0 XP instead of celebrating success, and interrupted/killed shells release
// active work state as `idle` with 0 XP (F47).

import { useTerminalStore, type TerminalTabStatus } from "@/stores/terminal/terminal-store"
import type { PetEmit } from "../pet-event-bus"

interface TerminalSessionSnapshot {
  status: TerminalTabStatus
  exitCode?: number | null
  commands?: ReadonlyArray<{ exitCode?: number | null }>
}

export function anyTerminalRunning(): boolean {
  return Object.values(useTerminalStore.getState().sessions).some((s) => s.status === "running")
}

function resolveTerminalExitCode(session: TerminalSessionSnapshot): number | null | undefined {
  if (session.status === "exited" && session.exitCode !== undefined) {
    return session.exitCode
  }
  const lastCommand = session.commands?.[session.commands.length - 1]
  if (lastCommand && lastCommand.exitCode !== undefined) {
    return lastCommand.exitCode
  }
  return session.exitCode
}

export function wireTerminalSource(emit: PetEmit): () => void {
  const prevStatuses = new Map<string, TerminalTabStatus>()
  const initialSessions = useTerminalStore.getState().sessions as Record<
    string,
    TerminalSessionSnapshot | undefined
  >
  for (const [sessionId, session] of Object.entries(initialSessions)) {
    if (!session) continue
    prevStatuses.set(sessionId, session.status)
    if (session.status === "running") {
      emit({ source: "terminal", kind: "thinking", xp: 0, meta: { sessionId } })
    }
  }

  return useTerminalStore.subscribe((state) => {
    const sessions = state.sessions as Record<string, TerminalSessionSnapshot | undefined>
    const seen = new Set<string>()

    for (const [sessionId, session] of Object.entries(sessions)) {
      if (!session) continue
      seen.add(sessionId)
      const prev = prevStatuses.get(sessionId) ?? "idle"
      prevStatuses.set(sessionId, session.status)
      if (prev === session.status) continue

      if (session.status === "running") {
        emit({ source: "terminal", kind: "thinking", xp: 0, meta: { sessionId } })
      } else if (prev === "running") {
        const exitCode = resolveTerminalExitCode(session)
        if (typeof exitCode === "number" && exitCode !== 0) {
          emit({ source: "terminal", kind: "error", xp: 0, meta: { sessionId, exitCode } })
        } else if (exitCode === null) {
          emit({ source: "terminal", kind: "idle", xp: 0, meta: { sessionId } })
        } else {
          emit({
            source: "terminal",
            kind: "success",
            xp: 1,
            meta: { sessionId, ...(exitCode === 0 ? { exitCode: 0 } : {}) },
          })
        }
      }
    }

    for (const [sessionId, prev] of [...prevStatuses]) {
      if (seen.has(sessionId)) continue
      prevStatuses.delete(sessionId)
      if (prev === "running") {
        emit({ source: "terminal", kind: "idle", xp: 0, meta: { sessionId } })
      }
    }
  })
}
