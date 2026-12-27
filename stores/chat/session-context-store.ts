"use client"

/**
 * Per-session cache + durable Dexie bridge for conversation context snapshots
 * (`SdkContextUsage` live breakdowns + latest-turn `windowUsage`).
 *
 * Solving the "switching conversations loses context" defect requires two
 * things:
 *  1. Sharing one per-session snapshot across all 5 UI surfaces (6 mount sites)
 *     instead of mounting isolated component-local `useState(null)` hooks that
 *     wipe on every `sessionId` change.
 *  2. Hydrating lazily from Dexie (`sessionState.contextSnapshot`, with
 *     `sessionUsage`'s newest row as a durable `windowUsage` fallback when
 *     messages are unloaded — Companion timeline mode, cold-history preview,
 *     or after LRU slice eviction).
 */

import { useEffect } from "react"
import { create } from "zustand"
import type { SdkContextUsage } from "@cognia/agent-config-types"
import type { UsageInfo } from "@/lib/chat/sdk-message-adapter"
import type { PersistedSessionContextSnapshot } from "@/lib/db/session-state"

export interface SessionContextSnapshotPatch {
  sdkUsage?: SdkContextUsage | null
  windowUsage?: UsageInfo | null
  modelId?: string
  providerId?: string
  updatedAt?: number
}

interface SessionContextState {
  snapshots: Record<string, PersistedSessionContextSnapshot>
  hydrated: Record<string, boolean>
  recordSnapshot: (
    sessionId: string,
    patch: SessionContextSnapshotPatch,
    opts?: { persist?: boolean }
  ) => void
  hydrateSession: (sessionId: string) => Promise<void>
  clearSession: (sessionId: string) => void
  reset: () => void
}

const inflightHydrations = new Map<string, Promise<void>>()

function mergeSnapshot(
  prev: PersistedSessionContextSnapshot | undefined,
  patch: SessionContextSnapshotPatch
): PersistedSessionContextSnapshot {
  const next: PersistedSessionContextSnapshot = {
    ...(prev ?? {}),
    ...(patch.modelId !== undefined ? { modelId: patch.modelId } : {}),
    ...(patch.providerId !== undefined ? { providerId: patch.providerId } : {}),
    updatedAt: patch.updatedAt ?? Date.now(),
  }
  if (patch.sdkUsage === null) delete next.sdkUsage
  else if (patch.sdkUsage !== undefined) next.sdkUsage = patch.sdkUsage
  if (patch.windowUsage === null) delete next.windowUsage
  else if (patch.windowUsage !== undefined) next.windowUsage = patch.windowUsage
  return next
}

/** Synthesize a `UsageInfo` window fallback from the newest persisted `sessionUsage` row. */
function windowUsageFromRow(row: {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  contextTokens?: number
  contextInputTokens?: number
  contextWindow?: number
  autoCompactThreshold?: number
  costUsd: number
  durationMs: number
  reasoningTokens?: number
}): UsageInfo | undefined {
  const hasAny =
    row.contextTokens !== undefined ||
    row.contextInputTokens !== undefined ||
    row.inputTokens > 0 ||
    row.outputTokens > 0 ||
    row.cacheReadTokens > 0 ||
    row.cacheCreationTokens > 0
  if (!hasAny) return undefined
  return {
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cacheReadInputTokens: row.cacheReadTokens,
    cacheCreationInputTokens: row.cacheCreationTokens,
    ...(row.contextTokens !== undefined ? { contextTokens: row.contextTokens } : {}),
    ...(row.contextInputTokens !== undefined ? { contextInputTokens: row.contextInputTokens } : {}),
    ...(row.contextWindow !== undefined ? { contextWindow: row.contextWindow } : {}),
    ...(row.autoCompactThreshold !== undefined
      ? { autoCompactThreshold: row.autoCompactThreshold }
      : {}),
    ...(row.reasoningTokens !== undefined ? { reasoningTokens: row.reasoningTokens } : {}),
    ...(row.costUsd > 0 ? { totalCostUsd: row.costUsd } : {}),
    ...(row.durationMs > 0 ? { durationMs: row.durationMs } : {}),
  }
}

export const useSessionContextStore = create<SessionContextState>()((set, get) => ({
  snapshots: {},
  hydrated: {},

  recordSnapshot: (sessionId, patch, opts) => {
    if (!sessionId) return
    const now = patch.updatedAt ?? Date.now()
    const normalizedPatch = { ...patch, updatedAt: now }
    set((state) => ({
      snapshots: {
        ...state.snapshots,
        [sessionId]: mergeSnapshot(state.snapshots[sessionId], normalizedPatch),
      },
      hydrated: { ...state.hydrated, [sessionId]: true },
    }))
    if (opts?.persist !== false) {
      void import("@/lib/db/session-state")
        .then(({ setSessionContextSnapshot }) =>
          setSessionContextSnapshot(sessionId, normalizedPatch)
        )
        .catch(() => {
          // Best-effort durable mirror; in-memory cache stays authoritative.
        })
    }
  },

  hydrateSession: async (sessionId) => {
    if (!sessionId) return
    if (get().hydrated[sessionId]) return
    const existing = inflightHydrations.get(sessionId)
    if (existing) return existing

    const task = (async () => {
      try {
        const [{ getSessionState }, { listUsageForSession }] = await Promise.all([
          import("@/lib/db/session-state"),
          import("@/lib/db/session-usage"),
        ])
        const [stateRow, usageRows] = await Promise.all([
          getSessionState(sessionId).catch(() => undefined),
          listUsageForSession(sessionId).catch(() => []),
        ])
        const persisted = stateRow?.contextSnapshot
        const latestRow = usageRows.length > 0 ? usageRows[usageRows.length - 1] : undefined
        const rowWindowUsage = latestRow ? windowUsageFromRow(latestRow) : undefined

        set((state) => {
          const current = state.snapshots[sessionId]
          const next: PersistedSessionContextSnapshot | undefined =
            current || persisted || rowWindowUsage
              ? {
                  // Persisted Dexie snapshot provides the durable base; any
                  // newer in-memory update that landed during hydration wins.
                  ...(rowWindowUsage
                    ? {
                        windowUsage: rowWindowUsage,
                        modelId: latestRow?.model,
                        providerId: latestRow?.providerId,
                        updatedAt: latestRow?.at ?? 0,
                      }
                    : {}),
                  ...(persisted ?? {}),
                  ...(current && (!persisted || current.updatedAt >= persisted.updatedAt)
                    ? current
                    : {}),
                  updatedAt: Math.max(
                    current?.updatedAt ?? 0,
                    persisted?.updatedAt ?? 0,
                    latestRow?.at ?? 0
                  ),
                }
              : undefined
          return {
            hydrated: { ...state.hydrated, [sessionId]: true },
            ...(next ? { snapshots: { ...state.snapshots, [sessionId]: next } } : {}),
          }
        })
      } catch {
        set((state) => ({ hydrated: { ...state.hydrated, [sessionId]: true } }))
      } finally {
        inflightHydrations.delete(sessionId)
      }
    })()

    inflightHydrations.set(sessionId, task)
    return task
  },

  clearSession: (sessionId) =>
    set((state) => {
      if (!(sessionId in state.snapshots) && !(sessionId in state.hydrated)) return state
      const snapshots = { ...state.snapshots }
      const hydrated = { ...state.hydrated }
      delete snapshots[sessionId]
      delete hydrated[sessionId]
      return { snapshots, hydrated }
    }),

  reset: () => {
    inflightHydrations.clear()
    set({ snapshots: {}, hydrated: {} })
  },
}))

/**
 * Subscribe to `sessionId`'s cached + Dexie-hydrated context snapshot.
 * Immediately returns any cached snapshot on conversation switch without
 * flashing `null`, and triggers a single coalesced Dexie hydration on first
 * visit.
 */
export function useSessionContextSnapshot(
  sessionId: string | null | undefined
): PersistedSessionContextSnapshot | null {
  const snapshot = useSessionContextStore((s) =>
    sessionId ? (s.snapshots[sessionId] ?? null) : null
  )
  const isHydrated = useSessionContextStore((s) =>
    sessionId ? Boolean(s.hydrated[sessionId]) : true
  )
  useEffect(() => {
    if (!sessionId || isHydrated) return
    void useSessionContextStore.getState().hydrateSession(sessionId)
  }, [sessionId, isHydrated])
  return snapshot
}
