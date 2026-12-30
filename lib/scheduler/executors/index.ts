/**
 * Task executor registry for the app scheduler.
 *
 * `registerBuiltInExecutors()` registers every executor that lives in this
 * directory. Which of them may run on the current host is decided by
 * `lib/scheduler/host-support.ts` (capability-based; executors do NOT branch
 * on `isTauri()`), so the same registry runs on the Tauri desktop, the
 * headless Node backend, the mobile shell and a plain browser and fails with a
 * structured `unsupported-on-host` reason where the host lacks a capability.
 *
 *   - chat            → drives a Claude session via sidecar-client sendPrompt,
 *                       feeding the SAME `resolveSendOptions` pipeline the
 *                       interactive composer uses (character / agent mode /
 *                       skills / allowed tools / MCP / built-in tools / …).
 *   - agent           → chat + bound character (a.k.a. agent persona).
 *   - skill           → chat + one ad-hoc skill on top of the character set.
 *   - external-agent  → drives an ACP agent (Claude Desktop, Cursor, …) via
 *                       lib/ai/agent/external/manager:executeOnExternalAgent.
 *   - script          → runs an inline script through the host shell.
 *   - background-command / monitor → jobs supervisor (host-neutral RPC).
 *   - backup          → builds & writes an encrypted backup (local / WebDAV /
 *                       GitHub / Google Drive).
 *   - workflow        → runs a published visual workflow (`workflow-executor.ts`).
 *   - test            → diagnostic echo executor (`test-executor.ts`).
 *   - plugin          → routes to the registered plugin handler.
 *   - custom          → user/plugin-supplied executor registered at runtime
 *                       under the "custom" type; fails with EXECUTOR_NOT_FOUND
 *                       when nothing is registered (never a silent no-op).
 *   - twin / radar-report / agent-team / goal / plan
 *                     → subsystem executors registered here as well.
 *
 * `initSchedulerSystem` calls `registerBuiltInExecutors()` at boot. A scheduler
 * started without it (a lifecycle write that lands before the initializer
 * mounts) loads this module on demand through `../executor-owners.ts` when a
 * built-in task comes due, which is why the registered types are declared
 * there as `BUILT_IN_EXECUTOR_TASK_TYPES`.
 *
 * A feature module's task types (`im-push`, the connectors') arrive through
 * its manifest's `taskExecutors` and `../module-executors.ts`, not here.
 *
 * Connector task types (`connection:*`) are registered by the `integrations`
 * boot bundle. `provider-diagnostics-refresh` is registered by
 * `lib/provider-diagnostics/refresh.ts`, which the scheduler also loads on
 * demand through `../executor-owners.ts` when the boot that installs it never
 * ran.
 */

import { bindPersonalEgressOptions } from "@/lib/execution/personal-egress"
import type {
  AgentTaskPayload,
  ChatLikeTaskPayload,
  ExternalAgentTaskPayload,
  ScheduledTask,
  SkillTaskPayload,
  TaskExecution,
  TaskExecutionPhaseOutcome,
  TaskExecutorResult,
} from "@/types/scheduler"
import { openWorkspaceBundleTurnLease } from "@/lib/task-workspace/run-lease"
import { useTaskWorkspaceStore } from "@/stores/task-workspace-store"
import {
  acquireWorkspaceBundle,
  getWorkspaceBundle,
  type BeginTaskWorkspaceTurn,
} from "@/lib/task-workspace/client"
import { resolveSessionWorkspaceRoot } from "@/lib/task-workspace/session-execution-context"
import { bundleProvisioningForPath } from "@/lib/task-workspace/workspace-provisioning"
import { contextEnvironment } from "@/lib/db/project-environments"
import { EnvironmentUnavailableError } from "@/lib/project-environment/environment-choice"
import { remapExactRoots } from "@/lib/task-workspace/root-aliases"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import {
  executeProjectEnvironment,
  type ProjectEnvironmentExecutionResult,
} from "@/lib/project-environment/executor"
import { measurePhase, recordPhase } from "../execution-phases"
import { scheduleAuthorization } from "../local-authorization"
import { registerTaskPrewarmer } from "../prewarm"
import { resolveEnvironmentForRun } from "@/lib/project-environment/resolve-environment"
import { isDeliveryUncertainError } from "../delivery-errors"
import { createTaskStepRetry } from "../retry-policy"
import { readRetryAttempts } from "../task-revision"
import { schedulerDb } from "../scheduler-db"
import { registerTaskExecutor, type TaskExecutor } from "../task-scheduler"
import { BUILT_IN_EXECUTOR_TASK_TYPES, type BuiltInExecutorTaskType } from "../executor-owners"
import { executePluginTask } from "./plugin-executor"
import { executeBackupTask } from "./backup-executor"
import { executeTwinTask } from "./twin-executor"
import { executeExternalSyncRenewalTask } from "@/lib/external-services/sync/renewal"
import { executeGithubIssueSyncTask } from "./github-issue-sync-executor"
import { executeRadarReportTask } from "./radar-report-executor"
import { executeAgentTeamTask } from "./team-executor"
import { executeGoalTask } from "./goal-executor"
import { scheduledSessionAttribution } from "./session-attribution"
import {
  listAvailableTaskSkillIds,
  loadOwningWorkspace,
  missingOwningWorkspaceError,
  resolveScheduledWorkspaceTrust,
  type ScheduledWorkspaceTrust,
} from "./owning-workspace"
import { executePlanTask } from "./plan-executor"
import { executeBotTask } from "./bot-executor"
import { executeBackgroundCommandTask, executeMonitorTask } from "./background-job-executor"
import { executeInlineScript } from "../script-executor"
import { normalizeInlineScriptPayload } from "../task-wire"
import {
  sendPrompt,
  onClaudeMessage,
  interruptSession,
  approveTool,
} from "@/lib/ai/agent/execution/sidecar-client"
import { ensureSidecarReady } from "@/lib/native/local-runtime"
import {
  createUnattendedPermissionResponder,
  needsApprovalSummary,
  type UnattendedPermissionResponder,
} from "@/lib/ai/agent/execution/permissions/unattended-responder"
import { createUnattendedPark } from "@/lib/ai/agent/execution/permissions/unattended-park"
import { registerCaptureResponder } from "@/lib/ai/agent/execution/hitl/approval-registry"
import { holdExecutionClock } from "../execution-clock"
import type {
  AppSettings,
  BuiltinToolsConfig,
  ChatSession,
  ClaudeEvent,
  ExplicitToolAllowedEvent,
  PermissionRequestEvent,
  SendOptions,
} from "@cognia/agent-config-types"
import type { OutboundToolPlannerOptions } from "@/lib/policy/action-review/plan-tool-call"
import { createSession, getSession } from "@/lib/db/sessions"
import {
  beginAgentTaskAttempt,
  linkAgentTaskAttemptExecution,
  linkAgentTaskAttemptExecutionRun,
  settleAgentTaskAttempt,
} from "@/lib/db/agent-tasks"
import { getSettings } from "@/lib/db/settings"
import { activeDatabaseSignal } from "@/lib/db/schema"
import { resolveSendOptions } from "@/lib/claude/build-options"
import { appPresetCatalog } from "@/lib/agent/composition/app-preset-catalog"
import { selectionFromLegacyModeId } from "@/lib/agent/composition/legacy-mode-mapping"
import { visiblePresets } from "@/lib/agent/composition/preset-catalog"
import { resolveCharacterById } from "@/lib/db/characters"
import {
  AGENT_CAPABILITY_GRANT_SCHEMA_VERSION,
  type AgentCapabilityGrantV1,
} from "@cognia/agent-config-types/agent-capability-grant"
import { classifyTurnResult, type TurnOutcome } from "@cognia/agent-config-types/turn-outcome"
import { executeOnExternalAgent, getExternalAgentManager } from "@/lib/ai/agent/external/manager"
import { isHeadlessHost } from "@/lib/platform/detect"
import {
  ensureHostAgentPlacement,
  placeDispatchedAgent,
  type HostAgentPlacement,
} from "@/lib/sandbox/host-agent-placement"
import { loggers } from "@cognia/logging"
import { assertTaskTypeSupportedOnHost } from "../host-support"
import { executeTestTask } from "./test-executor"
import { executeWorkflowTask } from "./workflow-executor"
import { SSH_WORKSPACE_SCHEDULE_REFUSAL } from "../ssh-workspace-schedule"

const log = loggers.scheduler

// =============================================================================
// Public payload aliases
// =============================================================================

export type { AgentTaskPayload, SkillTaskPayload, ExternalAgentTaskPayload }

// =============================================================================
// Common types
// =============================================================================

type ChatExecutionResult = TaskExecutorResult

async function openScheduledWritableBundle(
  task: ScheduledTask,
  execution: TaskExecution,
  sourceRoot: string,
  agentKind: "scheduled-chat" | "scheduled-script" | "scheduled-external-agent",
  base: NonNullable<BeginTaskWorkspaceTurn["base"]> = { kind: "remoteDefault" },
  sessionId: string = task.id,
  // The run's cancel. Aborting it while the worktree is being created cancels
  // the checkout on the host (keyed by this task as its owner), which kills the
  // git it waits on instead of letting a cancelled run finish its checkout.
  signal?: AbortSignal,
  executionRunId?: string
) {
  const turnId = execution.runRevision ?? execution.id
  const origin = agentKind === "scheduled-chat" ? undefined : ({ kind: "local" } as const)
  const primaryLogicalRootId = "primary"
  // A scheduled run gets a fresh worktree with no `node_modules` every time it
  // fires. Whatever the workspace provisions its chat worktrees with applies
  // here for the same reason and by the same consent.
  const provisioning = await bundleProvisioningForPath(sourceRoot).catch(() => ({}))
  const bundle = await acquireWorkspaceBundle(
    {
      ownerType: "scheduled",
      ownerRef: task.id,
      environmentKind: "managed",
      base,
      roots: [
        {
          logicalRootId: primaryLogicalRootId,
          role: "primary",
          sourceRoot,
        },
      ],
      ...provisioning,
    },
    { signal, origin }
  )
  signal?.throwIfAborted()
  const lease = await openWorkspaceBundleTurnLease(
    bundle,
    primaryLogicalRootId,
    {
      executorStopRequired:
        agentKind === "scheduled-chat" || agentKind === "scheduled-external-agent",
      taskId: `scheduled:${task.id}`,
      sessionId,
      runId: `scheduled:${turnId}:${agentKind}`,
      ...(executionRunId && { executionRunId }),
      turnId,
      attemptId: "a1",
      surface: "scheduler",
      agentId: "scheduler",
      agentKind,
      workspaceRoot: sourceRoot,
      base,
    },
    origin
  )
  if (!lease) throw new Error("Scheduled Registry Bundle Turn is unavailable")
  return lease
}

// =============================================================================
// Legacy payload field migration
// =============================================================================

const legacyWarnedTaskIds = new Set<string>()

/**
 * Old `conversational-task-authoring` versions wrote `payload.message` (chat)
 * and `payload.agentTask` (agent) instead of the canonical `prompt`. This
 * helper transparently rewrites those legacy keys into `prompt` so existing
 * IndexedDB rows keep working. We log a one-time warning per task id so
 * stragglers are surfaced without spamming.
 */
function reconcileLegacyPromptFields(
  taskId: string,
  payload: Record<string, unknown>
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...payload }

  if (typeof next.prompt !== "string" || next.prompt.trim().length === 0) {
    if (typeof next.message === "string" && next.message.trim().length > 0) {
      next.prompt = next.message
      delete next.message
      if (!legacyWarnedTaskIds.has(taskId)) {
        legacyWarnedTaskIds.add(taskId)
        log.warn(
          "[deprecated] Scheduled task payload uses `message` instead of `prompt`. Auto-migrating; please update authoring code.",
          { taskId }
        )
      }
    } else if (typeof next.agentTask === "string" && next.agentTask.trim().length > 0) {
      next.prompt = next.agentTask
      delete next.agentTask
      if (!legacyWarnedTaskIds.has(taskId)) {
        legacyWarnedTaskIds.add(taskId)
        log.warn(
          "[deprecated] Scheduled task payload uses `agentTask` instead of `prompt`. Auto-migrating; please update authoring code.",
          { taskId }
        )
      }
    }
  }

  // Older agent drafts nested model / maxSteps under `payload.config`. Hoist
  // them so the executor can treat them like every other ChatLikeTaskPayload
  // field.
  if (next.config && typeof next.config === "object" && !Array.isArray(next.config)) {
    const cfg = next.config as Record<string, unknown>
    if (typeof cfg.model === "string" && next.model === undefined) next.model = cfg.model
    if (typeof cfg.maxSteps === "number" && next.maxTurns === undefined)
      next.maxTurns = cfg.maxSteps
    delete next.config
  }

  return next
}

// =============================================================================
// Agent mode resolution
// =============================================================================

/** Missing saved modes must stop a job. Only explicit null suppresses its mode. */
function resolveAgentMode(taskId: string, agentModeId: string | null | undefined) {
  if (agentModeId == null) return agentModeId
  const presets = visiblePresets(appPresetCatalog(), {
    developerMode: false,
    includeExperimental: true,
  })
  const { selection, warning } = selectionFromLegacyModeId(
    agentModeId,
    new Set(presets.map((p) => p.id))
  )
  if (selection.orchestration === "workflow") {
    throw new Error(`Scheduled chat task ${taskId} requires a workflow task with a workflow target`)
  }
  if (warning || !agentModeId.trim()) {
    throw new Error(`Scheduled task ${taskId} requires an unavailable agent mode: ${agentModeId}`)
  }
  return selection
}

// =============================================================================
// Override layering — keep parity with hooks/chat/use-agent-chat.ts merge
// =============================================================================

function unionStrings(...sources: (readonly string[] | undefined)[]): string[] {
  const out = new Set<string>()
  for (const src of sources) {
    if (!src) continue
    for (const s of src) out.add(s)
  }
  return [...out]
}

/**
 * The payload's per-run capability knobs as one grant for `resolveSendOptions`
 * (`packages/agent-config-types/src/agent-capability-grant.ts`).
 *
 * These used to be patched onto the resolved `SendOptions`, which ran after the
 * tool filter, Restricted Mode and the finalizer, and let a task widen its own
 * run: `disallowedTools` replaced the character's, the tool filter's, the MCP
 * servers' and the IM safeguard's denials, and `permissionMode` was assigned
 * over the whole permission chain. As a grant each knob enters at the stage of
 * the profile field it extends:
 *
 *   - `model`, `effort`, `maxTurns`     → head of their chains (the provider is
 *                                          re-derived for the model, not kept)
 *   - `appendSystemPrompt`              → instruction fragment
 *   - `allowedTools`                    → joins the allow list, then clamped
 *   - `disallowedTools`                 → joins the deny list; never replaces it
 *   - `mcpServerIds`                    → exactly these enabled servers
 *   - `disabledSkillIds`                → skill removals
 *   - `permissionMode`                  → a cap: it can lower the resolved
 *                                          mode, never raise it
 *   - `permissionProfile`               → the unattended profile; always
 *                                          present, empty meaning the host's
 *                                          ceiling (ADR-0224)
 *
 * Always a grant: every scheduled turn is unattended, so it always carries a
 * profile even when the payload customises nothing else.
 */
function buildSchedulerCapabilityGrant(
  task: Pick<ScheduledTask, "id">,
  payload: ChatLikeTaskPayload
): AgentCapabilityGrantV1 {
  const grant: AgentCapabilityGrantV1 = {
    schemaVersion: AGENT_CAPABILITY_GRANT_SCHEMA_VERSION,
    source: { kind: "scheduler", id: task.id },
  }
  if (payload.model?.trim()) {
    grant.model = payload.model.trim()
    grant.provider = payload.provider
  }
  if (payload.effort) {
    grant.effort = payload.effort
  }
  if (typeof payload.maxTurns === "number") {
    grant.maxTurns = payload.maxTurns
  }
  if (payload.appendSystemPrompt?.trim()) {
    grant.instructions = [payload.appendSystemPrompt.trim()]
  }
  const addTools = payload.allowedTools?.filter(Boolean) ?? []
  const denyTools = payload.disallowedTools?.filter(Boolean) ?? []
  if (addTools.length > 0 || denyTools.length > 0) {
    grant.tools = {
      ...(addTools.length > 0 ? { add: addTools } : {}),
      ...(denyTools.length > 0 ? { deny: denyTools } : {}),
    }
  }
  if (payload.mcpServerIds) {
    // `only` narrows the resolved subset to these ids and `add` brings in the
    // ones the character did not pick, so the run gets exactly these enabled
    // servers. An empty list means no MCP servers.
    grant.mcpServers = { only: [...payload.mcpServerIds], add: [...payload.mcpServerIds] }
  }
  if (payload.disabledSkillIds?.length) {
    grant.skills = { remove: [...payload.disabledSkillIds] }
  }
  if (payload.permissionMode) {
    grant.permissionMode = payload.permissionMode
  }
  grant.permissionProfile = { ...(payload.permissionProfile ?? {}) }
  return grant
}

/**
 * App settings for this run with the payload's `builtinTools` patch applied, so
 * the resolver enables the built-in tool groups the same way it would for the
 * user's own settings.
 */
function withPayloadBuiltinTools(
  appSettings: AppSettings | null,
  payload: ChatLikeTaskPayload
): AppSettings | null {
  if (!payload.builtinTools) return appSettings
  const baseTools: BuiltinToolsConfig = appSettings?.builtinTools ?? {
    fileExtras: false,
    git: false,
    process: false,
    environment: false,
    shellAdvanced: false,
  }
  const builtinTools = { ...baseTools, ...payload.builtinTools }
  return appSettings
    ? { ...appSettings, builtinTools }
    : ({ builtinTools } as unknown as AppSettings)
}

/**
 * Union the payload's extra readable directories onto the resolved set. This
 * is path scope, not a capability: it adds no tool and survives the resolver's
 * clamps unchanged.
 */
function applyPayloadDirectories(base: SendOptions, payload: ChatLikeTaskPayload): SendOptions {
  if (!payload.additionalDirectories?.length) return base
  return {
    ...base,
    additionalDirectories: unionStrings(base.additionalDirectories, payload.additionalDirectories),
  }
}

// =============================================================================
// Session resolution + ad-hoc skill injection
// =============================================================================

interface PreparedSession {
  session: ChatSession
  /** True when the executor created this session for the run (vs. resumed). */
  created: boolean
}

async function resolveOrCreateSession(
  task: ScheduledTask,
  payload: ChatLikeTaskPayload,
  options: { characterId?: string; runId?: string }
): Promise<PreparedSession | { error: string }> {
  if (payload.sessionId) {
    const existing = await getSession(payload.sessionId)
    if (!existing) {
      return { error: `Session not found: ${payload.sessionId}` }
    }
    return { session: existing, created: false }
  }

  const isTeam = !!payload.teamId
  const session = await createSession({
    title: payload.sessionTitle ?? `${task.name} (scheduled)`,
    programmaticCreator: "scheduler",
    kind: isTeam ? "team" : "direct",
    characterId: options.characterId,
    teamId: payload.teamId,
    ...(payload.model ? { model: payload.model, providerOverride: payload.provider } : {}),
    executionContext: payload.executionContext,
    ...scheduledSessionAttribution(task, options.runId),
  })
  return { session, created: true }
}

/**
 * A `skill` task names one skill on top of the character's own set. It rides
 * `ephemeralSkillIds`, the composer's explicit attachment, so the resolver
 * delivers it whatever its invocation policy and clamps its declared tools like
 * every other skill's. A skill that is neither enabled in the task's workspace
 * nor contributed by a plugin fails the run instead of running without it.
 */
async function assertTaskSkillAvailable(
  skillId: string,
  projectId: string | null
): Promise<string | null> {
  const available = await listAvailableTaskSkillIds([skillId], projectId)
  return available.has(skillId) ? null : `Skill "${skillId}" is not enabled`
}

/**
 * The agent a run is bound to must still exist. Resolving a deleted id would
 * otherwise run the task as a persona-less default agent with none of the
 * agent's tools, skills or knowledge — a silent change of who does the work.
 */
async function assertAgentAvailable(characterId: string | undefined): Promise<string | null> {
  if (!characterId) return null
  const character = await resolveCharacterById(characterId)
  return character ? null : `Agent "${characterId}" not found`
}

// =============================================================================
// Workspace roots — confinement and the trust proof follow the lease
// =============================================================================

/**
 * Point workspace confinement at the directories the run actually works in.
 *
 * `resolveSendOptions` derives `confinement.roots` from the cwd and additional
 * directories it resolved (the source checkout). A scheduled run then moves
 * both: payload `additionalDirectories` are unioned on top, and a task lease
 * swaps cwd and additionalDirectories for bundle aliases. Without this, the
 * roots still name the source checkout. Every write in the alias then counts
 * as escaping the workspace and, with nobody there to approve it, ends the run
 * `needs_approval`, while writes into the source checkout the lease exists to
 * protect pass. Same derivation as build-options: cwd plus every additional
 * directory.
 */
function alignConfinementRoots(options: SendOptions): SendOptions {
  if (!options.confinement?.enabled) return options
  const roots = new Set<string>()
  if (options.cwd) roots.add(options.cwd)
  for (const dir of options.additionalDirectories ?? []) {
    if (dir) roots.add(dir)
  }
  if (roots.size === 0) {
    const { confinement: _dropped, ...rest } = options
    return rest
  }
  return { ...options, confinement: { ...options.confinement, roots: [...roots] } }
}

/**
 * Which source root each alias of a scheduled lease checks out, limited to the
 * aliases the lease actually made active.
 *
 * A borrowed canonical bundle was acquired over the owning workspace's roots,
 * one lease per root keyed by the root's id (`ensureSessionExecutionBundle`).
 * A scheduled writable bundle is acquired over the one bound root and answers
 * with it as the primary alias. A root this cannot place gets no alias, so its
 * grant does not travel.
 */
function leaseAliasesBySource(
  lease: { primaryAlias: string; additionalAliases: readonly string[] },
  source: {
    canonicalBundle: { leases: readonly { logicalRootId: string; aliasPath: string }[] } | null
    project: Project | null
    boundWorkspaceRoot: string
  }
): Map<string, string> {
  const aliases = new Map<string, string>()
  if (!source.canonicalBundle) {
    aliases.set(source.boundWorkspaceRoot.trim(), lease.primaryAlias)
    return aliases
  }
  const active = new Set([lease.primaryAlias, ...lease.additionalAliases])
  const aliasByRootId = new Map(
    source.canonicalBundle.leases.map((root) => [root.logicalRootId, root.aliasPath] as const)
  )
  for (const root of source.project?.roots ?? []) {
    const alias = aliasByRootId.get(root.id)
    if (alias && active.has(alias)) aliases.set(root.path.trim(), alias)
  }
  return aliases
}

/**
 * Carry the Workspace Trust proof onto the aliases a task lease runs in.
 *
 * `resolveSendOptions` stamps `trustedWorkspaceRoots` with the owning
 * workspace's source roots. The sidecar honours only a trusted root that is
 * also active for the send, so once a lease re-points cwd and
 * additionalDirectories at bundle aliases, the source paths prove nothing and
 * native SDK skills/plugins are refused. Each alias inherits the grant of the
 * exact source root it checks out, the rule the connector loop applies. An
 * alias whose source is not a trusted root stays unproven.
 */
function alignTrustedWorkspaceRoots(
  options: SendOptions,
  aliasesBySource: ReadonlyMap<string, string>
): SendOptions {
  if (!options.trustedWorkspaceRoots?.length) return options
  return {
    ...options,
    trustedWorkspaceRoots: remapExactRoots(options.trustedWorkspaceRoots, aliasesBySource),
  }
}

/**
 * The reason a scheduled run ended `needs_approval`: the tools the unattended
 * responder turned away, and the roots an untrusted workspace ran restricted
 * for. Restricted Mode removes its tools before the turn starts, so the model
 * never asks for them and no denial is recorded. The untrusted roots are the
 * only evidence the run did less than a trusted one would have.
 */
function scheduledNeedsApprovalSummary(
  permissions: UnattendedPermissionResponder,
  trust: ScheduledWorkspaceTrust
): string {
  if (!trust.restricted) return needsApprovalSummary(permissions)
  const roots = trust.untrustedRoots.length > 0 ? trust.untrustedRoots.join(", ") : null
  const restriction = trust.unverified
    ? `Workspace Trust could not be verified for ${roots ?? "the owning workspace"}, so the run had no disk or host-mutating tools`
    : `workspace not trusted (${roots ?? "the owning workspace"}), so the run had no disk or host-mutating tools`
  return `${needsApprovalSummary(permissions)}; ${restriction}`
}

/** The restriction a run carried, for its output: present only when it ran restricted. */
function workspaceTrustOutput(trust: ScheduledWorkspaceTrust): Record<string, unknown> {
  if (!trust.restricted) return {}
  return {
    workspaceTrust: {
      restricted: true,
      untrustedRoots: [...trust.untrustedRoots],
      ...(trust.unverified ? { unverified: true } : {}),
    },
  }
}

// =============================================================================
// Run timing — overlap independent reads and record where the time went
// =============================================================================

/**
 * Start a read now and await it later. The no-op handler keeps a rejection
 * from surfacing as unhandled when an earlier step returns before the result
 * is awaited; awaiting the returned promise still rejects as usual.
 */
function inFlight<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => undefined)
  return promise
}

/**
 * The session step: the bound agent is checked before a session is minted for
 * it, and an appended-to session's own agent binding is checked after.
 */
async function prepareRunSession(
  task: ScheduledTask,
  payload: ChatLikeTaskPayload,
  characterId: string | undefined,
  runId: string
): Promise<PreparedSession | { error: string }> {
  const missingAgent = await assertAgentAvailable(characterId)
  if (missingAgent) return { error: missingAgent }
  const sessionResult = await resolveOrCreateSession(task, payload, { characterId, runId })
  if ("error" in sessionResult) return sessionResult
  if (!characterId) {
    // An appended-to session carries its own agent binding.
    const missingSessionAgent = await assertAgentAvailable(sessionResult.session.characterId)
    if (missingSessionAgent) return { error: missingSessionAgent }
  }
  return sessionResult
}

function environmentSetupPhaseOutcome(
  setup: ProjectEnvironmentExecutionResult
): TaskExecutionPhaseOutcome | undefined {
  if (setup.reused) return "reused"
  if (setup.joined) return "joined"
  return undefined
}

/** `first-response` only when the host answered at all; `turn` always. */
function recordTurnPhases(
  execution: TaskExecution,
  promptSentAt: number,
  firstEventAt: number | null,
  settledAt: number
): void {
  if (firstEventAt !== null) {
    recordPhase(execution, "first-response", promptSentAt, firstEventAt)
  }
  recordPhase(execution, "turn", promptSentAt, settledAt)
}

// =============================================================================
// Core chat-style runner — used by chat, agent, and skill executors
// =============================================================================

interface RunChatPromptOptions {
  characterId?: string
  skillId?: string
  signal?: AbortSignal
  /**
   * The execution run this turn runs as, when it is a child run of a parent
   * (ADR-0264 §5): its authority, credentials, outbound plan and workspace
   * lease are that run's. Default: the scheduler execution's id.
   */
  executionRunId?: string
}

async function runChatPrompt(
  task: ScheduledTask,
  execution: TaskExecution,
  payload: ChatLikeTaskPayload,
  options: RunChatPromptOptions = {}
): Promise<ChatExecutionResult> {
  // Host gate: chat-style tasks drive a Claude turn through the sidecar. The
  // desktop and the headless Node backend both provide it; a plain browser does not.
  const refused = assertTaskTypeSupportedOnHost(task.type)
  if (refused) return refused
  const executionRunId = options.executionRunId ?? execution.id

  if (!payload.prompt || !payload.prompt.trim()) {
    return { success: false, error: "Empty prompt" }
  }

  let modeSelection: ReturnType<typeof resolveAgentMode>
  try {
    modeSelection = resolveAgentMode(task.id, payload.agentModeId)
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) }
  }

  // Settings do not depend on anything the session step decides, so the read
  // starts now and overlaps it instead of queueing behind it.
  const settingsRead = inFlight(
    getSettings().catch((err): AppSettings | null => {
      log.warn("Scheduler: getSettings failed; continuing with no app defaults", {
        err: String(err),
      })
      return null
    })
  )

  // 1. Resolve / create the session. The bound agent is checked first so a
  // deleted agent fails the run before a session is minted for it.
  const sessionResult = await measurePhase(execution, "session", () =>
    prepareRunSession(task, payload, options.characterId, execution.id)
  )
  if ("error" in sessionResult) {
    return { success: false, error: sessionResult.error }
  }
  const { session } = sessionResult
  const sessionId = session.id

  // Real schedule producers persist the owning session id, not a second copy
  // of its execution binding. Prefer an explicit frozen payload context for
  // migrated rows, otherwise use the resolved session's canonical binding.
  // Known as soon as the session is, so the bundle and environment reads it
  // names start here and overlap the send-options work below.
  const executionContext = payload.executionContext ?? session.executionContext
  // A conversation in a lightweight SSH workspace (ADR-0082 D1.2) works over a
  // connection this desktop holds only while someone is here, and nothing on
  // that machine can run it unattended. Scheduled runs there need Cognia Host
  // installed on it; every task write refuses such a target
  // (`../ssh-workspace-schedule.ts`), so this catches a row stored before.
  if (executionContext?.workspaceBinding?.kind === "ssh") {
    return { success: false, error: SSH_WORKSPACE_SCHEDULE_REFUSAL }
  }
  const canonicalExecution = executionContext?.execution
  const canonicalManaged = canonicalExecution && canonicalExecution.mode !== "local"
  const canonicalBundleRead = inFlight(
    canonicalManaged && canonicalExecution.bundleId
      ? getWorkspaceBundle(canonicalExecution.bundleId).catch(() => null)
      : Promise.resolve(null)
  )
  const environmentRead = inFlight(contextEnvironment(executionContext))

  // 2. Pull AppSettings and resolve full SendOptions through the same
  // pipeline the interactive composer uses.
  const sendOptionsStartedAt = Date.now()
  const appSettings = await settingsRead

  const capabilityGrant = buildSchedulerCapabilityGrant(task, payload)

  // A schedule fires for the workspace that owns its conversation, which is
  // almost never the one the user happens to be looking at when it fires — and
  // often nothing is on screen at all. Resolving against the UI pointer here
  // would hand a cron job someone else's skills, servers and instructions. One
  // id answers both the capability scope and the send-time workspace, so the
  // two cannot attribute the run to different workspaces.
  // A conversation this run just created was stamped by `createSession`, which
  // falls back to the UI-active workspace when the task names none. The task is
  // the authority for that session: an unbound task has no owning workspace.
  const sessionProjectId = sessionResult.created ? task.projectId : session.projectId
  const owningProjectId = payload.executionContext?.projectId ?? sessionProjectId ?? null
  // Independent reads: the workspace load overlaps the skill check. The skill
  // verdict is still read first, so a missing skill fails the run exactly as
  // before, and the workspace load never throws (it degrades to Restricted).
  const owningRead = inFlight(loadOwningWorkspace(owningProjectId, { taskId: task.id }))
  if (options.skillId) {
    const missingSkill = await assertTaskSkillAvailable(options.skillId, owningProjectId)
    if (missingSkill) {
      recordPhase(execution, "send-options", sendOptionsStartedAt, Date.now())
      return { success: false, error: missingSkill }
    }
  }
  const owning = await owningRead
  // A task bound to a workspace that no longer exists must not quietly run
  // with none: that would drop the workspace's roots, skills and Workspace
  // Trust gate (an unbound run is ungated). It says to rebind instead.
  if (owning.missing && owningProjectId) {
    recordPhase(execution, "send-options", sendOptionsStartedAt, Date.now())
    return { success: false, error: missingOwningWorkspaceError(owningProjectId) }
  }
  const activeProject = owning.project
  // Same gate, same workspace as an interactive turn: a schedule must not be
  // the way around Restricted Mode for a checkout the user never trusted.
  const workspaceTrust = await resolveScheduledWorkspaceTrust(owning, {
    taskId: task.id,
  })

  let resolved: SendOptions
  try {
    const { getExecutionRun } = await import("@/lib/db/execution-runs")
    const scheduledRun = await getExecutionRun(executionRunId)
    resolved = await resolveSendOptions({
      ...(scheduledRun ? { executionIdentity: { runId: scheduledRun.id, sessionId } } : {}),
      // `resolveSendOptions` scopes skills, MCP servers, memory and RAG by
      // `session.projectId` first, so the session it reads must carry the
      // owning workspace, not the UI-active one `createSession` stamped.
      session: { ...session, projectId: owningProjectId ?? undefined },
      appSettings: withPayloadBuiltinTools(appSettings, payload),
      ...(modeSelection === null ? { agentMode: null } : { compositionSelection: modeSelection }),
      capabilityGrants: [capabilityGrant],
      ...(options.skillId ? { ephemeralSkillIds: [options.skillId] } : {}),
      activeProject,
      workspaceRestricted: workspaceTrust.restricted,
      trustedWorkspaceRoots: workspaceTrust.trustedRoots,
    })
  } catch (err) {
    recordPhase(execution, "send-options", sendOptionsStartedAt, Date.now())
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err),
    }
  }
  recordPhase(execution, "send-options", sendOptionsStartedAt, Date.now())

  // 3. Path scope only; every capability knob went through the resolver.
  let finalOptions = applyPayloadDirectories(resolved, payload)

  // Scheduled managed-worktree runs fail closed: unlike an interactive run,
  // there is nobody present to approve bypassing failed isolation/setup. The
  // durable workspaceKey binds subsequent schedule fires to the same chat
  // worktree while each execution still gets its own versioned TaskRun.
  const canonicalBundle = await canonicalBundleRead
  if (
    canonicalManaged &&
    (!canonicalBundle ||
      canonicalBundle.state !== "active" ||
      canonicalBundle.environmentKind === "imported")
  ) {
    return { success: false, error: "Scheduled workspace canonical bundle is unavailable" }
  }
  const canonicalPrimary = canonicalBundle?.leases.find((lease) => lease.role === "primary")
  const requestedRootIds = new Set(
    canonicalExecution?.roots.map((root) => root.logicalRootId) ?? []
  )
  const canonicalRootIds = new Set(
    canonicalBundle?.leases.map((lease) => lease.logicalRootId) ?? []
  )
  if (
    canonicalManaged &&
    (!canonicalPrimary ||
      requestedRootIds.size !== canonicalRootIds.size ||
      [...requestedRootIds].some((rootId) => !canonicalRootIds.has(rootId)))
  ) {
    return { success: false, error: "Scheduled workspace root leases are stale" }
  }
  const boundWorkspaceRoot = canonicalManaged
    ? canonicalPrimary!.aliasPath
    : executionContext
      ? resolveSessionWorkspaceRoot(executionContext)
      : undefined
  if (executionContext && !boundWorkspaceRoot) {
    return { success: false, error: "Scheduled workspace is missing on this device" }
  }
  const taskLeaseInput: BeginTaskWorkspaceTurn | null = executionContext
    ? {
        taskId: executionContext.taskWorkspace.taskId,
        sessionId,
        runId: `scheduled:${execution.runRevision ?? execution.id}`,
        agentId: "scheduler",
        agentKind: "scheduled-chat",
        workspaceRoot: boundWorkspaceRoot!,
        workspaceKey: executionContext.taskWorkspace.workspaceKey,
        base:
          executionContext.location === "managedWorktree" &&
          executionContext.baseRef &&
          executionContext.baseRef !== "HEAD"
            ? { kind: "gitRef", gitRef: executionContext.baseRef }
            : { kind: "workingState" },
        executionRunId,
        surface: "scheduler",
      }
    : null
  const taskLease = taskLeaseInput
    ? await measurePhase(execution, "workspace-lease", () =>
        canonicalManaged
          ? openWorkspaceBundleTurnLease(canonicalBundle!, canonicalPrimary!.logicalRootId, {
              ...taskLeaseInput,
              executorStopRequired: true,
            })
          : openScheduledWritableBundle(
              task,
              execution,
              boundWorkspaceRoot!,
              "scheduled-chat",
              canonicalExecution?.base,
              sessionId,
              options.signal,
              executionRunId
            ).catch(() => null)
      )
    : null
  if (executionContext && !taskLease) {
    return { success: false, error: "Scheduled workspace isolation is unavailable" }
  }
  if (taskLease) {
    // The Registry scopes task/run ids per physical root. Reuse its complete
    // identity when the native host attaches the agent to the acquired turn.
    const run = taskLease.run
    const hostedTurn: Omit<BeginTaskWorkspaceTurn, "sessionId"> = {
      taskId: run.taskId,
      runId: run.runId,
      parentRunId: run.parentRunId ?? undefined,
      workspaceRoot: taskLease.primaryAlias,
      base: run.base,
      agentId: run.agentId,
      agentKind: run.agentKind,
      workspaceKey: run.workspaceKey ?? undefined,
      executionRunId: run.executionRunId ?? undefined,
      traceId: run.traceId ?? undefined,
      turnId: run.turnId ?? undefined,
      attemptId: run.attemptId ?? undefined,
      providerAttemptId: run.providerAttemptId ?? undefined,
      surface: run.surface ?? undefined,
      trackingPolicy: run.trackingPolicy,
    }
    finalOptions = {
      ...finalOptions,
      cwd: taskLease.primaryAlias,
      additionalDirectories: taskLease.additionalAliases,
      taskWorkspace: hostedTurn,
    }
  }
  // Last rewrite of cwd / additionalDirectories above: confinement follows it.
  finalOptions = alignConfinementRoots(finalOptions)
  // So does a placement that mounts the root it was bound with (ADR-0224).
  if (taskLease) {
    const { rebindSendOptionsWorkspace } = await import("@/lib/sandbox/session-runtime")
    finalOptions = await rebindSendOptionsWorkspace(finalOptions)
  }
  // So does the trust proof, alias by alias.
  if (taskLease) {
    finalOptions = alignTrustedWorkspaceRoots(
      finalOptions,
      leaseAliasesBySource(taskLease, {
        canonicalBundle: canonicalManaged ? canonicalBundle : null,
        project: activeProject,
        boundWorkspaceRoot: boundWorkspaceRoot!,
      })
    )
  }

  const chosen = await environmentRead
  if (executionContext && chosen.kind !== "none") {
    if (chosen.kind === "unavailable") {
      if (taskLease) await taskLease.settle("failed").catch(() => undefined)
      return { success: false, error: new EnvironmentUnavailableError(chosen).message }
    }
    // The repository's own `.cognia/workspace.json`, merged in when the user
    // has approved it. Resolved through the shared seam rather than inline, so
    // the trust gate cannot end up applied on one of the two run paths.
    const executionRoot = finalOptions.cwd ?? executionContext.projectRoot
    const resolved = await resolveEnvironmentForRun({
      environment: chosen.environment,
      executionRoot,
      surface: "scheduled",
      ...(executionContext.projectId ? { projectId: executionContext.projectId } : {}),
    })
    // A setup has its own time limit, so it does not use up the task's.
    const releaseClock = holdExecutionClock(options.signal)
    const setup = await measurePhase(
      execution,
      "environment-setup",
      () =>
        executeProjectEnvironment({
          environment: resolved.environment,
          credentialContext: { executionRunId },
          executionRoot,
          scope: executionContext.location,
          surface: "scheduled",
          ...(options.signal ? { signal: options.signal } : {}),
        }),
      { outcome: environmentSetupPhaseOutcome }
    ).finally(releaseClock)
    if (!setup.success || options.signal?.aborted) {
      if (taskLease)
        await taskLease
          .settle(options.signal?.aborted ? "cancelled" : "failed")
          .catch(() => undefined)
      return { success: false, error: setup.error ?? "Scheduled project environment setup failed" }
    }
  }

  // 5. Subscribe FIRST, then send. The sidecar may emit `result` before the
  // returned promise is awaited if we don't.
  const collected: unknown[] = []
  let assistantText = ""
  let resolveOnce: (value: ChatExecutionResult) => void = () => undefined
  const finished = new Promise<ChatExecutionResult>((resolve) => {
    resolveOnce = resolve
  })

  // Nobody is watching a scheduled turn. A permission request is parked here
  // for a person (ADR-0224): it raises an approval, wakes a paired phone,
  // and the turn resumes on approval. Nobody answering in time ends the task
  // `needs_approval` with the tools named, instead of the desktop's silent
  // auto-deny or the headless Node backend's five-minute hang that surfaced as
  // "timeout or cancellation".
  const permissions = createUnattendedPermissionResponder("scheduled task", {
    park: createUnattendedPark({
      origin: "scheduler",
      sessionId,
      label: `Scheduled task: ${task.name}`,
      ...(session.projectId ? { projectId: session.projectId } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    }),
  })
  // ADR-0239: the task's outbound calls are planned in the task's own origin
  // (its root, its person-edit epoch, the conversation `/schedule` came from).
  const outboundPolicy: OutboundToolPlannerOptions = {
    unattended: true,
    executionRunId,
    origin: async () => {
      const { taskPlanOrigin } = await import("@/lib/policy/action-review/plan-context")
      return taskPlanOrigin(task)
    },
  }
  // This turn answers its own permission requests. Registered under its turn
  // id so the desktop's chat listener stands back instead of racing it with
  // a "session not open" denial.
  finalOptions = { ...finalOptions, turnId: finalOptions.turnId ?? crypto.randomUUID() }
  const releaseResponder = registerCaptureResponder(sessionId, finalOptions.turnId!, true)
  // Set when the prompt is handed to the agent host; the first event for this
  // session after that closes the `first-response` phase.
  let promptSentAt: number | null = null
  let firstEventAt: number | null = null
  let executorStopped = false
  let observedExecutorId: string | undefined
  let sendDispatched = false
  let delivery: Promise<void> | undefined
  const requestOwnedDisposal = () => {
    if (!sessionResult.created || !delivery) return
    // This run owns newly created conversations. A caller-supplied session
    // may already serve another turn, so its loop is never closed here.
    void delivery
      .catch(() => undefined)
      .then(() => import("@/lib/ai/agent/execution/sidecar-client"))
      .then(({ closeSession }) => closeSession(sessionId))
      .catch(() => undefined)
  }
  let collecting = true
  let confirmExecutorStop!: () => void
  const executorStop = new Promise<void>((resolve) => {
    confirmExecutorStop = resolve
  })
  const unlisten = await onClaudeMessage((evt: ClaudeEvent) => {
    const terminal = evt as {
      type: string
      sessionId?: string
      turnId?: string
      executorId?: string
    }
    if (
      terminal.type === "executor_started" &&
      terminal.sessionId === sessionId &&
      terminal.turnId === finalOptions.turnId &&
      terminal.executorId
    ) {
      observedExecutorId = terminal.executorId
    }
    if (
      promptSentAt !== null &&
      terminal.type === "session_disposed" &&
      terminal.sessionId === sessionId &&
      (terminal.turnId === finalOptions.turnId ||
        (observedExecutorId !== undefined && terminal.executorId === observedExecutorId))
    ) {
      executorStopped = true
      confirmExecutorStop()
    }
    if (!collecting) return
    if (
      (evt as { sessionId?: string }).sessionId &&
      (evt as { sessionId: string }).sessionId !== sessionId
    ) {
      return
    }
    if ("turnId" in evt && evt.turnId && evt.turnId !== finalOptions.turnId) return
    if (promptSentAt !== null && firstEventAt === null) firstEventAt = Date.now()
    collected.push(evt)
    const message = evt.type === "event" ? evt.event : evt
    const evtType = message.type
    if (evtType === "assistant") {
      const content = (message as { message?: { content?: unknown } }).message?.content
      if (Array.isArray(content)) {
        const text = content
          .filter((block) => block?.type === "text" && typeof block.text === "string")
          .map((block) => block.text)
          .join("")
        if (text) assistantText = text
      }
      return
    }
    if (evtType === "permission_request") {
      const request = evt as Partial<PermissionRequestEvent>
      if (request.requestId && request.toolName) {
        const requestId = request.requestId
        // A parked request is a person's think-time, not the task running long.
        const releaseClock = holdExecutionClock(options.signal)
        void (async () => {
          let decision: Awaited<ReturnType<UnattendedPermissionResponder["onPermissionRequest"]>>
          let attribution: (typeof decision)["attribution"]
          try {
            const ask: PermissionRequestEvent = {
              ...request,
              type: "permission_request",
              sessionId,
              requestId,
              toolUseID: request.toolUseID ?? requestId,
              toolName: request.toolName!,
              input: request.input ?? {},
            }
            const { answerWithOutboundPolicy } =
              await import("@/lib/policy/action-review/plan-tool-call")
            decision = await answerWithOutboundPolicy(ask, outboundPolicy, (r) =>
              permissions.onPermissionRequest(r)
            )
            // An allowed outbound ask carries the grant it rests on.
            attribution =
              decision.attribution && decision.grant
                ? { ...decision.attribution, grant: decision.grant }
                : decision.attribution
          } finally {
            releaseClock()
          }
          if (options.signal?.aborted) return
          await approveTool(
            sessionId,
            requestId,
            decision.decision === "allow_always" ? "allow" : decision.decision,
            decision.message,
            decision.updatedInput,
            undefined,
            attribution
          )
        })().catch((error) =>
          log.warn("Scheduler unattended permission answer failed", { sessionId, error })
        )
      }
      return
    }
    if (evtType === "explicit_tool_allowed") {
      // ADR-0239 shadow mode: an outbound call a shortcut let through.
      void import("@/lib/policy/action-review/plan-tool-call")
        .then(({ recordOutboundShadowObservation }) =>
          recordOutboundShadowObservation(evt as ExplicitToolAllowedEvent, outboundPolicy)
        )
        .catch(() => undefined)
      return
    }
    if (evtType === "result") {
      const result = message as { is_error?: boolean; result?: string; subtype?: string }
      // How the turn ended, beyond "a result arrived": a ceiling or a cut
      // reply is a `result` too. Carried on the output so a caller that
      // publishes the work (an agent task, a delivery) can refuse it.
      const turnOutcome = classifyTurnResult(message)
      if (result.is_error) {
        resolveOnce({
          success: false,
          error: result.result ?? `Agent turn failed (${result.subtype ?? "error"})`,
          output: { sessionId, events: collected.length, last: message, turnOutcome },
        })
        return
      }
      // Only a turn that was actually refused something waits on a person. A
      // restricted run that asked for nothing did its (read-only) work and
      // completes, so a read-only schedule in a workspace nobody has trusted
      // yet is not failed and auto-paused on every fire. Its output still says
      // it ran restricted, and for which roots.
      if (permissions.needsApproval()) {
        resolveOnce({
          success: false,
          error: scheduledNeedsApprovalSummary(permissions, workspaceTrust),
          // Terminal: a retry re-runs the whole turn into the same wall.
          terminalReason: "needs-approval",
          output: {
            sessionId,
            events: collected.length,
            last: message,
            turnOutcome,
            status: "needs_approval",
            needsApproval: [...permissions.denials],
            ...workspaceTrustOutput(workspaceTrust),
          },
        })
        return
      }
      resolveOnce({
        success: true,
        output: {
          sessionId,
          events: collected.length,
          last: message,
          turnOutcome,
          ...(result.result || assistantText ? { text: result.result || assistantText } : {}),
          ...workspaceTrustOutput(workspaceTrust),
        },
      })
    } else if (evtType === "error") {
      resolveOnce({
        success: false,
        error: (evt as { error?: string }).error ?? "Sidecar error",
        output: { sessionId, events: collected.length, last: evt },
      })
    }
  })

  const { signal } = options

  const abortHandler = () => {
    void interruptSession(sessionId).catch(() => undefined)
    resolveOnce({
      success: false,
      error: `Chat task aborted (timeout or cancellation)`,
      output: { sessionId, events: collected.length },
    })
  }

  if (signal?.aborted) {
    abortHandler()
    if (taskLease) await taskLease.settle("cancelled").catch(() => undefined)
    try {
      unlisten()
    } catch {
      /* */
    }
    releaseResponder()
    return await finished
  }

  signal?.addEventListener("abort", abortHandler, { once: true })

  if (signal?.aborted) {
    abortHandler()
    if (taskLease) await taskLease.settle("cancelled").catch(() => undefined)
    try {
      unlisten()
    } catch {
      /* */
    }
    releaseResponder()
    signal?.removeEventListener("abort", abortHandler)
    return await finished
  }

  try {
    log.info("Scheduler chat task → sendPrompt", {
      taskId: task.id,
      executionId: execution.id,
      sessionId,
      characterId: options.characterId,
      skillId: options.skillId,
      teamId: payload.teamId,
      agentModeId: payload.agentModeId,
    })
    promptSentAt = Date.now()
    delivery = sendPrompt(sessionId, payload.prompt, finalOptions, {
      signal,
      onDispatch: () => {
        sendDispatched = true
      },
    }).catch((error) => {
      if (!sendDispatched) {
        executorStopped = true
        confirmExecutorStop()
      }
      throw error
    })
    await Promise.race([delivery, finished])
    const result = await finished
    requestOwnedDisposal()
    recordTurnPhases(execution, promptSentAt, firstEventAt, Date.now())
    if (taskLease) {
      try {
        await taskLease.settle(
          result.success ? "ready" : signal?.aborted ? "cancelled" : "failed",
          executorStop
        )
      } catch (settleErr) {
        log.error("Scheduled chat workspace settle failed", {
          taskId: task.id,
          executionId: execution.id,
          error: settleErr instanceof Error ? settleErr.message : String(settleErr),
        })
        if (result.success) {
          const error = `Workspace changes could not be settled: ${
            settleErr instanceof Error ? settleErr.message : String(settleErr)
          }`
          await permissions.finish("failed", error)
          return { success: false, error, output: result.output }
        }
      }
    }
    await permissions.finish(
      result.success ? "completed" : signal?.aborted ? "cancelled" : "failed",
      result.success ? undefined : result.error
    )
    return result
  } catch (err) {
    requestOwnedDisposal()
    if (promptSentAt !== null) recordTurnPhases(execution, promptSentAt, firstEventAt, Date.now())
    if (taskLease) {
      await taskLease
        .settle(signal?.aborted ? "cancelled" : "failed", executorStop)
        .catch((settleErr) => {
          log.error("Scheduled chat workspace error settle failed", {
            taskId: task.id,
            executionId: execution.id,
            error: settleErr instanceof Error ? settleErr.message : String(settleErr),
          })
        })
    }
    await permissions.finish("failed", err instanceof Error ? err.message : String(err))
    return { success: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    collecting = false
    releaseResponder()
    signal?.removeEventListener("abort", abortHandler)
    const closeListener = () => {
      try {
        unlisten()
      } catch {
        /* listener already detached */
      }
    }
    if (!taskLease || promptSentAt === null || executorStopped) closeListener()
    else void executorStop.then(closeListener)
  }
}

// =============================================================================
// Executor implementations
// =============================================================================

async function executeChatTask(
  task: ScheduledTask,
  execution: TaskExecution,
  signal: AbortSignal
): Promise<ChatExecutionResult> {
  const raw = (task.payload ?? {}) as Record<string, unknown>
  const payload = reconcileLegacyPromptFields(task.id, raw) as Partial<ChatLikeTaskPayload>
  if (!payload.prompt) return { success: false, error: "chat task requires `prompt` in payload" }
  return runChatPrompt(task, execution, payload as ChatLikeTaskPayload, { signal })
}

/** The classified end of the turn `runChatPrompt` ran, when it reached a `result`. */
function turnOutcomeOf(result: ChatExecutionResult): TurnOutcome | undefined {
  const outcome = result.output?.turnOutcome as TurnOutcome | undefined
  return outcome && typeof outcome === "object" && typeof outcome.kind === "string"
    ? outcome
    : undefined
}

/** `completed`, or the reason the turn stopped short. */
function finishReasonOf(outcome: TurnOutcome): string {
  return outcome.kind === "completed" ? "completed" : outcome.reason
}

/**
 * An agent task succeeds only when its turn finished its work (ADR-0264 §5).
 * A turn that ended on its turn or budget ceiling, with a cut or refused
 * reply, or stopped, arrives as a `result` that `runChatPrompt` reports as
 * delivered; here it fails with `turn-incomplete`, which is not retried (the
 * retry would meet the same ceiling). A turn that failed stays failed.
 */
export function settleAgentTurn(result: ChatExecutionResult): ChatExecutionResult {
  const outcome = turnOutcomeOf(result)
  if (!result.success || !outcome || outcome.kind === "completed") return result
  return {
    ...result,
    success: false,
    error: `Agent turn did not finish: ${finishReasonOf(outcome)}`,
    ...(outcome.kind === "incomplete" ? { terminalReason: "turn-incomplete" as const } : {}),
  }
}

async function executeAgentTask(
  task: ScheduledTask,
  execution: TaskExecution,
  signal: AbortSignal
): Promise<ChatExecutionResult> {
  const raw = (task.payload ?? {}) as Record<string, unknown>
  const payload = reconcileLegacyPromptFields(task.id, raw) as Partial<AgentTaskPayload>
  if (!payload.prompt) return { success: false, error: "agent task requires `prompt` in payload" }
  if (!payload.characterId)
    return { success: false, error: "agent task requires `characterId` in payload" }
  let attemptId: string | undefined
  if (payload.agentTaskId) {
    try {
      const attempt = await beginAgentTaskAttempt(payload.agentTaskId, {
        sessionId: payload.sessionId,
        runId: execution.id,
      })
      attemptId = attempt.id
      await linkAgentTaskAttemptExecution(attempt.id, execution.id)
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    }
  }
  try {
    const result = payload.parentRunId
      ? await runAgentTaskAttemptAsChild(
          task,
          execution,
          payload as AgentTaskPayload & { parentRunId: string },
          signal,
          attemptId
        )
      : settleAgentTurn(
          await runChatPrompt(task, execution, payload as AgentTaskPayload, {
            characterId: payload.characterId,
            signal,
          })
        )
    if (attemptId) {
      const finishReason = turnOutcomeOf(result)
      await settleAgentTaskAttempt(attemptId, {
        status: result.success ? "completed" : signal.aborted ? "cancelled" : "failed",
        result: result.output ? JSON.stringify(result.output) : undefined,
        errorCode: result.success
          ? undefined
          : result.terminalReason === "turn-incomplete"
            ? "agent_turn_incomplete"
            : "agent_execution_failed",
        errorMessage: result.error,
        ...(finishReason ? { finishReason: finishReasonOf(finishReason) } : {}),
      })
    }
    return result
  } catch (error) {
    if (attemptId) {
      await settleAgentTaskAttempt(attemptId, {
        status: signal.aborted ? "cancelled" : "failed",
        errorCode: signal.aborted ? "agent_execution_cancelled" : "agent_execution_error",
        errorMessage: error instanceof Error ? error.message : String(error),
      }).catch(() => undefined)
    }
    throw error
  }
}

/**
 * Run one attempt of an agent task that has a parent run as a child execution
 * run of that parent (ADR-0264 §5), through the one child-run launcher.
 *
 * The child's row exists before the turn starts, so the turn's authority,
 * credentials, outbound plan and workspace lease are the child's, and the
 * parent's run-tree authority bounds them (ADR-0243). A stop of the parent or
 * the child aborts the turn; an attempt whose parent ended or is gone does
 * not start. The child settles from the turn: only a turn that completed
 * (`settleAgentTurn`) is a completed child, so a delivery root sees a turn
 * stopped by its turn or budget cap as a failed child.
 */
async function runAgentTaskAttemptAsChild(
  task: ScheduledTask,
  execution: TaskExecution,
  payload: AgentTaskPayload & { parentRunId: string },
  signal: AbortSignal,
  attemptId: string | undefined
): Promise<ChatExecutionResult> {
  const { launchChildRun } = await import("@/lib/execution/launch-child-run")
  let turn: ChatExecutionResult | undefined
  const launched = await launchChildRun({
    parentRunId: payload.parentRunId,
    childId: `agent-task:${execution.id}`,
    title: payload.agentTaskId ?? "agent-task",
    signal,
    target: {
      kind: "agent",
      label: "agent-task",
      engine: {
        async run(stop, identity) {
          const aborted = AbortSignal.any([signal, stop])
          turn = settleAgentTurn(
            await runChatPrompt(task, execution, payload, {
              characterId: payload.characterId,
              signal: aborted,
              executionRunId: identity.runId,
            })
          )
          if (turn.success) return { status: "completed" }
          return aborted.aborted
            ? { status: "cancelled", error: turn.error ?? "Cancelled." }
            : { status: "failed", error: turn.error ?? "The agent turn did not complete" }
        },
      },
    },
  })
  if (!launched.started) {
    return {
      success: false,
      error:
        `The attempt could not run under its parent run (${launched.reason}` +
        `${launched.detail ? `: ${launched.detail}` : ""})`,
    }
  }
  if (attemptId) {
    await linkAgentTaskAttemptExecutionRun(attemptId, launched.executionRunId).catch((error) =>
      log.warn("Scheduler: could not link an agent task attempt to its child run", {
        attemptId,
        err: String(error),
      })
    )
  }
  const outcome = await launched.outcome
  return turn ?? { success: false, error: outcome.error ?? "The attempt ended before its turn ran" }
}

async function executeSkillTask(
  task: ScheduledTask,
  execution: TaskExecution,
  signal: AbortSignal
): Promise<ChatExecutionResult> {
  const raw = (task.payload ?? {}) as Record<string, unknown>
  const payload = reconcileLegacyPromptFields(task.id, raw) as Partial<SkillTaskPayload>
  if (!payload.prompt) return { success: false, error: "skill task requires `prompt` in payload" }
  if (!payload.skillId) return { success: false, error: "skill task requires `skillId` in payload" }
  return runChatPrompt(task, execution, payload as SkillTaskPayload, {
    skillId: payload.skillId,
    signal,
  })
}

function workspaceExecutor(
  name: "script" | "external-agent task",
  execute: (
    task: ScheduledTask,
    execution: TaskExecution,
    signal: AbortSignal,
    project: Project | null
  ) => Promise<TaskExecutorResult>
): TaskExecutor {
  return async (task, execution, callerSignal) => {
    const refused = assertTaskTypeSupportedOnHost(task.type)
    if (refused) return refused
    const aborted = {
      success: false,
      error:
        name === "script" ? "Script execution aborted before start" : "External agent task aborted",
    }
    const signal = activeDatabaseSignal(callerSignal)
    if (signal.aborted) return aborted
    let project: Project | null = null
    if (task.projectId) {
      const context = { taskId: task.id }
      const owning = await loadOwningWorkspace(task.projectId, context)
      if (signal.aborted) return aborted
      if (owning.missing)
        return { success: false, error: missingOwningWorkspaceError(task.projectId) }
      const trust = await resolveScheduledWorkspaceTrust(owning, context)
      if (signal.aborted) return aborted
      if (trust.restricted) {
        return {
          success: false,
          error: `Scheduled ${name} refused: target workspace is restricted (untrusted).`,
        }
      }
      project = owning.project
    }
    return execute(task, execution, signal, project)
  }
}

const executeScriptTask = workspaceExecutor("script", runScheduledScript)
const executeExternalAgentTask = workspaceExecutor("external-agent task", runScheduledExternalAgent)

async function runScheduledScript(
  task: ScheduledTask,
  execution: TaskExecution,
  signal: AbortSignal
): Promise<ChatExecutionResult> {
  const parsed = normalizeInlineScriptPayload(task.payload)
  if (!parsed.ok) return { success: false, retryable: false, error: parsed.error }
  const payload = parsed.payload

  const workspaceLease = payload.working_dir
    ? await openScheduledWritableBundle(
        task,
        execution,
        payload.working_dir,
        "scheduled-script",
        undefined,
        undefined,
        signal
      )
    : null
  let result: Awaited<ReturnType<typeof executeInlineScript>>
  try {
    signal.throwIfAborted()
    result = await executeInlineScript(
      {
        ...payload,
        working_dir: workspaceLease?.primaryAlias,
        timeout_secs: payload.timeout_secs ?? Math.floor((task.config.timeout || 300_000) / 1000),
      },
      { signal, taskId: task.id }
    )
  } catch (error) {
    await workspaceLease?.settle(signal.aborted ? "cancelled" : "failed").catch(() => undefined)
    throw error
  }
  const cancelled = signal.aborted || result.cancelled
  const { success, error, ...output } = result
  try {
    await workspaceLease?.settle(cancelled ? "cancelled" : success ? "ready" : "failed")
  } catch (settleError) {
    return {
      success: false,
      output,
      retryable: false,
      error: settleError instanceof Error ? settleError.message : String(settleError),
    }
  }

  log.info("Scheduler script task complete", {
    taskId: task.id,
    executionId: execution.id,
    success: result.success,
  })

  return {
    success: !cancelled && success,
    output,
    error: signal.aborted ? "Script execution was cancelled" : error,
    ...(result.timed_out && { terminalReason: "execution-timeout" as const }),
    ...(cancelled || result.exit_unknown || result.timed_out || result.supervision_failed
      ? { retryable: false }
      : {}),
  }
}

async function runScheduledExternalAgent(
  task: ScheduledTask,
  execution: TaskExecution,
  signal: AbortSignal,
  project: Project | null
): Promise<ChatExecutionResult> {
  const payload = (task.payload ?? {}) as Partial<ExternalAgentTaskPayload>
  if (!payload.prompt || !payload.prompt.trim()) {
    return { success: false, error: "external-agent task requires `prompt` in payload" }
  }
  if (!payload.agentId || !payload.agentId.trim()) {
    return { success: false, error: "external-agent task requires `agentId` in payload" }
  }

  const home = schedulerDb.pinned()
  if (execution.retryAttempt > 0) {
    const { attempts, complete } = await readRetryAttempts(home, execution, signal)
    const confirmed = attempts.find((run) => run.output?.agentDispatched === true)
    if (confirmed) {
      return {
        success: false,
        retryable: false,
        output: confirmed.output,
        error: "The external agent already completed this run. Check its workspace capture.",
      }
    }
    if (!complete || attempts.some((run) => run.terminalReason === "delivery-uncertain")) {
      return {
        success: false,
        terminalReason: "delivery-uncertain",
        error: "External agent dispatch could not be verified.",
      }
    }
  }

  const timeout = payload.timeoutMs ?? task.config.timeout ?? 300_000
  let workspaceLease: Awaited<ReturnType<typeof openScheduledWritableBundle>> | null = null
  let hostRunId: string | undefined
  let hostRunOutcome: boolean | "cancelled" = true
  let finishHostRun: ((runId: string, failed?: boolean | "cancelled") => Promise<void>) | undefined

  log.info("Scheduler external-agent task → executeOnExternalAgent", {
    taskId: task.id,
    executionId: execution.id,
    agentId: payload.agentId,
  })

  let dispatched = false
  let confirmExecutorStop!: () => void
  const executorStop = new Promise<void>((resolve) => {
    confirmExecutorStop = resolve
  })

  try {
    // On an always-on Host a workspace whose folder is not here runs in a
    // clone of its repository (ADR-0224); one it cannot supply fails here.
    let cwd = payload.cwd
    if (isHeadlessHost() && project) {
      const { hostWorkingDirectory } =
        await import("@/lib/remote-host/code-supply/host-project-source")
      signal.throwIfAborted()
      cwd = await hostWorkingDirectory({ cwd, project })
    }
    const manager = getExternalAgentManager()
    const registeredConfig = manager?.getAgent?.(payload.agentId)?.config
    let captureAvailable = true
    if (registeredConfig) {
      const { externalAgentWorkspaceCaptureSupport } =
        await import("@/lib/task-workspace/capture-support")
      captureAvailable = externalAgentWorkspaceCaptureSupport(registeredConfig).available
    }
    signal.throwIfAborted()
    workspaceLease =
      cwd && captureAvailable
        ? await openScheduledWritableBundle(
            task,
            execution,
            cwd,
            "scheduled-external-agent",
            undefined,
            undefined,
            signal
          )
        : null
    // The agent starts in the project's runtime environment (ADR-0224); a
    // refusal fails the run before anything starts.
    signal.throwIfAborted()
    const workingDirectory = workspaceLease?.primaryAlias ?? cwd
    let placement: HostAgentPlacement | undefined
    if (isHeadlessHost()) {
      placement = await ensureHostAgentPlacement(
        {
          agentId: payload.agentId,
          ...(task.projectId ? { projectId: task.projectId } : {}),
          ...(workingDirectory ? { cwd: workingDirectory } : {}),
          ...(cwd ? { projectPath: cwd } : {}),
        },
        manager
      )
    } else {
      // F16: run non-chat external placement on Desktop hosts too.
      placement = await placeDispatchedAgent(payload.agentId, workingDirectory, manager, {
        ...(task.projectId ? { projectId: task.projectId } : {}),
        ...(cwd ? { projectPath: cwd } : {}),
      })
    }
    // Remote placement runs on another filesystem, whichever host asked for it:
    // the local copy would record an empty, revertible run, and its path means
    // nothing there.
    const isRemotePlaced =
      placement?.kind === "resolved" &&
      placement.outcome.kind === "placed" &&
      placement.outcome.target?.kind === "remote"
    if (isRemotePlaced && workspaceLease) {
      const staleLease = workspaceLease
      workspaceLease = null
      // Nothing was started in it.
      confirmExecutorStop()
      if (typeof staleLease.abort === "function") {
        await staleLease.abort(executorStop).catch(() => undefined)
      } else {
        await staleLease.settle("cancelled", executorStop).catch(() => undefined)
      }
    }
    // AGT08: clamp scheduled external-agent permissionMode against the Host's
    // configured settings ceiling so scheduled tasks cannot silently escalate
    // to bypassPermissions, and avoid passing local host paths when remotely placed.
    const [{ startToolExecutionRun, finishToolExecutionRun }, { deriveExternalSessionPermission }] =
      await Promise.all([
        import("@/lib/execution/acting-authority"),
        import("@/lib/ai/agent/external/policy/permission-cascade"),
      ])
    signal.throwIfAborted()
    const hostSettings = await getSettings().catch(() => undefined)
    const hostPermissionCeiling =
      hostSettings?.permissionMode && hostSettings.permissionMode !== "auto"
        ? { permissionMode: hostSettings.permissionMode }
        : {}
    const clampedScheduledPermission = deriveExternalSessionPermission(
      hostPermissionCeiling,
      payload.permissionMode ? { permissionMode: payload.permissionMode } : {}
    )
    const effectivePermissionMode =
      clampedScheduledPermission.permissionMode ?? payload.permissionMode
    const effectiveWorkingDirectory = isRemotePlaced
      ? undefined
      : (workspaceLease?.primaryAlias ?? cwd)

    signal.throwIfAborted()
    const hostRun = await startToolExecutionRun(undefined, {
      runId: execution.id,
      automation: "schedule",
      scheduleAuthorization: scheduleAuthorization(task),
      title: `Scheduled external agent: ${task.name}`,
    })
    hostRunId = hostRun.id
    finishHostRun = finishToolExecutionRun
    signal.throwIfAborted()
    if (workspaceLease) {
      useTaskWorkspaceStore.getState().bindExecutionRun(workspaceLease.run.runId, hostRun.id)
    }
    dispatched = true
    const result = await executeOnExternalAgent(
      payload.prompt,
      bindPersonalEgressOptions(
        {
          agentId: payload.agentId,
          permissionMode: effectivePermissionMode,
          ...(effectiveWorkingDirectory ? { workingDirectory: effectiveWorkingDirectory } : {}),
          ...(clampedScheduledPermission.permissionMode
            ? { permissionCeiling: clampedScheduledPermission }
            : {}),
          timeout,
          signal,
          onExecutorStopped: () => confirmExecutorStop(),
        },
        { executionRunId: hostRun.id }
      )
    )

    // A late adapter completion after cancellation must never report
    // success or settle the workspace as `ready`.
    if (signal?.aborted) {
      hostRunOutcome = "cancelled"
      await workspaceLease?.settle("cancelled", executorStop)
      return { success: false, error: "External agent task aborted" }
    }

    if (!result) {
      hostRunOutcome = true
      confirmExecutorStop()
      await workspaceLease?.settle("failed", executorStop)
      // Surface structured per-agent/host/workspace readiness
      // diagnostic alongside the refusal instead of an opaque missing-agent string.
      const { assessScheduledExternalAgentReadiness } = await import("../host-support")
      const readiness = await assessScheduledExternalAgentReadiness(
        {
          agentId: payload.agentId,
          ...(task.projectId ? { projectId: task.projectId } : {}),
          ...(cwd ? { cwd } : {}),
        },
        {
          loadAgentConfig: async () =>
            registeredConfig
              ? {
                  enabled: registeredConfig.enabled !== false,
                  config: registeredConfig as unknown as Record<string, unknown>,
                }
              : null,
        }
      ).catch(() => undefined)
      return {
        success: false,
        error: `No matching external agent for id: ${payload.agentId}`,
        ...(readiness ? { output: { externalAgentReadiness: readiness } } : {}),
      }
    }

    // Whether the agent has stopped is the manager's to say (`onExecutorStopped`);
    // an answer that came back does not prove it.
    hostRunOutcome = !result.success
    const { isGatewaySessionLink } = await import("@/lib/ai/agent/external/session/session-models")
    const output: Record<string, unknown> = {
      // The agent's own conversation. Never `sessionId`, which names one of
      // Cognia's; `lib/scheduler/run-artifact-link.ts` reads both. The directory
      // is the project's, not the isolated copy this run's changes came from.
      // A task on Cognia's gateway cannot be reopened, so it is not offered.
      // Nor can a local agent's run nobody armed: it ran in a private instance
      // the person's own agent does not share sessions with (ADR-0243).
      ...(result.sessionId &&
      !isGatewaySessionLink(result.sessionId) &&
      (task.authorizedBy || !registeredConfig?.process?.command)
        ? {
            agentSession: {
              agentId: payload.agentId,
              sessionId: result.sessionId,
              ...(cwd && !isRemotePlaced ? { cwd } : {}),
              ...(task.projectId ? { projectId: task.projectId } : {}),
            },
          }
        : {}),
      finalResponse: result.finalResponse,
      duration: result.duration,
      tokenUsage: result.tokenUsage,
      toolCalls: result.toolCalls,
      ...(result.success ? { agentDispatched: true } : {}),
    }
    if (workspaceLease) {
      const lease = workspaceLease
      try {
        if (result.success) {
          output.workspaceCapture = "pending"
          await home.checkpointExecution(execution, output).catch((error: unknown) => {
            log.error("Could not persist external-agent result before workspace capture", {
              taskId: task.id,
              executionId: execution.id,
              error,
            })
          })
          const retry = createTaskStepRetry(task.config, execution.retryAttempt, signal)
          await retry(() => lease.settle("ready", executorStop))
          output.workspaceCapture = "ready"
        } else {
          await lease.settle("failed", executorStop)
        }
      } catch (settleErr) {
        log.error("Scheduled external agent workspace settle failed", {
          taskId: task.id,
          executionId: execution.id,
          error: settleErr instanceof Error ? settleErr.message : String(settleErr),
        })
        if (result.success) {
          hostRunOutcome = signal.aborted ? "cancelled" : true
          if (signal.aborted) await lease.settle("cancelled", executorStop).catch(() => undefined)
          return {
            success: false,
            // Another attempt would send the prompt to the agent a second time.
            retryable: false,
            output: { ...output, workspaceCapture: "failed" },
            error: `Workspace changes could not be settled: ${
              settleErr instanceof Error ? settleErr.message : String(settleErr)
            }`,
          }
        }
      }
    }

    // The agent stopped to ask (A2A `input-required` / `auth-required`): the work
    // waits on a person and is not done, whatever the turn's own ending says.
    if (result.success && result.taskPause) {
      hostRunOutcome = true
      const { reason, message } = result.taskPause
      return {
        success: false,
        terminalReason: "needs-approval",
        error: message || `The external agent is waiting for a person (${reason}).`,
        output: {
          ...output,
          status: "needs_approval",
          // An answer in `agentSession` continues this task.
          waiting: result.taskPause,
        },
      }
    }

    const deliveryUncertain = !result.success && isDeliveryUncertainError(result)

    return {
      success: result.success,
      output,
      error: result.error,
      ...(deliveryUncertain ? { terminalReason: "delivery-uncertain" as const } : {}),
    }
  } catch (err) {
    hostRunOutcome = signal.aborted ? "cancelled" : true
    // R2B-3: pre-dispatch rejections never started an executor; confirm stop so
    // they do not stall 2s or permanently taint `in_app_executor_stop_pending`.
    if (!dispatched) confirmExecutorStop()
    await workspaceLease
      ?.settle(signal.aborted ? "cancelled" : "failed", executorStop)
      .catch(() => undefined)
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err),
      ...(dispatched || isDeliveryUncertainError(err)
        ? { terminalReason: "delivery-uncertain" as const }
        : {}),
    }
  } finally {
    if (hostRunId && finishHostRun && home.isActive()) {
      await finishHostRun(hostRunId, hostRunOutcome).catch(() => undefined)
    }
  }
}

/**
 * The "custom" type is a hook for a user- or plugin-supplied executor
 * registered at runtime via `registerTaskExecutor("custom", fn)` — which
 * REPLACES this placeholder in the registry. If a custom task fires and
 * nothing has replaced it, the handler is genuinely missing (a plugin was
 * removed, or the task was imported from another install), so the run fails
 * with `EXECUTOR_NOT_FOUND` instead of reporting a silent green no-op.
 */
async function executeCustomTask(
  task: ScheduledTask,
  _execution: TaskExecution,
  _signal: AbortSignal
): Promise<ChatExecutionResult> {
  log.warn("Custom scheduled task fired without a registered custom executor", {
    taskId: task.id,
  })
  return {
    success: false,
    error:
      'No custom executor is registered for task type "custom" (a plugin or the app must call registerTaskExecutor("custom", …) before this task can run).',
    terminalReason: "executor-not-found",
  }
}

// =============================================================================
// Registration
// =============================================================================

/**
 * Typed against `BUILT_IN_EXECUTOR_TASK_TYPES`, the list the scheduler loads
 * this module for on demand (`../executor-owners.ts`): a type missing here, or
 * one the list does not name, does not compile.
 */
const BUILT_IN_EXECUTORS = {
  chat: executeChatTask,
  agent: executeAgentTask,
  skill: executeSkillTask,
  script: executeScriptTask,
  "background-command": executeBackgroundCommandTask,
  monitor: executeMonitorTask,
  plugin: executePluginTask,
  backup: executeBackupTask,
  "attachment-upload-cleanup": async (_task, _execution, signal) => {
    const { sweepAttachmentUploads } = await import("@/lib/db/session-attachment-uploads")
    const deletedCount = await sweepAttachmentUploads(Date.now(), signal)
    return { success: true, output: { deletedCount } }
  },
  custom: executeCustomTask,
  "external-agent": executeExternalAgentTask,
  twin: executeTwinTask,
  "github-issue-sync": executeGithubIssueSyncTask,
  "external-sync-renewal": executeExternalSyncRenewalTask,
  "radar-report": executeRadarReportTask,
  "agent-team": executeAgentTeamTask,
  goal: executeGoalTask,
  plan: executePlanTask,
  bot: executeBotTask,
  test: executeTestTask,
  workflow: executeWorkflowTask,
} satisfies Record<BuiltInExecutorTaskType, TaskExecutor>

let registered = false

/**
 * Register all built-in executors with the global task scheduler. Idempotent
 * — calling twice (e.g. from HMR, or `initSchedulerSystem` after the scheduler
 * already loaded this module for a due task) won't double-register.
 */
/**
 * Warm a chat-style task before it fires: start the agent host, the step every
 * such run otherwise pays first when nothing has chatted since launch (the
 * unattended overnight run in a tray-minimised app is the common case).
 *
 * Deliberately stops there. Environment setup writes into the run's leased
 * workspace root, which only the run's own turn may touch, and the resolved
 * send options would go stale between the prewarm and the fire.
 */
export async function prewarmChatLikeTask(task: ScheduledTask, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return
  if (assertTaskTypeSupportedOnHost(task.type)) return
  await ensureSidecarReady()
}

/** The task types whose runs start the agent host through `runChatPrompt`. */
export const CHAT_LIKE_PREWARM_TYPES = ["chat", "agent", "skill"] as const

export function registerBuiltInExecutors(): void {
  if (registered) return
  registered = true

  for (const type of BUILT_IN_EXECUTOR_TASK_TYPES) {
    registerTaskExecutor(type, BUILT_IN_EXECUTORS[type])
  }
  for (const type of CHAT_LIKE_PREWARM_TYPES) {
    registerTaskPrewarmer(type, prewarmChatLikeTask)
  }

  log.info(`Built-in scheduler executors registered: ${BUILT_IN_EXECUTOR_TASK_TYPES.join(", ")}`)
}

export {
  executeChatTask,
  executeAgentTask,
  executeSkillTask,
  executeScriptTask,
  executeBackgroundCommandTask,
  executeMonitorTask,
  executeExternalAgentTask,
  executePluginTask,
  executeBackupTask,
  executeRadarReportTask,
  executeCustomTask,
  executeAgentTeamTask,
  executeGoalTask,
  executePlanTask,
  // Internal helpers exposed for unit testing.
  reconcileLegacyPromptFields,
  resolveAgentMode,
  buildSchedulerCapabilityGrant,
  withPayloadBuiltinTools,
  applyPayloadDirectories,
  alignConfinementRoots,
}
