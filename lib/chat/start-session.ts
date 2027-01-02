import type { UIMessage } from "ai"
import { captureDatabaseScope, getDb, type DatabaseScopeSnapshot } from "@/lib/db/schema"
import { resolveScopeProjectId } from "@/lib/db/project-scope"
import { sha256Hex } from "@cognia/plugin-contract/lib/share/hash"
import { getRuntimeTargetScopeKey } from "@/lib/runtime/runtime-target-context"
import { explicitHostPersonalSinkContext } from "@/lib/execution/personal-sink"
import { createSession, deleteSession, updateSession } from "@/lib/db/sessions"
import { createSessionOnPairedHost, HostSessionRefusedError } from "@/lib/chat/host-session-create"
import { resolveCharacterById } from "@/lib/db/characters"
import {
  chooseSessionRuntimeRef,
  newThreadRuntimeChoice,
  rememberSessionRuntimeChoices,
} from "@/lib/agent/session-runtime-choice"
import { projectDefaultAgentId } from "@/lib/workspace/project-default-agent"
import { useChatStore } from "@/stores/chat"
import { useProjectStore } from "@/stores/project/project-store"
import { useUIStore } from "@/stores/ui"
import { emitSystemBusEvent, SystemEvents } from "@/lib/plugin/messaging/message-bus"
import type { ChatSession } from "@cognia/agent-config-types"
import type {
  SessionExecutionContext,
  SessionExecutionLocation,
  SessionWorkspaceBaseSpec,
} from "@cognia/plugin-contract/types/execution-context"
import { createDiagnostic } from "@cognia/diagnostics"
import { dispatchDiagnostic } from "@/lib/diagnostics/bus"
import { isStandaloneChatMode } from "@/lib/runtime/standalone-mode"
import { getRuntimeSnapshot, isMemberOnPartition } from "@/lib/runtime/runtime-snapshot-store"
import { personDefaultModel } from "@/lib/chat/person-agent-choice"
import { resolveAppDefaultModel } from "@/lib/ai/app-default-model"
import { newChatDraftRowPatch, type NewChatDraftSeed } from "@/lib/chat/new-chat-draft"
import {
  defaultEnsureDefaultWorkspaceDeps,
  ensureDefaultWorkspace,
} from "@/lib/workspace/ensure-default-workspace"
import { namedOrPrimaryRoot, primaryRootOf } from "@/lib/workspace/roots"
import { DEFAULT_EXECUTION_LOCATION, loadDeclaredWorkspace } from "@/lib/workspace/repo-declared"
import { useSettingsStore } from "@/stores/settings"
import { createSessionExecutionContext } from "@/lib/task-workspace/session-execution-context"
import type { EnvironmentChoice } from "@cognia/plugin-contract/types/project-environment"
import {
  createManagedWorkspaceContext,
  materializeManagedWorkspace,
} from "@/lib/task-workspace/managed-workspace"

/**
 * The subset of a session a caller may seed when starting a conversation.
 *
 * `characterId` / `teamId` / `squadId` are the three identity columns and they
 * travel together: a caller that can name the persona must be able to name the
 * executor too, or "start this conversation the way that one runs" is only ever
 * two-thirds true. `projectId` is here for the same reason — an entry point
 * that already knows which workspace the conversation belongs to (a template, a
 * scheduled run, an issue) should not have to switch the UI-active workspace to
 * say so.
 */
type SessionSeed = Partial<
  Pick<
    ChatSession,
    | "title"
    | "model"
    | "providerOverride"
    | "agentRuntimeId"
    | "systemPrompt"
    | "workingDir"
    | "kind"
    | "characterId"
    | "teamId"
    | "squadId"
    | "projectId"
    | "issueId"
    | "executionContext"
    | "engineSession"
    | "runtimeRef"
    | "composition"
    | "programmaticCreator"
  >
>

export interface NewSessionInput extends SessionSeed {
  initialMessage?: UIMessage
  seedPluginId?: string
  /** New-chat execution choice. Persisted on the Project after creation. */
  executionLocation?: SessionExecutionLocation
  /** Requested isolation base. Ignored for Local execution. */
  executionBase?: SessionWorkspaceBaseSpec
  /** The environment the conversation works in. Absent: the workspace's default. */
  environment?: EnvironmentChoice
  /**
   * Workspace root the conversation runs against. Must name one of the owning
   * workspace's `roots`; a stale one is refused with `WorkspaceRootMissingError`.
   */
  rootId?: string
  /**
   * Caller-chosen name for the managed worktree's branch. Blank or absent
   * leaves naming to the host. Ignored for Local execution.
   */
  worktreeName?: string
  /**
   * Move the UI to the new conversation. Default `true`, which is every entry
   * point below: a person clicked "new chat" or accepted a handoff, and a
   * conversation they do not land in is one they will not notice.
   *
   * `false` exists for the callers where no person clicked anything. A
   * workflow step that mints a conversation at 3am, or on the cloud brain
   * where there is no UI at all, must not pull the user out of whatever they
   * are reading. The row, its workspace binding, its execution context and the
   * `session.created` announcement are all still written, so the conversation
   * is the same kind of object either way. Only the focus move is skipped.
   */
  activate?: boolean
  /**
   * The welcome's choices for this conversation (ADR-0270 §7): engine, mode
   * and character seed the row; model, effort, permission and per-agent model
   * picks are written onto it right after creation, so the default preset
   * still applies underneath them. A caller's own seed wins over the draft.
   */
  draft?: NewChatDraftSeed
  /**
   * The account the conversation is for, taken when it was asked for. Once
   * another one is active this is refused instead of writing it there.
   */
  scope?: DatabaseScopeSnapshot
  /**
   * Remember this conversation's execution location as the workspace default
   * for the next new chat. Default `true` — the new-chat
   * selector's contract. A machine-started conversation (a project thread,
   * ADR-0204) passes `false`: its placement is its own, not a user's pick.
   */
  rememberChoice?: boolean
}

/**
 * An org member's new conversation starts on a model the org serves:
 * the app default when the org serves it, else the first one it does. This
 * device's own default names a provider the member's Host does not hold a key
 * for, and the first turn was refused `model_access_unavailable`. A caller
 * that chose the model or the agent (the member's agent picker) keeps its
 * choice; anywhere else nothing changes.
 */
function memberModelSeed(
  seed: SessionSeed,
  created: ChatSession
): { model: string; providerOverride: string } | null {
  if (seed.model || seed.providerOverride || seed.agentRuntimeId) return null
  const host = getRuntimeSnapshot().host
  if (!host || !isMemberOnPartition() || !host.personAgents) return null
  const settings = useSettingsStore.getState().settings
  const appDefault = resolveAppDefaultModel(settings)
  const pick = personDefaultModel(host.personAgents, created, appDefault)
  return pick &&
    (pick.model !== created.model || pick.providerOverride !== created.providerOverride)
    ? pick
    : null
}

interface UnqueuedSeed {
  id: string
  projectId?: string
  retry?: Promise<ChatSession>
}

const unqueuedSeeds = new WeakMap<ReturnType<typeof getDb>, Map<string, UnqueuedSeed>>()

/**
 * The single path that starts a conversation. Every entry point — welcome CTA,
 * starter cards, channel-list "+", command palette, native menu / Cmd+N, tray,
 * CLI `--new-chat` — funnels through here so "new chat" means one thing.
 *
 * Beyond writing the Dexie row it owns the side effects a session is useless
 * without: workspace linking (else the session is invisible in the scoped
 * list), activation, revealing the row in the conversation list, and the
 * plugin-bus announcement. Activation and the reveal are the only two a
 * caller may decline, through `activate: false`, and only because a caller
 * with no person behind it has nobody to move.
 *
 * Passing no input is the deliberate "quick start" path: `createSession`
 * auto-applies the default preset when no character/team/model/prompt/dir is
 * given, so a conversation is usable without picking a character first.
 */
export async function startNewSession(partial?: NewSessionInput): Promise<ChatSession> {
  const {
    executionLocation,
    executionBase,
    environment,
    rootId,
    worktreeName,
    initialMessage,
    seedPluginId,
    rememberChoice = true,
    draft,
    scope: askedIn,
    ...callerSeed
  } = partial ?? {}
  const sessionSeed = withDraftSeed(callerSeed, draft)
  const owner = askedIn ?? captureDatabaseScope()
  owner.assertActive()
  const scope = initialMessage || askedIn ? { ...owner, db: getDb() } : undefined

  // Name the owning workspace explicitly instead of letting `createSession`
  // resolve it. `resolveScopeProjectId` reads the PERSISTED
  // `AppSettings.activeProjectId`, which lags the store by one async write, so
  // a conversation started right after switching workspaces could be stamped
  // with the one the user just left. The store is the truth at the moment the
  // user clicked "new chat".
  const store = useProjectStore.getState()
  // An explicit `projectId` wins: the caller named the workspace, and a caller
  // that names one knows something the UI pointer does not. The pointer itself
  // may be on a shared workspace with no row here (its conversation is open);
  // a new conversation belongs to a workspace this device has, so that falls
  // through to the persisted pointer, which only ever names one (W04).
  const pointedProjectId =
    !store.loaded || store.projects.some((project) => project.id === store.activeProjectId)
      ? store.activeProjectId
      : null
  const seededProjectId = sessionSeed.projectId ?? pointedProjectId ?? undefined
  let rememberUnqueued: ((session: ChatSession) => void) | undefined
  if (scope && initialMessage && sessionSeed.programmaticCreator === "plugin-seed") {
    const projectId = seededProjectId ?? (await resolveScopeProjectId(undefined, scope))
    const fingerprint = await sha256Hex(
      JSON.stringify([
        scope.databaseEpoch,
        getRuntimeTargetScopeKey(),
        seedPluginId,
        sessionSeed,
        initialMessage.parts,
      ])
    )
    scope.assertActive()
    const key = `${fingerprint}:${projectId}`
    const pending = unqueuedSeeds.get(scope.db) ?? new Map<string, UnqueuedSeed>()
    unqueuedSeeds.set(scope.db, pending)
    const entry = pending.get(key)
    if (entry) {
      const existing = await scope.db.sessions.get(entry.id)
      scope.assertActive()
      if (existing && existing.projectId === entry.projectId) {
        entry.retry ??= finish(existing, true)
          .then((resumed) => {
            pending.delete(key)
            return resumed
          })
          .finally(() => {
            entry.retry = undefined
          })
        return entry.retry
      }
      pending.delete(key)
    }
    rememberUnqueued = (session) => {
      const owner = sessionSeed.projectId ?? session.projectId ?? projectId
      pending.set(`${fingerprint}:${owner}`, { id: session.id, projectId: session.projectId })
    }
  }

  if (rootId && !sessionSeed.executionContext) {
    if (!store.loaded) await store.load()
    owner.assertActive()
    const chosen = useProjectStore.getState().projects.find((entry) => entry.id === seededProjectId)
    // Refused here, before anything of the conversation is written.
    namedOrPrimaryRoot({ roots: chosen?.roots }, rootId)
  }
  // A person's plain new chat in a workspace with a default agent starts as
  // that agent. Named agents/teams/squads and automated starts keep theirs.
  const defaultAgentId = await projectDefaultAgentId({
    project: seededProjectId ? store.projects.find((p) => p.id === seededProjectId) : undefined,
    seed: sessionSeed,
    activate: partial?.activate,
    resolveAgent: resolveCharacterById,
  })
  owner.assertActive()
  // The lane and mode composition live on the row (ADR-0268 §9): a caller's
  // own, else the lane last picked in this workspace and the device's default
  // composition. An agent with a default runtime moves it below.
  const runtimeChoice = await newThreadRuntimeChoice(seededProjectId)
  owner.assertActive()
  let session = await createSession(
    {
      ...sessionSeed,
      runtimeRef: sessionSeed.runtimeRef ?? runtimeChoice.runtimeRef,
      composition: sessionSeed.composition ?? runtimeChoice.composition,
      ...(seededProjectId ? { projectId: seededProjectId } : {}),
      ...(defaultAgentId ? { characterId: defaultAgentId } : {}),
    },
    scope,
    initialMessage ? { initialMessage } : undefined
  )
  owner.assertActive()
  rememberSessionRuntimeChoices([session])
  // After creation, not into it: a model in the create input would skip the
  // default preset `createSession` applies to a quick start. A model the
  // person picked on the welcome outranks the org's.
  const memberModel = draft?.model === undefined ? memberModelSeed(sessionSeed, session) : null
  if (memberModel) {
    await updateSession(session.id, memberModel)
    owner.assertActive()
    session = { ...session, ...memberModel }
  }
  // The rest of the welcome's draft, on the same terms.
  const draftPatch = draft ? newChatDraftRowPatch(draft, session) : null
  if (draftPatch) {
    await updateSession(session.id, draftPatch)
    owner.assertActive()
    session = { ...session, ...draftPatch }
  }

  // Never null: with no active workspace `createSession` adopts (or creates)
  // Default, so the row is always attributed. Everything below binds to THAT
  // workspace rather than to the UI-active pointer.
  let ownerProjectId = session.projectId ?? seededProjectId ?? null
  if (ownerProjectId) store.addSessionToProject(ownerProjectId, session.id)

  // The store can be a step behind Dexie here — `resolveScopeProjectId` may
  // have just created Default in the database. Load once so the workspace the
  // row names is actually visible before the execution context is derived from
  // it; `load()` is a no-op once hydrated.
  if (ownerProjectId && !store.projects.some((p) => p.id === ownerProjectId)) {
    await store.load().catch(() => undefined)
    owner.assertActive()
  }
  const { projects, updateProject } = useProjectStore.getState()

  // Every conversation has one durable workspace identity. A workspace with a
  // root binds to that Project; a rootless one (the Default workspace before
  // the user has opened or created anything) has no directory to bind to, so it
  // receives a managed, portable identity and materializes a device-local root
  // where desktop APIs exist. Web/mobile receivers keep the explicit missing
  // state rather than guessing a directory.
  if (!partial?.executionContext) {
    let project = ownerProjectId
      ? projects.find((candidate) => candidate.id === ownerProjectId)
      : undefined
    let root = project ? namedOrPrimaryRoot(project, rootId) : undefined
    // Nothing on this device has a directory yet — the Default workspace ships
    // with `roots: []` and the setup line is skippable. Provision one rather
    // than handing the agent a workspace it cannot touch a file in. Off-desktop
    // this answers `unavailable` and the managed identity below still applies.
    if (!root) {
      const ensured = await ensureDefaultWorkspace(
        defaultEnsureDefaultWorkspaceDeps(useSettingsStore.getState().settings?.projectsRoot)
      ).catch(() => null)
      owner.assertActive()
      // `created` ONLY, never `existing`. `ensureDefaultWorkspace` answers
      // "existing" for ANY rooted workspace on the device, which — since we are
      // here precisely because the owner has no root — is by construction some
      // OTHER workspace, and one nothing activated. Re-attributing to it would
      // move the conversation out of the workspace the user is looking at and
      // produce the very ADR-0144 divergence the re-attribution below exists to
      // prevent. Only the `created` branch runs `openPathAsWorkspace`, so only
      // there is the workspace both new and active. Otherwise we fall through
      // to the managed identity, exactly as before provisioning existed.
      if (ensured?.kind === "created" && primaryRootOf(ensured.project)) {
        project = ensured.project
        root = primaryRootOf(ensured.project)
        // Re-attribute: a conversation names the workspace it runs in
        // (ADR-0144), and `openPathAsWorkspace` has already activated it. Move
        // the reverse link too, or the row's workspace and the workspace's
        // session list disagree from the first turn.
        if (ownerProjectId && ownerProjectId !== ensured.project.id) {
          store.removeSessionFromProject(ownerProjectId, session.id)
        }
        store.addSessionToProject(ensured.project.id, session.id)
        const projectId = ensured.project.id
        if (scope && projectId !== ownerProjectId) {
          const { db } = scope
          await db.transaction("rw", [db.sessions, db.projects, db.messages], async () => {
            scope.assertActive()
            await updateSession(session.id, { projectId })
            await db.messages.where("sessionId").equals(session.id).modify({ projectId })
          })
        } else await updateSession(session.id, { projectId })
        owner.assertActive()
        session = { ...session, projectId }
        // Everything downstream that writes a remembered default keys off this,
        // and it belongs to the workspace the conversation runs in.
        ownerProjectId = ensured.project.id
      }
    }
    // What the repository declares, and only once the user has approved it.
    // It sits BELOW the workspace's own remembered default: the file changes on
    // every pull, and a setting that silently reverts is worse than one that
    // was never offered. Above the hardcoded fallback, because "this project
    // runs in its own worktree" is exactly the thing a new contributor should
    // not have to be told out of band.
    const declared =
      project && root
        ? await loadDeclaredWorkspace(project, { configRoot: root.path }).catch(() => null)
        : null
    owner.assertActive()
    const executionContext =
      project && root
        ? createSessionExecutionContext({
            sessionId: session.id,
            projectId: project.id,
            projectRoot: root.path,
            rootId: root.id,
            ...(environment ? { environment } : {}),
            requestedLocation:
              executionLocation ??
              project.defaultExecutionLocation ??
              declared?.executionLocation ??
              DEFAULT_EXECUTION_LOCATION,
            isGitRepository: false,
            base: executionBase ?? declared?.base,
            worktreeName,
            now: Date.now(),
          })
        : createManagedWorkspaceContext(
            session.id,
            Date.now(),
            undefined,
            ownerProjectId ?? undefined
          )
    await updateSession(session.id, { executionContext })
    owner.assertActive()
    session = { ...session, executionContext }
    if (executionContext.workspaceBinding?.kind === "managed") {
      try {
        const materialized = await materializeManagedWorkspace(session.id)
        session = { ...session, executionContext: materialized }
      } catch (error) {
        owner.assertActive()
        // The durable identity is still valid, and this device must explicitly
        // rebind/import before execution rather than guessing a directory. What
        // must NOT be lost is the fact that materialization was ATTEMPTED and
        // refused: an empty catch left `managedWorkspace` undefined, which reads
        // downstream as "never tried". The refusal then resurfaced one full step
        // later, on the first turn, as `ensureSessionExecutionBundle` throwing
        // "managed workspace is not available on this device" -- the name of an
        // internal object, raised long after the setup that actually failed,
        // behind a Retry that re-runs the same refusal.
        //
        // `missing-on-device` is the state portable sync already reconstructs
        // for exactly this situation (`portableExecutionContext`), so recording
        // it here needs no new vocabulary and lets the surface offer
        // `rebindManagedWorkspace` instead of a dead Retry.
        const unavailable: SessionExecutionContext = {
          ...executionContext,
          managedWorkspace: { availability: "missing-on-device" },
        }
        await updateSession(session.id, { executionContext: unavailable })
        owner.assertActive()
        session = { ...session, executionContext: unavailable }
        // Only a shell whose turns run on a host needs this directory, so
        // only there is its absence worth an error. A shell that chats through
        // the in-webview standalone (BYOK) engine -- a browser with no
        // companion target, a phone in standalone mode -- runs every turn
        // without a working copy (the send path skips the working-copy plane
        // for exactly that engine), so for it the refusal above is the
        // designed state, not a failure. Raising it there filed a persistent
        // error on every new chat, and its toast sat over the composer of a
        // conversation that worked.
        //
        // That also retires the `hostUnavailable` variant this used to pick
        // through `hasHostRuntime()`: a `web-standalone` profile has no
        // companion target, so it always chats standalone and never reaches
        // this dispatch. The message stays the raw error, which is what
        // `CreateDiagnosticInit.message` is for: the code owns the label.
        if (!isStandaloneChatMode()) {
          // Workspace setup happens before execution and carries no run output.
          dispatchDiagnostic(
            createDiagnostic("workspaceUnavailable", {
              source: "chat",
              message: error instanceof Error ? error.message : String(error),
            }),
            undefined,
            explicitHostPersonalSinkContext("background-service")
          )
        }
      }
      owner.assertActive()
    }
  } else if (ownerProjectId && rememberChoice) {
    // The remembered default belongs to the workspace this conversation runs
    // in, not to whichever one the UI happens to be showing.
    updateProject(ownerProjectId, {
      defaultExecutionLocation: partial.executionContext.location,
    })
  }

  if (ownerProjectId && executionLocation && rememberChoice) {
    updateProject(ownerProjectId, { defaultExecutionLocation: executionLocation })
  }
  // The environment is not remembered: every conversation that follows the
  // workspace's default would move with it.

  return finish(session)

  async function finish(session: ChatSession, retry = false): Promise<ChatSession> {
    const ownerProjectId = session.projectId
    // A paired Host has to hold the row before the conversation is shown: its
    // turns run there, and every Host-side write for it needs the row. Last,
    // because the workspace attribution above can still move. A retry may
    // already have local edits, so a refusal must preserve that row.
    try {
      owner.assertActive()
      await createSessionOnPairedHost(session, {
        title: retry ? session.title : sessionSeed.title,
        onOutboxFull: rememberUnqueued?.bind(undefined, session),
      })
    } catch (error) {
      if (!(error instanceof HostSessionRefusedError)) throw error
      owner.assertActive()
      if (!retry) {
        if (ownerProjectId)
          useProjectStore.getState().removeSessionFromProject(ownerProjectId, session.id)
        await deleteSession(session.id, scope)
        owner.assertActive()
      }
      dispatchDiagnostic(
        createDiagnostic("hostSessionRefused", { source: "chat", message: error.code }),
        undefined,
        explicitHostPersonalSinkContext("background-service")
      )
      throw error
    }

    owner.assertActive()
    // The agent's default runtime (ADR-0220), set before anything can send on
    // the conversation. A default whose target is gone keeps the app default and
    // says so; it never picks a different agent for the user. An engine the
    // person picked on the welcome is theirs, and stays.
    if (session.characterId && !draft?.runtimeRef)
      await applyCharacterDefaultRuntime(session.id, session.characterId)

    owner.assertActive()
    if (partial?.activate ?? true) {
      useChatStore.getState().setActiveSession(session.id)
      if (draft?.ephemeralSkillIds?.length) {
        useChatStore.getState().setEphemeralSkillIds(draft.ephemeralSkillIds, session.id)
      }
      // Fourth side effect: the conversation list has to *show* it. Activation
      // puts the conversation in the pane, but the sidebar keeps its own
      // narrowing — the Archived view, a search still in the field, a quick
      // filter from yesterday — and any of those leaves the new row off screen.
      // The list undoes only what is actually hiding it
      // (`use-conversation-reveal.ts`).
      useUIStore.getState().requestConversationReveal(session.id)
    }
    // Announced unconditionally. A plugin listening for a new conversation wants
    // to hear about every one, including the ones a machine started.
    emitSystemBusEvent(SystemEvents.SESSION_CREATED, { sessionId: session.id })

    return session
  }
}

/**
 * The caller's seed with the welcome draft's identity and lane filled in where
 * the caller left them open. A character never joins a team or squad seed:
 * those conversations have an executor of their own.
 */
function withDraftSeed(seed: SessionSeed, draft: NewChatDraftSeed | undefined): SessionSeed {
  if (!draft) return seed
  const ownsIdentity = Boolean(seed.characterId || seed.teamId || seed.squadId)
  return {
    ...seed,
    ...(draft.characterId && !ownsIdentity ? { characterId: draft.characterId } : {}),
    ...(draft.runtimeRef && seed.runtimeRef === undefined ? { runtimeRef: draft.runtimeRef } : {}),
    ...(draft.composition && seed.composition === undefined
      ? { composition: draft.composition }
      : {}),
  }
}

/**
 * Pin a new conversation to its agent's default runtime. Lazy imports: the
 * runtime stores and the host client are only needed when an agent names a
 * runtime, which most conversations never do.
 */
async function applyCharacterDefaultRuntime(sessionId: string, characterId: string): Promise<void> {
  const agent = await resolveCharacterById(characterId)
  if (!agent?.runtime) return
  const [{ applyAgentRuntimeToSession }, { useExternalAgentStore }] = await Promise.all([
    import("@/lib/agents/runtime-binding"),
    import("@/stores/agent/external-agent-store"),
  ])
  const { selectExternalAgent } = await import("@/lib/agent/external-agent-selection")
  const { getRemoteHostConfig } =
    await import("@/lib/ai/agent/external/runtimes/remote/remote-host-configs")
  const resolution = await applyAgentRuntimeToSession(sessionId, agent, {
    hasLocalExternalAgent: (agentId) => {
      const external = useExternalAgentStore.getState()
      return external.agents[agentId]?.enabled === true
    },
    getHostConfig: getRemoteHostConfig,
    chooseSessionRuntimeRef,
    selectExternalAgent,
  })
  if (resolution && !resolution.ok) {
    dispatchDiagnostic(
      createDiagnostic("agentRuntimeUnavailable", { source: "chat", message: resolution.reason }),
      undefined,
      explicitHostPersonalSinkContext("background-service")
    )
  }
}
