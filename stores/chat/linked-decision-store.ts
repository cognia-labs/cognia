/**
 * The decision a tapped notification named, per conversation.
 *
 * Written when a `/?session=…&decision=…` link reaches its conversation and
 * read by whatever shows that conversation's pending decisions, so the one the
 * person tapped comes first. Not persisted: a tap belongs to the visit it
 * opened, and an entry whose decision is gone matches nothing.
 */

import { create } from "zustand"

export interface LinkedDecision {
  /** The Host's decision id (`<runId>:<requestId>`). */
  decisionId: string
}

interface LinkedDecisionState {
  bySession: Record<string, LinkedDecision>
  /** Record a tap. Tapping the same notification again is a new tap. */
  link: (sessionId: string, decisionId: string) => void
}

export const useLinkedDecisionStore = create<LinkedDecisionState>((set) => ({
  bySession: {},
  link: (sessionId, decisionId) =>
    set((s) => ({ bySession: { ...s.bySession, [sessionId]: { decisionId } } })),
}))

/** The last tap for this conversation; a new object for each one. */
export function useLinkedDecision(sessionId: string): LinkedDecision | null {
  return useLinkedDecisionStore((s) => s.bySession[sessionId] ?? null)
}
