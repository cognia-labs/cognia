"use client"

/**
 * Agent runtime selector, which picks the engine that drives the next chat turn.
 *
 * The choice is one `AgentRuntimeRef` (see `lib/ai/agent/runtime-catalog`):
 * Cognia's own runtime in the bundled sidecar, a locally configured external
 * agent process (Codex, Claude Code CLI, Gemini CLI, Cursor, custom), or a
 * configuration the paired host owns.
 *
 * Since ADR-0117 a "mode" is no longer one flat id. It is a composition of
 * five axes (preset, permission, tool presentation, orchestration, runtime),
 * and it belongs to a SESSION rather than to the app.
 *
 * Since ADR-0268 §9 the session's choices live on its row
 * (`ChatSession.runtimeRef`, `ChatSession.composition`), so other devices and
 * paired clients see them. This store holds only:
 *
 *   - the device defaults a NEW thread starts from (`runtimeRef`,
 *     `defaultComposition`, and the last lane picked in each project), which
 *     are persisted to localStorage;
 *   - a cache of the rows' choices, so a component can read its lane
 *     synchronously. It is filled from rows this window reads
 *     (`lib/agent/session-runtime-choice.ts`) and never persisted;
 *   - each session's live external process link, which is device-local.
 *
 * Code that holds the row reads the row (`sessionRuntimeRef` and
 * `sessionComposition` in `lib/agent/session-runtime-choice.ts`); the cache is
 * for the renderer.
 */

import { create } from "zustand"
import { persist } from "zustand/middleware"
import { persistLocalStorage } from "@/stores/persist-storage"
import type { AgentCompositionSelectionV1 } from "@cognia/agent-config-types/agent-composition"
import { STANDARD_PRESET_ID } from "@/lib/agent/composition/preset-catalog"
import { builtinRuntimeRef, type AgentRuntimeRef } from "@/lib/ai/agent/runtime-catalog/types"
import { readNewChatDraft, useNewChatDraftStore } from "@/stores/chat/new-chat-draft-store"
import { newChatDraftLane } from "@/lib/chat/new-chat-draft"

export interface ExternalSessionLink {
  agentId: string
  sessionId: string
  host?: import("@/types/agent/external-agent-config-store").ExternalAgentConfigStamp
}

function linkMatchesRuntime(link: ExternalSessionLink | undefined, ref: AgentRuntimeRef): boolean {
  if (!link) return false
  return ref.kind === "external"
    ? !link.host && ref.agentId === link.agentId
    : ref.kind === "host" &&
        Boolean(link.host) &&
        ref.configId === link.agentId &&
        ref.revision === link.host?.revision &&
        ref.lifecycleGeneration === link.host?.lifecycleGeneration
}

interface AgentRuntimeState {
  /**
   * The lane a new thread starts on when its project has no earlier pick: the
   * new-chat surface's selector writes it.
   */
  runtimeRef: AgentRuntimeRef
  /** Whether a person ever picked {@link runtimeRef}; until then a new thread asks the device. */
  runtimeRefChosen: boolean
  /** The lane last picked in each project, which that project's next thread starts on. */
  projectRuntimeRefs: Record<string, AgentRuntimeRef>
  /** Cache of each row's `runtimeRef`. Never persisted: the row is the truth. */
  sessionRuntimeRefs: Record<string, AgentRuntimeRef>
  /** Live process identity for this device only; never persisted or synced. */
  sessionExternalLinks: Record<string, ExternalSessionLink>
  setSessionExternalLink: (chatSessionId: string, link: ExternalSessionLink | undefined) => void
  defaultComposition: AgentCompositionSelectionV1
  /** Cache of each row's `composition`. Never persisted: the row is the truth. */
  sessionCompositions: Record<string, AgentCompositionSelectionV1>

  /** Set the lane a NEW thread starts on. */
  setRuntimeRef: (ref: AgentRuntimeRef) => void
  /** Remember the lane picked in a project, for its next thread. */
  setProjectRuntimeRef: (projectId: string, ref: AgentRuntimeRef) => void
  setDefaultComposition: (selection: AgentCompositionSelectionV1) => void
  /**
   * Replace the cached choices of these rows with what the rows say. A row
   * without a choice drops its entry, so it reads the device default again.
   * The only cache write: `lib/agent/session-runtime-choice.ts` calls it for
   * rows it read and for choices it is writing.
   */
  rememberSessionChoices: (
    rows: readonly {
      id: string
      runtimeRef?: AgentRuntimeRef
      composition?: AgentCompositionSelectionV1
    }[]
  ) => void
}

/** A thread's lane before anyone picked one: Claude Code, the primary engine. */
const DEFAULT_RUNTIME_REF = builtinRuntimeRef("claude-agent-sdk")

function withoutStaleLinks(
  links: Record<string, ExternalSessionLink>,
  refOf: (sessionId: string) => AgentRuntimeRef
): Record<string, ExternalSessionLink> {
  return Object.fromEntries(
    Object.entries(links).filter(([id, link]) => linkMatchesRuntime(link, refOf(id)))
  )
}

export const useAgentRuntimeStore = create<AgentRuntimeState>()(
  persist(
    (set) => ({
      runtimeRef: DEFAULT_RUNTIME_REF,
      runtimeRefChosen: false,
      projectRuntimeRefs: {},
      sessionRuntimeRefs: {},
      sessionExternalLinks: {},
      defaultComposition: { presetId: STANDARD_PRESET_ID },
      sessionCompositions: {},

      setRuntimeRef: (runtimeRef) =>
        set((state) => ({
          runtimeRef,
          runtimeRefChosen: true,
          sessionExternalLinks: withoutStaleLinks(
            state.sessionExternalLinks,
            (id) => state.sessionRuntimeRefs[id] ?? runtimeRef
          ),
        })),
      setProjectRuntimeRef: (projectId, ref) =>
        set((state) =>
          JSON.stringify(state.projectRuntimeRefs[projectId]) === JSON.stringify(ref)
            ? state
            : { projectRuntimeRefs: { ...state.projectRuntimeRefs, [projectId]: ref } }
        ),
      setSessionExternalLink: (sessionId, link) =>
        set((state) => {
          const ref = selectRuntimeRefForSession(state, sessionId)
          // A late event from the previously selected runtime must not retarget
          // controls in the newly selected conversation lane.
          if (link && !linkMatchesRuntime(link, ref)) return state
          if (
            link &&
            state.sessionExternalLinks[sessionId]?.agentId === link.agentId &&
            state.sessionExternalLinks[sessionId]?.sessionId === link.sessionId &&
            JSON.stringify(state.sessionExternalLinks[sessionId]?.host) ===
              JSON.stringify(link.host)
          )
            return state
          const links = { ...state.sessionExternalLinks }
          if (link) links[sessionId] = link
          else delete links[sessionId]
          return { sessionExternalLinks: links }
        }),
      setDefaultComposition: (selection) => set({ defaultComposition: selection }),
      rememberSessionChoices: (rows) =>
        set((state) => {
          let refs = state.sessionRuntimeRefs
          let compositions = state.sessionCompositions
          for (const row of rows) {
            if (
              refs[row.id] !== row.runtimeRef &&
              JSON.stringify(refs[row.id]) !== JSON.stringify(row.runtimeRef)
            ) {
              refs = refs === state.sessionRuntimeRefs ? { ...refs } : refs
              if (row.runtimeRef) refs[row.id] = row.runtimeRef
              else delete refs[row.id]
            }
            if (
              compositions[row.id] !== row.composition &&
              JSON.stringify(compositions[row.id]) !== JSON.stringify(row.composition)
            ) {
              compositions =
                compositions === state.sessionCompositions ? { ...compositions } : compositions
              if (row.composition) compositions[row.id] = row.composition
              else delete compositions[row.id]
            }
          }
          if (refs === state.sessionRuntimeRefs && compositions === state.sessionCompositions)
            return state
          return {
            sessionRuntimeRefs: refs,
            sessionCompositions: compositions,
            sessionExternalLinks: withoutStaleLinks(
              state.sessionExternalLinks,
              (id) => refs[id] ?? state.runtimeRef
            ),
          }
        }),
    }),
    {
      name: "cognia-next.agent-runtime",
      storage: persistLocalStorage(),
      // 4: per-session choices moved onto the session row (ADR-0268 §9) and the
      // builtin lane names its engine. No migrate step: an older state falls
      // back to the defaults.
      version: 4,
      partialize: ({ runtimeRef, runtimeRefChosen, projectRuntimeRefs, defaultComposition }) => ({
        runtimeRef,
        runtimeRefChosen,
        projectRuntimeRefs,
        defaultComposition,
      }),
      // Only the device defaults come back. The row cache and the live process
      // links are this window's alone, even if a stored blob carries them.
      merge: (persisted, current) => {
        const stored = (persisted ?? {}) as Partial<AgentRuntimeState>
        return {
          ...current,
          ...(stored.runtimeRef ? { runtimeRef: stored.runtimeRef } : {}),
          ...(typeof stored.runtimeRefChosen === "boolean"
            ? { runtimeRefChosen: stored.runtimeRefChosen }
            : {}),
          ...(stored.projectRuntimeRefs ? { projectRuntimeRefs: stored.projectRuntimeRefs } : {}),
          ...(stored.defaultComposition ? { defaultComposition: stored.defaultComposition } : {}),
        }
      },
    }
  )
)

/**
 * The runtime a session's next turn runs on, as this window last read its row.
 *
 * Falls back to the device default for a row without a choice (one created
 * before the choice moved onto the row) or one this window has not read.
 * Code that holds the row should read the row instead
 * (`sessionRuntimeRef` in `lib/agent/session-runtime-choice.ts`).
 */
export function runtimeRefForSession(sessionId: string | undefined): AgentRuntimeRef {
  return (
    (sessionId ? undefined : newChatDraftLane(readNewChatDraft())) ??
    selectRuntimeRefForSession(useAgentRuntimeStore.getState(), sessionId)
  )
}

/**
 * The lane the next new thread in `projectId` starts on once a person has
 * picked one: the project's last pick, else the device's.
 */
export function selectNewThreadRuntimeRef(
  state: Pick<AgentRuntimeState, "projectRuntimeRefs" | "runtimeRef">,
  projectId: string | null | undefined
): AgentRuntimeRef {
  return (projectId ? state.projectRuntimeRefs[projectId] : undefined) ?? state.runtimeRef
}

/**
 * The reactive form. A selector, so a component re-renders on its OWN lane.
 * With no conversation it is the welcome's lane: the draft's engine pick
 * (ADR-0270 §7), else its character's default runtime, else the device default.
 */
export function useRuntimeRefForSession(sessionId: string | undefined): AgentRuntimeRef {
  const draft = useNewChatDraftStore((s) => (sessionId ? undefined : newChatDraftLane(s.draft)))
  const stored = useAgentRuntimeStore((state) => selectRuntimeRefForSession(state, sessionId))
  return draft ?? stored
}

function selectRuntimeRefForSession(
  state: AgentRuntimeState,
  sessionId: string | undefined
): AgentRuntimeRef {
  if (sessionId && Object.hasOwn(state.sessionRuntimeRefs, sessionId)) {
    return state.sessionRuntimeRefs[sessionId]
  }
  return state.runtimeRef
}

/**
 * The composition a session should run under, as this window last read its
 * row. Falls back to the device default, like {@link runtimeRefForSession}.
 */
export function compositionForSession(sessionId: string | undefined): AgentCompositionSelectionV1 {
  return (
    (sessionId ? undefined : readNewChatDraft().composition) ??
    selectCompositionForSession(useAgentRuntimeStore.getState(), sessionId)
  )
}

/**
 * The reactive form, for a chip that must follow every writer of the same
 * entry. With no conversation, the welcome draft's mode shows over the
 * default, as the lane does in {@link useRuntimeRefForSession}.
 */
export function useCompositionForSession(
  sessionId: string | undefined
): AgentCompositionSelectionV1 {
  const draft = useNewChatDraftStore((s) => (sessionId ? undefined : s.draft.composition))
  const stored = useAgentRuntimeStore((state) => selectCompositionForSession(state, sessionId))
  return draft ?? stored
}

function selectCompositionForSession(
  state: AgentRuntimeState,
  sessionId: string | undefined
): AgentCompositionSelectionV1 {
  if (sessionId && Object.hasOwn(state.sessionCompositions, sessionId)) {
    return state.sessionCompositions[sessionId]
  }
  return state.defaultComposition
}

/** The current process-owned link, scoped to the selected local runtime. */
export function externalSessionLinkForSession(
  sessionId: string | undefined
): ExternalSessionLink | undefined {
  return selectExternalSessionLinkForSession(useAgentRuntimeStore.getState(), sessionId)
}

export function useExternalSessionLinkForSession(
  sessionId: string | undefined
): ExternalSessionLink | undefined {
  return useAgentRuntimeStore((state) => selectExternalSessionLinkForSession(state, sessionId))
}

function selectExternalSessionLinkForSession(
  state: AgentRuntimeState,
  sessionId: string | undefined
): ExternalSessionLink | undefined {
  if (!sessionId) return undefined
  const ref = selectRuntimeRefForSession(state, sessionId)
  const link = state.sessionExternalLinks[sessionId]
  return linkMatchesRuntime(link, ref) ? link : undefined
}
