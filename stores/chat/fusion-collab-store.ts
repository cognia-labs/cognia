/**
 * Live & post-turn status store for in-turn Router + Fusion collaboration
 * (`advisor` / `plan_execute`) running inside Cognia's AI SDK loop.
 *
 * Populated from synthetic sidecar `system` frames with `subtype: "fusion_collab"`.
 * Transient by design: drives the lightweight status strip above the composer
 * during execution and the expandable role-split usage capsule after settlement.
 */

import { create } from "zustand"

export interface FusionCollabRoleUsage {
  calls: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  missingUsageCalls: number
  providerId: string
  model: string
}

export type FusionCollabTerminalState = "running" | "completed" | "aborted" | "failed"

export interface FusionCollabSessionEntry {
  mode: "advisor" | "plan_execute"
  active: boolean
  terminalState: FusionCollabTerminalState
  activeRole: "planner" | "executor" | "advisor"
  phase: "plan" | "execute" | null
  lastEvent: string
  lastReason: string | null
  consultationsUsed: number
  maxConsultations: number
  handoffCount: number
  replanCycles: number
  maxReplanCycles: number
  allowedPaths: string[]
  requestedScopeExpansion: string[]
  roleUsage: {
    planner?: FusionCollabRoleUsage
    executor?: FusionCollabRoleUsage
    advisor?: FusionCollabRoleUsage
  }
  updatedAt: number
}

export interface FusionCollabState {
  bySession: Record<string, FusionCollabSessionEntry>
  applyEvent: (sessionId: string, rawEvent: Record<string, unknown>, now?: number) => void
  settle: (
    sessionId: string,
    terminalState?: Exclude<FusionCollabTerminalState, "running">,
    reason?: string,
    now?: number
  ) => void
  clear: (sessionId: string) => void
}

function asRoleUsage(value: unknown): FusionCollabRoleUsage | undefined {
  if (!value || typeof value !== "object") return undefined
  const r = value as Record<string, unknown>
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0)
  return {
    calls: num(r.calls),
    inputTokens: num(r.inputTokens),
    outputTokens: num(r.outputTokens),
    cacheReadTokens: num(r.cacheReadTokens),
    cacheWriteTokens: num(r.cacheWriteTokens),
    missingUsageCalls: num(r.missingUsageCalls),
    providerId: typeof r.providerId === "string" ? r.providerId : "",
    model: typeof r.model === "string" ? r.model : "",
  }
}

function parseRoleUsageMap(raw: unknown): FusionCollabSessionEntry["roleUsage"] | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const rec = raw as Record<string, unknown>
  const planner = asRoleUsage(rec.planner)
  const executor = asRoleUsage(rec.executor)
  const advisor = asRoleUsage(rec.advisor)
  if (!planner && !executor && !advisor) return undefined
  return {
    ...(planner ? { planner } : {}),
    ...(executor ? { executor } : {}),
    ...(advisor ? { advisor } : {}),
  }
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.filter((item): item is string => typeof item === "string" && item.length > 0)
}

export const useFusionCollabStore = create<FusionCollabState>()((set) => ({
  bySession: {},
  applyEvent: (sessionId, rawEvent, now = Date.now()) =>
    set((state) => {
      if (!sessionId) return state
      const mode =
        rawEvent.mode === "advisor" || rawEvent.mode === "plan_execute" ? rawEvent.mode : null
      if (!mode) return state
      const prev = state.bySession[sessionId]
      const eventName = typeof rawEvent.event === "string" ? rawEvent.event : "update"
      const isReset =
        eventName === "session_started" ||
        (eventName === "phase_changed" && !rawEvent.reason && (!prev || !prev.active))
      // Ignore late out-of-order frames arriving after a turn has already settled
      // unless a brand-new turn begins (`isReset`).
      if (!isReset && prev && !prev.active && eventName !== "turn_summary") {
        return state
      }
      const base: FusionCollabSessionEntry =
        !isReset && prev && prev.mode === mode
          ? prev
          : {
              mode,
              active: true,
              terminalState: "running",
              activeRole: mode === "plan_execute" ? "planner" : "executor",
              phase: mode === "plan_execute" ? "plan" : null,
              lastEvent: eventName,
              lastReason: null,
              consultationsUsed: 0,
              maxConsultations:
                typeof rawEvent.maxConsultations === "number" ? rawEvent.maxConsultations : 3,
              handoffCount: 0,
              replanCycles: 0,
              maxReplanCycles:
                typeof rawEvent.maxReplanCycles === "number" ? rawEvent.maxReplanCycles : 3,
              allowedPaths: [],
              requestedScopeExpansion: [],
              roleUsage: {},
              updatedAt: now,
            }

      const activeRole =
        rawEvent.activeRole === "planner" ||
        rawEvent.activeRole === "executor" ||
        rawEvent.activeRole === "advisor"
          ? rawEvent.activeRole
          : base.activeRole
      const phase =
        rawEvent.phase === "plan" || rawEvent.phase === "execute" ? rawEvent.phase : base.phase
      const parsedUsage = parseRoleUsageMap(rawEvent.roleUsage)
      const consultationsUsed =
        typeof rawEvent.consultationsUsed === "number"
          ? rawEvent.consultationsUsed
          : eventName === "advisor_consulted" && typeof rawEvent.consultationIndex === "number"
            ? Math.max(base.consultationsUsed, rawEvent.consultationIndex)
            : base.consultationsUsed
      const nextReason =
        typeof rawEvent.reason === "string"
          ? rawEvent.reason
          : eventName === "advisor_consulted" && typeof rawEvent.status === "string"
            ? `advisor_${rawEvent.status}`
            : base.lastReason

      const next: FusionCollabSessionEntry = {
        ...base,
        active: eventName === "turn_summary" ? false : true,
        terminalState: eventName === "turn_summary" ? "completed" : "running",
        activeRole,
        phase,
        lastEvent: eventName,
        lastReason: nextReason,
        consultationsUsed,
        maxConsultations:
          typeof rawEvent.maxConsultations === "number"
            ? rawEvent.maxConsultations
            : base.maxConsultations,
        handoffCount:
          typeof rawEvent.handoffCount === "number" ? rawEvent.handoffCount : base.handoffCount,
        replanCycles:
          typeof rawEvent.replanCycles === "number" ? rawEvent.replanCycles : base.replanCycles,
        maxReplanCycles:
          typeof rawEvent.maxReplanCycles === "number"
            ? rawEvent.maxReplanCycles
            : base.maxReplanCycles,
        allowedPaths: asStringArray(rawEvent.allowedPaths) ?? base.allowedPaths,
        // Clear previous scope-expansion requests once a new handoff resumes execution.
        requestedScopeExpansion:
          asStringArray(rawEvent.requestedScopeExpansion) ??
          (nextReason === "handoff" ? [] : base.requestedScopeExpansion),
        roleUsage: parsedUsage ? { ...base.roleUsage, ...parsedUsage } : base.roleUsage,
        updatedAt: now,
      }

      return { bySession: { ...state.bySession, [sessionId]: next } }
    }),
  settle: (sessionId, terminalState = "aborted", reason, now = Date.now()) =>
    set((state) => {
      const existing = state.bySession[sessionId]
      if (!existing || !existing.active) return state
      return {
        bySession: {
          ...state.bySession,
          [sessionId]: {
            ...existing,
            active: false,
            terminalState,
            lastReason: reason ?? existing.lastReason,
            updatedAt: now,
          },
        },
      }
    }),
  clear: (sessionId) =>
    set((state) => {
      if (!(sessionId in state.bySession)) return state
      const bySession = { ...state.bySession }
      delete bySession[sessionId]
      return { bySession }
    }),
}))

export function useFusionCollab(
  sessionId: string | null | undefined
): FusionCollabSessionEntry | null {
  return useFusionCollabStore((state) => (sessionId ? (state.bySession[sessionId] ?? null) : null))
}
