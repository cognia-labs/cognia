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
import { keepSavedState, persistLocalStorage, restoreFields } from "@/stores/persist-storage"
import type { AgentCompositionSelectionV1 } from "@cognia/agent-config-types/agent-composition"
import { STANDARD_PRESET_ID } from "@/lib/agent/composition/preset-catalog"
import {
  builtinEngineOf,
  builtinRuntimeRef,
  type AgentRuntimeRef,
} from "@/lib/ai/agent/runtime-catalog/types"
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

/** The lane a saved value names, or `null` when it names none this build knows. */
function readRuntimeRef(saved: unknown): AgentRuntimeRef | null {
  if (typeof saved !== "object" || saved === null) return null
  const ref = saved as AgentRuntimeRef
  switch (ref.kind) {
    case "builtin": {
      const engine = builtinEngineOf(ref.engine)
      return engine ? builtinRuntimeRef(engine) : null
    }
    case "external":
      return typeof ref.agentId === "string" ? { kind: "external", agentId: ref.agentId } : null
    case "host":
      return typeof ref.configId === "string" &&
        typeof ref.revision === "string" &&
        typeof ref.lifecycleGeneration === "number"
        ? {
            kind: "host",
            configId: ref.configId,
            revision: ref.revision,
            lifecycleGeneration: ref.lifecycleGeneration,
            ...(typeof ref.name === "string" ? { name: ref.name } : {}),
          }
        : null
    default:
      return null
  }
}

/** Cap on cached per-session row choices retained in memory. */
const MAX_CACHED_SESSION_CHOICES = 500

function sameFlatRecord(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false
  const aIsArray = Array.isArray(a)
  if (aIsArray !== Array.isArray(b)) return false
  if (aIsArray) {
    const aArr = a as unknown[]
    const bArr = b as unknown[]
    if (aArr.length !== bArr.length) return false
    for (let i = 0; i < aArr.length; i += 1) {
      if (!sameFlatRecord(aArr[i], bArr[i])) return false
    }
    return true
  }
  const aRec = a as Record<string, unknown>
  const bRec = b as Record<string, unknown>
  let aDefined = 0
  for (const k of Object.keys(aRec)) {
    if (aRec[k] === undefined) continue
    aDefined += 1
    if (!sameFlatRecord(aRec[k], bRec[k])) return false
  }
  let bDefined = 0
  for (const k of Object.keys(bRec)) {
    if (bRec[k] !== undefined) bDefined += 1
  }
  return aDefined === bDefined
}

function capRecord<T>(map: Record<string, T>, max: number): Record<string, T> {
  const keys = Object.keys(map)
  if (keys.length <= max) return map
  for (const stale of keys.slice(0, keys.length - max)) delete map[stale]
  return map
}

function withoutStaleLinks(
  links: Record<string, ExternalSessionLink>,
  refOf: (sessionId: string) => AgentRuntimeRef
): Record<string, ExternalSessionLink> {
  let dropped = false
  for (const [id, link] of Object.entries(links)) {
    if (!linkMatchesRuntime(link, refOf(id))) {
      dropped = true
      break
    }
  }
  if (!dropped) return links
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
        set((state) => {
          if (state.runtimeRefChosen && sameFlatRecord(state.runtimeRef, runtimeRef)) {
            return state
          }
          return {
            runtimeRef,
            runtimeRefChosen: true,
            sessionExternalLinks: withoutStaleLinks(
              state.sessionExternalLinks,
              (id) => state.sessionRuntimeRefs[id] ?? runtimeRef
            ),
          }
        }),
      setProjectRuntimeRef: (projectId, ref) =>
        set((state) =>
          sameFlatRecord(state.projectRuntimeRefs[projectId], ref)
            ? state
            : { projectRuntimeRefs: { ...state.projectRuntimeRefs, [projectId]: ref } }
        ),
      setSessionExternalLink: (sessionId, link) =>
        set((state) => {
          if (!link) {
            if (!(sessionId in state.sessionExternalLinks)) return state
            const links = { ...state.sessionExternalLinks }
            delete links[sessionId]
            return { sessionExternalLinks: links }
          }
          const ref = selectRuntimeRefForSession(state, sessionId)
          // A late event from the previously selected runtime must not retarget
          // controls in the newly selected conversation lane.
          if (!linkMatchesRuntime(link, ref)) return state
          const existing = state.sessionExternalLinks[sessionId]
          if (
            existing?.agentId === link.agentId &&
            existing?.sessionId === link.sessionId &&
            sameFlatRecord(existing?.host, link.host)
          ) {
            return state
          }
          return { sessionExternalLinks: { ...state.sessionExternalLinks, [sessionId]: link } }
        }),
      setDefaultComposition: (selection) => set({ defaultComposition: selection }),
      rememberSessionChoices: (rows) =>
        set((state) => {
          let refs = state.sessionRuntimeRefs
          let compositions = state.sessionCompositions
          for (const row of rows) {
            if (!sameFlatRecord(refs[row.id], row.runtimeRef)) {
              refs = refs === state.sessionRuntimeRefs ? { ...refs } : refs
              if (row.runtimeRef) refs[row.id] = row.runtimeRef
              else delete refs[row.id]
            }
            if (!sameFlatRecord(compositions[row.id], row.composition)) {
              compositions =
                compositions === state.sessionCompositions ? { ...compositions } : compositions
              if (row.composition) compositions[row.id] = row.composition
              else delete compositions[row.id]
            }
          }
          if (refs === state.sessionRuntimeRefs && compositions === state.sessionCompositions)
            return state
          if (refs !== state.sessionRuntimeRefs) capRecord(refs, MAX_CACHED_SESSION_CHOICES)
          if (compositions !== state.sessionCompositions)
            capRecord(compositions, MAX_CACHED_SESSION_CHOICES)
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
      storage: persistLocalStorage({ skipShallowEqual: true }),
      // 4: per-session choices moved onto the session row (ADR-0268 §9) and the
      // builtin lane names its engine. A lane saved before that names none.
      version: 4,
      migrate: keepSavedState({ startOverBefore: 4 }),
      partialize: ({ runtimeRef, runtimeRefChosen, projectRuntimeRefs, defaultComposition }) => ({
        runtimeRef,
        runtimeRefChosen,
        projectRuntimeRefs,
        defaultComposition,
      }),
      // Only the device defaults come back. The row cache and the live process
      // links are this window's alone, even if a stored blob carries them.
      merge: restoreFields<
        Pick<
          AgentRuntimeState,
          "runtimeRef" | "runtimeRefChosen" | "projectRuntimeRefs" | "defaultComposition"
        >
      >(
        {
          runtimeRef: DEFAULT_RUNTIME_REF,
          runtimeRefChosen: false,
          projectRuntimeRefs: {},
          defaultComposition: { presetId: STANDARD_PRESET_ID },
        },
        {
          runtimeRef: (saved) => readRuntimeRef(saved) ?? DEFAULT_RUNTIME_REF,
          projectRuntimeRefs: (saved) =>
            Object.fromEntries(
              Object.entries(saved).flatMap(([projectId, savedRef]) => {
                const ref = readRuntimeRef(savedRef)
                return ref ? [[projectId, ref]] : []
              })
            ),
        }
      ),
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

/**
 * The native session controls for a conversation act on: the live link, else
 * `stored`, the one its row remembers. Either has to belong to the runtime the
 * conversation is on now. The row keeps the last agent's session until another
 * agent answers, and undoing or forking that one is not what the person asked.
 */
export function useExternalSessionLinkForSession(
  sessionId: string | undefined,
  stored?: ExternalSessionLink
): ExternalSessionLink | undefined {
  const live = useAgentRuntimeStore((state) =>
    selectExternalSessionLinkForSession(state, sessionId)
  )
  const ref = useRuntimeRefForSession(sessionId)
  return live ?? (linkMatchesRuntime(stored, ref) ? stored : undefined)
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
