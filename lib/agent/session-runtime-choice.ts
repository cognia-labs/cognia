/**
 * A thread's lane, composition and engine mode, kept on its row (ADR-0268
 * §2, §9).
 *
 * `ChatSession.runtimeRef` names what runs the next turn: Claude Code or the
 * Cognia loop in the sidecar, a local external agent, or a paired Host's
 * configuration. `ChatSession.composition` is its mode composition, and
 * `ChatSession.engineMode` the mode interpreted by that lane.
 * All are written here and read from the row by code that holds it; the lane
 * and composition are also mirrored into the runtime store's cache for
 * components that need them synchronously.
 */

import type { AgentCompositionSelectionV1 } from "@cognia/agent-config-types/agent-composition"
import type { ChatSession } from "@cognia/agent-config-types"
import type { EngineMode } from "@cognia/agent-contracts/engine-mode"
import {
  builtinRuntimeRef,
  type AgentRuntimeRef,
  type BuiltinEngine,
  type BuiltinRuntimeRef,
} from "@/lib/ai/agent/runtime-catalog/types"
import { selectNewThreadRuntimeRef, useAgentRuntimeStore } from "@/stores/agent/agent-runtime-store"
import { getRuntimeSnapshot } from "@/lib/runtime/runtime-snapshot-store"
import {
  HostStateActionNotOfferedError,
  aiSdkMinimalAvailableIn,
  hostStateActionOfferedHere,
} from "@/lib/sync/host-state-offered-actions"
import {
  getActiveRuntimeTargetContext,
  getRuntimeTargetContextRevision,
  getRuntimeTargetScopeKey,
  subscribeRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import { isStandaloneWebviewExecution } from "@/lib/runtime/standalone-webview"
import { useSettingsStore } from "@/stores/settings/settings-store"
import { appPresetIds } from "@/lib/agent/composition/app-preset-catalog"
import { selectionFromLegacyModeId } from "@/lib/agent/composition/legacy-mode-mapping"

type ChoiceRow = Pick<ChatSession, "id" | "runtimeRef" | "composition">

/**
 * Rows with a choice written here and not yet committed. A read that started
 * before the write must not put the old choice back into the cache, and a
 * send that reads the row in that window must still run on the new choice.
 */
export type ChoiceSync =
  "local" | { jobId: string; sessionId: string } | "unsupported" | "sync-failed"
const pendingWrites = new Map<string, { tail: Promise<void>; committed: ChoiceRow }>()

/** Before reading the executor row, wait for choices made before this send. */
export function pendingSessionChoice(sessionId: string): Promise<void> | undefined {
  return pendingWrites.get(sessionId)?.tail
}

type ChoicePatch = Partial<Pick<ChatSession, "runtimeRef" | "composition" | "engineMode">>

/** A choice as its row stores it: a team composition also names its squad there. */
export function sessionChoiceRow(patch: ChoicePatch): ChoicePatch & Pick<ChatSession, "squadId"> {
  if (!patch.composition) return patch
  const { orchestration, orchestrationRef } = patch.composition
  return { ...patch, squadId: orchestration === "team" ? orchestrationRef : undefined }
}

/**
 * Write a thread's lane, composition, engine mode or any of them in one row
 * update, cache first so the renderer follows at once.
 *
 * A thread the paired Host runs keeps its truth on the Host's row, so the
 * builtin engine, the composition and the engine mode also travel there
 * (`session.runtime`): the Host runs its turns. Another lane (a local agent, a Host
 * configuration) names a process relative to this device, so it stays on this
 * device's copy of the row, which `syncSessions` preserves. `local` marks a
 * repair this device makes on its own (a removed agent's fallback), which
 * the Host is not told about.
 */
export async function chooseSessionChoices(
  sessionId: string,
  patch: ChoicePatch,
  options: { local?: boolean } = {}
): Promise<ChoiceSync> {
  if (
    patch.engineMode === "minimal" &&
    (!aiSdkMinimalAvailableIn(getRuntimeSnapshot()) ||
      !hostStateActionOfferedHere("session.runtime"))
  ) {
    // No local write happened. A resolved "unsupported" would incorrectly tell
    // the user their selection was saved on this device.
    throw new HostStateActionNotOfferedError("session.runtime")
  }
  const store = useAgentRuntimeStore.getState()
  store.rememberSessionChoices([
    {
      id: sessionId,
      runtimeRef: "runtimeRef" in patch ? patch.runtimeRef : store.sessionRuntimeRefs[sessionId],
      composition:
        "composition" in patch ? patch.composition : store.sessionCompositions[sessionId],
    },
  ])
  // Serialize edits to one row. Only the last writer reconciles the optimistic
  // cache, using the last successful local write even if Host sync failed.
  const queue = pendingWrites.get(sessionId) ?? {
    tail: Promise.resolve(),
    committed: {
      id: sessionId,
      runtimeRef: store.sessionRuntimeRefs[sessionId],
      composition: store.sessionCompositions[sessionId],
    },
  }
  pendingWrites.set(sessionId, queue)
  const write = queue.tail.then(async (): Promise<ChoiceSync> => {
    const { updateSession } = await import("@/lib/db/sessions")
    await updateSession(sessionId, sessionChoiceRow(patch))
    queue.committed = { ...queue.committed, ...patch }
    if (options.local) return "local"
    return shareWithHost(sessionId, patch)
  })
  // Let subsequent changes proceed independently of this caller's rejection.
  const tail = write.then(
    () => undefined,
    () => undefined
  )
  queue.tail = tail
  try {
    return await write
  } finally {
    if (queue.tail === tail) {
      pendingWrites.delete(sessionId)
      store.rememberSessionChoices([queue.committed])
    }
  }
}

async function shareWithHost(sessionId: string, patch: ChoicePatch): Promise<ChoiceSync> {
  const engine = patch.runtimeRef?.kind === "builtin" ? patch.runtimeRef.engine : undefined
  const { composition, engineMode } = patch
  if (!engine && !composition && !engineMode) return "local"
  const { enqueueHostStateIntentIfAvailable } = await import("@/lib/db/mobile-outbound-queue")
  try {
    const job = await enqueueHostStateIntentIfAvailable({
      sessionId,
      action: {
        kind: "session.runtime",
        ...(engine ? { engine } : {}),
        ...(composition ? { composition } : {}),
        ...(engineMode ? { engineMode } : {}),
      },
    })
    if (job) return { jobId: job.id, sessionId }
    return getActiveRuntimeTargetContext() ? "sync-failed" : "local"
  } catch (error) {
    // A Host from before the intent keeps its own pick for its turns.
    if (error instanceof HostStateActionNotOfferedError) return "unsupported"
    if (composition) return "sync-failed"
    throw error
  }
}

/**
 * Run this thread on `ref` from its next turn on. A person's pick
 * (`rememberForProject`) also becomes the lane the thread's project starts
 * its next thread on; a lane the app settles for a thread (an aside's
 * resolved lane, an agent's default) does not.
 */
export async function chooseSessionRuntimeRef(
  sessionId: string,
  ref: AgentRuntimeRef,
  options: { rememberForProject?: boolean; local?: boolean } = {}
): Promise<void> {
  await chooseSessionChoices(sessionId, { runtimeRef: ref }, { local: options.local })
  if (options.rememberForProject) {
    const { getSession } = await import("@/lib/db/sessions")
    const projectId = (await getSession(sessionId))?.projectId
    if (projectId) useAgentRuntimeStore.getState().setProjectRuntimeRef(projectId, ref)
  }
}

/**
 * The lane the next new thread starts on, picked before it exists (the
 * new-chat surface): this device's pick, and the pick of `projectId`, which
 * would otherwise win over it.
 */
export function chooseNewThreadRuntimeRef(ref: AgentRuntimeRef, projectId?: string | null): void {
  const store = useAgentRuntimeStore.getState()
  store.setRuntimeRef(ref)
  if (projectId) store.setProjectRuntimeRef(projectId, ref)
}

/**
 * The composition a flat `agentModeId` (a prompt preset's mode) names.
 *
 * The known set is the FULL app catalog — built-ins plus the user's custom modes
 * plus enabled plugin modes. Using the built-in catalog alone made every custom
 * mode look like an unrecognised legacy id, so applying one silently stored
 * `presetId: "standard"` while the send path still applied the custom prompt.
 */
export function compositionFromModeId(modeId: string): AgentCompositionSelectionV1 {
  return selectionFromLegacyModeId(modeId, appPresetIds()).selection
}

/** Run this thread under `selection` from its next turn on. */
export async function chooseSessionComposition(
  sessionId: string,
  selection: AgentCompositionSelectionV1
): Promise<ChoiceSync> {
  return chooseSessionChoices(sessionId, { composition: selection })
}

/** Apply the lane's mode on the next turn and surface the Host's sync result. */
export async function chooseSessionEngineMode(
  sessionId: string,
  mode: EngineMode
): Promise<ChoiceSync> {
  return chooseSessionChoices(sessionId, { engineMode: mode })
}

/**
 * Refresh the cache from rows this window just read. Rows with a write in
 * flight keep the value the write is putting there.
 */
export function rememberSessionRuntimeChoices(rows: readonly ChoiceRow[]): void {
  const settled = rows.filter((row) => !pendingWrites.has(row.id))
  if (settled.length > 0) useAgentRuntimeStore.getState().rememberSessionChoices(settled)
}

/**
 * The lane `session` runs its next turn on, read from the row. A write still
 * in flight wins over a row read before it; a row object without the field
 * (read before the choice existed) takes what this window knows of the same
 * row, then the device default.
 */
export function sessionRuntimeRef(
  session: Pick<ChatSession, "id" | "runtimeRef"> | null | undefined
): AgentRuntimeRef {
  const state = useAgentRuntimeStore.getState()
  const cached = session ? state.sessionRuntimeRefs[session.id] : undefined
  if (session && pendingWrites.has(session.id) && cached) return cached
  return session?.runtimeRef ?? cached ?? state.runtimeRef
}

/** The composition `session` runs its next turn under, read like {@link sessionRuntimeRef}. */
export function sessionComposition(
  session: Pick<ChatSession, "id" | "composition"> | null | undefined
): AgentCompositionSelectionV1 {
  const state = useAgentRuntimeStore.getState()
  const cached = session ? state.sessionCompositions[session.id] : undefined
  if (session && pendingWrites.has(session.id) && cached) return cached
  return session?.composition ?? cached ?? state.defaultComposition
}

/** The builtin lane a thread falls back to: the device's builtin pick, else Claude Code (or AI SDK on standalone). */
export function fallbackBuiltinRuntimeRef(): BuiltinRuntimeRef {
  if (isStandaloneWebviewExecution()) return builtinRuntimeRef("ai-sdk")
  const ref = useAgentRuntimeStore.getState().runtimeRef
  return ref.kind === "builtin" ? ref : builtinRuntimeRef("claude-agent-sdk")
}

/**
 * Resolve the effective runtime ref for the current execution shell.
 *
 * On a standalone browser/mobile webview with no sidecar or paired Host, an
 * inherited or legacy (unset) `claude-agent-sdk` defaults to `ai-sdk`, while
 * an explicitly stored thread choice (`explicitThreadChoice === true`) keeps
 * its stored intent so the UI can explain why it is unavailable and offer an
 * explicit switch or reconnect without overwriting synced data.
 */
export function resolveEffectiveRuntimeRef(
  ref: AgentRuntimeRef,
  options?: { explicitThreadChoice?: boolean }
): AgentRuntimeRef {
  if (
    !options?.explicitThreadChoice &&
    ref.kind === "builtin" &&
    ref.engine === "claude-agent-sdk" &&
    isStandaloneWebviewExecution()
  ) {
    return builtinRuntimeRef("ai-sdk")
  }
  return ref
}

/**
 * The local agent `agentId` was deleted or disabled: every pick that names it
 * (the device's, each project's, each thread's row) falls back to the builtin
 * lane rather than to a replacement agent nobody chose.
 */
export async function releaseExternalAgentChoices(agentId: string): Promise<void> {
  const store = useAgentRuntimeStore.getState()
  const fallback = fallbackBuiltinRuntimeRef()
  const names = (ref: AgentRuntimeRef) => ref.kind === "external" && ref.agentId === agentId
  if (names(store.runtimeRef)) store.setRuntimeRef(fallback)
  for (const [projectId, ref] of Object.entries(store.projectRuntimeRefs)) {
    if (names(ref)) store.setProjectRuntimeRef(projectId, fallback)
  }
  const cached = Object.entries(store.sessionRuntimeRefs)
    .filter(([, ref]) => names(ref))
    .map(([id]) => ({ id, runtimeRef: fallback, composition: store.sessionCompositions[id] }))
  if (cached.length > 0) store.rememberSessionChoices(cached)
  const { releaseSessionsFromExternalAgent } = await import("@/lib/db/sessions")
  await releaseSessionsFromExternalAgent(agentId, fallback)
}

/**
 * The lane and composition a new thread starts on: the lane last picked in its
 * project, else the device's own pick, else Claude Code when this device is
 * signed in to it and the Cognia loop when it is not or when its turns run in
 * a standalone webview.
 */
export async function newThreadRuntimeChoice(
  projectId: string | undefined,
  detect: () => Promise<BuiltinEngine> = preferredFirstEngine
): Promise<{ runtimeRef: AgentRuntimeRef; composition: AgentCompositionSelectionV1 }> {
  const state = useAgentRuntimeStore.getState()
  if (state.runtimeRefChosen || (projectId && state.projectRuntimeRefs[projectId])) {
    return {
      runtimeRef: selectNewThreadRuntimeRef(state, projectId),
      composition: state.defaultComposition,
    }
  }
  const startRevision = currentProbeRevisionKey()
  // Nobody picked yet: ask the device, and show the answer as the default
  // from now on without counting it as a pick.
  const runtimeRef = builtinRuntimeRef(await detect())
  // Recheck explicit user picks and target/credential switches after await so a
  // slow probe never overwrites a newer explicit choice or another account's state.
  const latest = useAgentRuntimeStore.getState()
  if (latest.runtimeRefChosen || (projectId && latest.projectRuntimeRefs[projectId])) {
    return {
      runtimeRef: selectNewThreadRuntimeRef(latest, projectId),
      composition: latest.defaultComposition,
    }
  }
  if (currentProbeRevisionKey() === startRevision) {
    useAgentRuntimeStore.setState({ runtimeRef })
  }
  return { runtimeRef, composition: latest.defaultComposition }
}

interface PositiveProbeCache {
  revisionKey: string
}

let positiveProbeCache: PositiveProbeCache | null = null
let manualProbeInvalidation = 0
let inFlightHydration: { revisionKey: string; promise: Promise<BuiltinEngine> } | null = null

subscribeRuntimeTargetContext(() => {
  positiveProbeCache = null
})

function anthropicCredentialFingerprint(): string {
  const settings = useSettingsStore.getState().settings
  const anthropic = settings?.providerSettings?.anthropic
  return JSON.stringify([
    anthropic?.enabled ?? null,
    Boolean(anthropic?.apiKey?.trim()),
    anthropic?.baseURL ?? null,
    settings?.mobileRuntimeMode ?? null,
  ])
}

function currentProbeRevisionKey(): string {
  return `${getRuntimeTargetScopeKey()}|${getRuntimeTargetContextRevision()}|${manualProbeInvalidation}|${anthropicCredentialFingerprint()}`
}

/**
 * Invalidate any cached positive Claude Code probe (for example on lock,
 * sign-out, subscription change, or provider credential update).
 */
export function invalidatePreferredFirstEngine(): void {
  manualProbeInvalidation += 1
  positiveProbeCache = null
  inFlightHydration = null
}

/**
 * Claude Code when this device can sign it in: an Anthropic key saved with the
 * provider or a CC Switch relay, or an active Anthropic account (a reused
 * Claude Code login or one added in Settings). A device that cannot tell (a
 * paired client, whose Host runs the turn) keeps Claude Code, the primary
 * engine, without latching a positive cache entry so a transient desktop probe
 * failure is retried rather than permanently frozen.
 *
 * A standalone webview (a plain browser with no Companion target, or a phone
 * in standalone mode) has no sidecar for Claude Code to run in, and its turns
 * run on its own Cognia loop whatever it is signed in to.
 */
export async function preferredFirstEngine(): Promise<BuiltinEngine> {
  if (isStandaloneWebviewExecution()) return "ai-sdk"
  const revisionKey = currentProbeRevisionKey()
  if (positiveProbeCache?.revisionKey === revisionKey) return "claude-agent-sdk"
  const result = await detectFirstEngine()
  if (
    result.engine === "claude-agent-sdk" &&
    result.confirmed &&
    currentProbeRevisionKey() === revisionKey
  ) {
    positiveProbeCache = { revisionKey }
  }
  return result.engine
}

/**
 * Project the derived default built-in engine into `useAgentRuntimeStore` on
 * app/Welcome hydration so Welcome and `startNewSession` agree before the
 * first turn is sent. Leaves `runtimeRefChosen` untouched (false) and never
 * overwrites a user pick or stale target revision.
 */
export async function hydratePreferredFirstEngine(
  detect: () => Promise<BuiltinEngine> = preferredFirstEngine
): Promise<BuiltinEngine | null> {
  const initial = useAgentRuntimeStore.getState()
  if (initial.runtimeRefChosen) return null
  if (isStandaloneWebviewExecution()) {
    const nextRef = builtinRuntimeRef("ai-sdk")
    if (initial.runtimeRef.kind !== "builtin" || initial.runtimeRef.engine !== "ai-sdk") {
      useAgentRuntimeStore.setState({ runtimeRef: nextRef })
    }
    return "ai-sdk"
  }
  const revisionKey = currentProbeRevisionKey()
  if (inFlightHydration?.revisionKey === revisionKey && detect === preferredFirstEngine) {
    return inFlightHydration.promise
  }
  const run = (async () => {
    const engine = await detect()
    const latest = useAgentRuntimeStore.getState()
    if (!latest.runtimeRefChosen && currentProbeRevisionKey() === revisionKey) {
      const nextRef = builtinRuntimeRef(engine)
      if (latest.runtimeRef.kind !== "builtin" || latest.runtimeRef.engine !== engine) {
        useAgentRuntimeStore.setState({ runtimeRef: nextRef })
      }
    }
    return engine
  })()
  if (detect === preferredFirstEngine) {
    inFlightHydration = { revisionKey, promise: run }
    void run.finally(() => {
      if (inFlightHydration?.promise === run) inFlightHydration = null
    })
  }
  return run
}

/** Forget a remembered sign-in. For tests. */
export function resetPreferredFirstEngine(): void {
  invalidatePreferredFirstEngine()
}

async function detectFirstEngine(): Promise<{ engine: BuiltinEngine; confirmed: boolean }> {
  try {
    const [{ getActiveAccount }, { hasClaudeCodeKey }] = await Promise.all([
      import("@/lib/subscription/core/transport"),
      import("@/lib/ai/agent/execution/account-environment"),
    ])
    // With no settings passed, the check reads the hydrated settings store.
    if (hasClaudeCodeKey()) return { engine: "claude-agent-sdk", confirmed: true }
    const active = await getActiveAccount("anthropic")
    return active.activeAccountId
      ? { engine: "claude-agent-sdk", confirmed: true }
      : { engine: "ai-sdk", confirmed: true }
  } catch {
    return { engine: "claude-agent-sdk", confirmed: false }
  }
}
