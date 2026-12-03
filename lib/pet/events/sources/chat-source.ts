// Chat lifecycle → pet events. Watches per-session status in `useChatStore`
// rather than the focused-session projection so switching focus from a
// streaming session to an idle one never fabricates a completed-turn `review`
// (F2), projects already-running turns on mount with 0 XP (F33), and honors
// `chatTurnOutcome` so Stop/interrupted turns never award `review` XP (F32).

import { chatTurnOutcomeOf, type ChatTurnOutcomeState } from "@/lib/chat/continuation"
import { useChatStore } from "@/stores/chat/chat-store"
import type { ChatStatus } from "@/stores/chat/chat-store"
import type { PetEmit } from "../pet-event-bus"

const FALLBACK_SESSION_KEY = "__active__"

interface SessionMessageLike {
  id?: string
  role?: string
  metadata?: unknown
}

interface ChatSessionSnapshotSlice {
  status: ChatStatus
  activeTurnMessageId?: string | null
  messages?: readonly SessionMessageLike[]
}

type ChatStatusStoreSlice = {
  activeSessionId?: string | null
  status: ChatStatus
  activeTurnMessageId?: string | null
  messages?: readonly SessionMessageLike[]
  sessions?: Record<string, ChatSessionSnapshotSlice>
}

interface TrackedSessionState {
  status: ChatStatus
  activeTurnMessageId: string | null
}

function resolveSettledTurnOutcome(
  slice: ChatSessionSnapshotSlice | undefined,
  prevActiveTurnMessageId: string | null
): ChatTurnOutcomeState | undefined {
  const messages = slice?.messages
  if (!messages || messages.length === 0) return undefined
  if (prevActiveTurnMessageId) {
    const anchor = messages.find(
      (message) => message.role === "user" && message.id === prevActiveTurnMessageId
    )
    const outcome = chatTurnOutcomeOf(anchor?.metadata)
    if (outcome) return outcome.state
  }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message?.role === "user") {
      return chatTurnOutcomeOf(message.metadata)?.state
    }
  }
  return undefined
}

export function chatStatusToEmit(
  status: ChatStatus,
  prev: ChatStatus,
  emit: PetEmit,
  sessionId?: string,
  turnOutcome?: ChatTurnOutcomeState
): void {
  if (status === prev) return
  const meta = sessionId ? { sessionId } : undefined
  switch (status) {
    case "streaming":
      emit({ source: "chat", kind: "thinking", ...(meta ? { meta } : {}) })
      break
    case "awaiting_approval":
      emit({ source: "chat", kind: "waiting", ...(meta ? { meta } : {}) })
      break
    case "error":
      emit({ source: "chat", kind: "error", ...(meta ? { meta } : {}) })
      break
    case "idle":
      if (prev === "streaming" || prev === "awaiting_approval") {
        if (turnOutcome === "interrupted") {
          emit({ source: "chat", kind: "idle", ...(meta ? { meta } : {}) })
        } else if (turnOutcome === "failed") {
          emit({ source: "chat", kind: "error", ...(meta ? { meta } : {}) })
        } else {
          emit({ source: "chat", kind: "review", xp: 2, ...(meta ? { meta } : {}) })
        }
      } else {
        emit({ source: "chat", kind: "idle", ...(meta ? { meta } : {}) })
      }
      break
  }
}

function snapshotSessionStates(
  state: ChatStatusStoreSlice
): Map<string, { tracked: TrackedSessionState; slice?: ChatSessionSnapshotSlice }> {
  const map = new Map<string, { tracked: TrackedSessionState; slice?: ChatSessionSnapshotSlice }>()
  const sessions = state.sessions
  if (sessions) {
    for (const [id, slice] of Object.entries(sessions)) {
      if (slice) {
        map.set(id, {
          tracked: {
            status: slice.status,
            activeTurnMessageId: slice.activeTurnMessageId ?? null,
          },
          slice,
        })
      }
    }
  }
  if (state.activeSessionId && !map.has(state.activeSessionId)) {
    map.set(state.activeSessionId, {
      tracked: {
        status: state.status,
        activeTurnMessageId: state.activeTurnMessageId ?? null,
      },
      slice: {
        status: state.status,
        activeTurnMessageId: state.activeTurnMessageId,
        messages: state.messages,
      },
    })
  }
  if (map.size === 0) {
    map.set(FALLBACK_SESSION_KEY, {
      tracked: {
        status: state.status,
        activeTurnMessageId: state.activeTurnMessageId ?? null,
      },
      slice: {
        status: state.status,
        activeTurnMessageId: state.activeTurnMessageId,
        messages: state.messages,
      },
    })
  }
  return map
}

export function wireChatSource(emit: PetEmit): () => void {
  const initial = snapshotSessionStates(useChatStore.getState())
  let prevStates = new Map<string, TrackedSessionState>()
  for (const [id, entry] of initial) {
    prevStates.set(id, entry.tracked)
    // Project already-running or approval-waiting turns immediately when the
    // pet runtime starts mid-turn, without paying any historical reward (F33).
    if (entry.tracked.status === "streaming" || entry.tracked.status === "awaiting_approval") {
      const sessionId = id === FALLBACK_SESSION_KEY ? undefined : id
      chatStatusToEmit(entry.tracked.status, "idle", emit, sessionId)
    }
  }

  return useChatStore.subscribe((state) => {
    const nextSnapshot = snapshotSessionStates(state)
    const nextStates = new Map<string, TrackedSessionState>()

    for (const [id, entry] of nextSnapshot) {
      nextStates.set(id, entry.tracked)
      const prev = prevStates.get(id)
      const prevStatus = prev?.status ?? "idle"
      const sessionId = id === FALLBACK_SESSION_KEY ? undefined : id
      const outcome =
        entry.tracked.status === "idle" &&
        (prevStatus === "streaming" || prevStatus === "awaiting_approval")
          ? resolveSettledTurnOutcome(entry.slice, prev?.activeTurnMessageId ?? null)
          : undefined
      chatStatusToEmit(entry.tracked.status, prevStatus, emit, sessionId, outcome)
    }

    // If an active session was closed/removed without first transitioning to
    // idle, release its persistent radar entry without awarding completion XP.
    for (const [id, prev] of prevStates) {
      if (nextStates.has(id)) continue
      if (prev.status === "streaming" || prev.status === "awaiting_approval") {
        const sessionId = id === FALLBACK_SESSION_KEY ? undefined : id
        emit({ source: "chat", kind: "idle", ...(sessionId ? { meta: { sessionId } } : {}) })
      }
    }

    prevStates = nextStates
  })
}
