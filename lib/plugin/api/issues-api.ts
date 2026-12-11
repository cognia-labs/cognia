import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import {
  assertPersonalSink,
  explicitHostPersonalSinkContext,
  personalSinkContextForRun,
} from "@/lib/execution/personal-sink"
/**
 * Plugin Issues API (spec 2026-09-06 D9): `ctx.issues`.
 *
 * Reads and writes go through `lib/issues/service.ts`, the same face the
 * board's bulk menu, the /issue command, the workflow nodes and the External
 * Bridge use, so a plugin is refused the same moves for the same reasons and
 * every write lands in the trail with a plugin actor. Subscriptions ride
 * `lib/issues/event-bus.ts`, which publishes after each trail write commits.
 * A plugin that speaks to another tracker registers an `IssueSyncProvider`,
 * and the engine (`lib/issues/sync/engine.ts`) pulls and pushes through it
 * exactly as it does for the built-in GitHub and Lark providers.
 *
 * Runs (ADR-0264 §7): `startRun` starts an engine as the plugin through
 * `startIssueRunOnce`, so a repeated `requestKey` answers the run it started
 * and a refusal is the tracker's own reason. A plugin's start is derived
 * (origin `plugin`), so an issue in triage refuses it. The parent a run
 * joins is one of the plugin's execution roots or the run the plugin was
 * invoked under, and a workspace must be that root's. A plugin cancels only
 * the runs it started, and places or ends a completion hold only for its own
 * roots.
 *
 * Gated by `issue:read` (reads, subscriptions), `issue:write` (mutations,
 * sync-provider registration), plus `agent:dispatch` for starting and
 * cancelling runs and `agent:control` for completion holds.
 */

import { listIssueEvents } from "@/lib/db/issue-events"
import { loadPort } from "@/lib/modules/ports"
import {
  bindPluginCallbacks,
  pluginExecutionContext,
  HOST_BACKGROUND,
  withPluginExecutionContext,
} from "../core/invocation-identity"
import { onIssueEvent } from "@/lib/issues/event-bus"
import {
  acceptIssueCompletionFromDecisionRecord,
  applyIssueAction,
  createIssueRecord,
  holdIssueCompletionRecord,
  parseIssueAction,
  isIssuePriority,
  isIssueStage,
  isIssueStatus,
  isIssueTriageState,
  queryIssues,
  releaseIssueCompletionHoldRecord,
  resetIssueCompletionHoldAcceptanceRecord,
  resolveIssue,
  resolveIssueProject,
  toIssueWire,
  type IssueBulkAction,
  type IssueBulkOutcome,
} from "@/lib/issues/service"
import { registerIssueSyncProvider } from "@/lib/issues/sync/registry"
import { ensureIssueLabels } from "@/lib/issues/sync/apply"
import { createGuardedAPI, getPermissionGuard } from "@/lib/plugin/security/permission-guard"
import type { PluginManifest } from "@/types/plugin"
import type { PluginIssueSyncProviderDef, IssueSyncProvider } from "@/lib/issues/sync/types"
import {
  assertPortableIssueSyncConfig,
  validatePluginIssueSyncProviderDef,
} from "@cognia/plugin-contract/lib/issues/sync/resources"
import { ISSUE_STAGE_MAX, type IssueActor, type IssueRun } from "@/types/issues"
import { isTerminalRunStatus, type ExecutionRunInitiator } from "@/types/execution/run"
import type {
  PluginIssueRun,
  PluginIssuesAPI,
} from "@cognia/plugin-contract/lib/plugin/api/issues-api"
import { getOwnedExecutionRoot, requireOwnedExecutionRoot } from "./execution-roots-api"
import { assertSyncConnection } from "./sync-api"
import { getAuthConnection } from "@/lib/db/auth-connections"
import { getRemoteDocumentConnection } from "@/lib/db/remote-document-connections"
import { resolveIssueSyncSource } from "@/lib/issues/sync/kept-copy-source"
export type {
  PluginIssueAcceptCompletionInput,
  PluginIssueAcceptCompletionResult,
  PluginIssueCompletionHoldInput,
  PluginIssueCreateInput,
  PluginIssueEventOptions,
  PluginIssueQuery,
  PluginIssueRun,
  PluginIssueRunEngine,
  PluginIssueRunRefusalReason,
  PluginIssueStartRunInput,
  PluginIssueStartRunResult,
  PluginIssueUpdatePatch,
  PluginIssuesAPI,
} from "@cognia/plugin-contract/lib/plugin/api/issues-api"

/** The person who answered a delivery decision, as the trail names actors. */
function deciderActor(by: ExecutionRunInitiator | undefined): IssueActor {
  const id = by?.principalId ?? by?.remoteUserId ?? by?.platformIdentityId
  return {
    kind: "human",
    ...(id ? { id } : {}),
    ...(by?.displayName ? { label: by.displayName } : {}),
  }
}

/** The actor stamped on everything a plugin writes. */
export function pluginIssueActor(pluginId: string): IssueActor {
  return { kind: "agent", id: `plugin:${pluginId}`, label: pluginId }
}

async function requireIssue(ref: string) {
  const issue = await resolveIssue(ref)
  if (!issue) throw new Error(`No issue matches '${ref}'`)
  return issue
}

const REQUEST_KEY_MAX = 200
const BRIEF_MAX = 20_000
const PLUGIN_RUN_ENGINES = new Set(["agent-task", "agent-team"])

/** The request-key prefix every run a plugin starts carries. */
export function pluginIssueRunKeyPrefix(pluginId: string): string {
  return `plugin:${pluginId}:`
}

/** A run as a plugin sees it: its own key unprefixed, nobody else's key at all. */
export function pluginIssueRunView(run: IssueRun, pluginId: string): PluginIssueRun {
  const prefix = pluginIssueRunKeyPrefix(pluginId)
  return {
    id: run.id,
    issueId: run.issueId,
    engine: run.adapterId,
    status: run.status,
    startedAt: run.startedAt,
    updatedAt: run.updatedAt,
    ...(run.endedAt !== undefined ? { endedAt: run.endedAt } : {}),
    ...(run.summary ? { summary: run.summary } : {}),
    ...(run.error ? { error: run.error } : {}),
    artifacts: run.artifacts.map((artifact) => ({ ...artifact })),
    ...(run.parentRunId ? { parentRunId: run.parentRunId } : {}),
    ...(run.executionRunId ? { executionRunId: run.executionRunId } : {}),
    ...(run.requestKey?.startsWith(prefix)
      ? { requestKey: run.requestKey.slice(prefix.length) }
      : {}),
  }
}

function requireRunText(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new Error(`${field} must be a non-empty string of at most ${max} characters`)
  }
  return value.trim()
}

/**
 * The parent a plugin's run may join: one of its own execution roots that is
 * still going, or the run the plugin was invoked under. Anything else would
 * let a plugin hang work under a run it has no part in.
 */
async function pluginRunParent(pluginId: string, value: unknown): Promise<string> {
  const parentRunId = requireRunText(value, "parentRunId", REQUEST_KEY_MAX)
  if (pluginExecutionContext(pluginId)?.executionRunId === parentRunId) return parentRunId
  const root = await requireOwnedExecutionRoot(pluginId, parentRunId)
  if (isTerminalRunStatus(root.status)) {
    throw new Error(`Execution root ${root.id} has ended; nothing more runs under it`)
  }
  return root.id
}

const declarations = new Map<string, readonly PluginIssueSyncProviderDef[]>()
const registrations = new Map<string, Set<() => void>>()
const activations = new Map<string, symbol>()

export function registerIssueSyncProviderDeclarationsForPlugin(
  manifest: Pick<PluginManifest, "id" | "issueSyncProviders">
): void {
  const defs = manifest.issueSyncProviders ?? []
  const ids = new Set<string>()
  for (const def of defs) {
    const errors = validatePluginIssueSyncProviderDef(def)
    if (errors.length) throw new Error(errors.join("; "))
    if (ids.has(def.id)) throw new Error("Duplicate issue-sync provider declaration")
    ids.add(def.id)
  }
  declarations.set(
    manifest.id,
    defs.map((def) => ({ ...def }))
  )
}

export function clearIssueSyncProvidersForPlugin(pluginId: string): void {
  activations.delete(pluginId)
  declarations.delete(pluginId)
  for (const dispose of [...(registrations.get(pluginId) ?? [])]) dispose()
  registrations.delete(pluginId)
}

export function createIssuesAPI(
  pluginId: string,
  manifest?: Pick<PluginManifest, "id" | "issueSyncProviders">
): PluginIssuesAPI {
  clearIssueSyncProvidersForPlugin(pluginId)
  registerIssueSyncProviderDeclarationsForPlugin({
    id: pluginId,
    issueSyncProviders: manifest?.issueSyncProviders,
  })
  const activation = Symbol(pluginId)
  activations.set(pluginId, activation)
  const by = pluginIssueActor(pluginId)

  async function apply(
    ref: string,
    actions: readonly IssueBulkAction[]
  ): Promise<IssueBulkOutcome> {
    // Plugin code is not type-checked against this host: every action is
    // checked before any of them applies, so a malformed one writes nothing.
    const checked = actions.map((action) => parseIssueAction(action))
    const issue = await requireIssue(ref)
    let applied = 0
    let skipped = 0
    let failed = 0
    let reason: IssueBulkOutcome["reason"]
    for (const action of checked) {
      const outcome = await applyIssueAction(issue, action, by)
      applied += outcome.applied
      skipped += outcome.skipped
      failed += outcome.failed
      reason ??= outcome.reason
    }
    return { applied, skipped, failed, ...(reason ? { reason } : {}) }
  }

  const api: PluginIssuesAPI = {
    get: async (ref) => {
      const issue = await resolveIssue(ref)
      return issue ? toIssueWire(issue) : null
    },
    list: async (query = {}) => (await queryIssues(query)).map(toIssueWire),
    listEvents: async (ref, limit = 100) => {
      const issue = await requireIssue(ref)
      return listIssueEvents({ issueId: issue.id, descending: true, limit })
    },
    getProject: async (ref) => {
      if (typeof ref !== "string") return null
      return (await resolveIssueProject(ref)) ?? null
    },
    create: async (input) => toIssueWire(await createIssueRecord({ ...input, by })),
    update: async (ref, patch) => {
      const actions: IssueBulkAction[] = []
      if (typeof patch.title === "string" && patch.title.trim()) {
        actions.push({ kind: "title", to: patch.title.trim() })
      }
      if (typeof patch.description === "string") {
        actions.push({ kind: "description", to: patch.description })
      }
      if (patch.status !== undefined) {
        if (!isIssueStatus(patch.status)) throw new Error(`Unknown status '${patch.status}'`)
        actions.push({ kind: "status", to: patch.status })
      }
      if (patch.priority !== undefined) {
        if (!isIssuePriority(patch.priority))
          throw new Error(`Unknown priority '${patch.priority}'`)
        actions.push({ kind: "priority", to: patch.priority })
      }
      if (patch.dueDate !== undefined) actions.push({ kind: "dueDate", to: patch.dueDate })
      if (patch.estimate !== undefined) actions.push({ kind: "estimate", to: patch.estimate })
      if (patch.cycleId !== undefined) actions.push({ kind: "cycle", cycleId: patch.cycleId })
      if (patch.stage !== undefined) {
        if (patch.stage !== null && !isIssueStage(patch.stage))
          throw new Error(`Stage must be an integer from 1 to ${ISSUE_STAGE_MAX}`)
        actions.push({ kind: "stage", to: patch.stage })
      }
      if (patch.triage !== undefined) {
        if (patch.triage !== null && !isIssueTriageState(patch.triage))
          throw new Error(`Unknown triage state '${String(patch.triage)}'`)
        actions.push({ kind: "triage", to: patch.triage })
      }
      if (actions.length === 0) throw new Error("Nothing to change")
      // Re-verify an accepted completion hold against the live changeset/PR head
      // and root state right before moving the issue to `done` (P1-01 / B01).
      if (patch.status === "done") {
        const currentIssue = await requireIssue(ref)
        const hold = currentIssue.completionHold
        if (hold?.accepted) {
          const holdingRoot = await getOwnedExecutionRoot(pluginId, hold.rootRunId)
          if (
            holdingRoot &&
            (isTerminalRunStatus(holdingRoot.status) ||
              Boolean(holdingRoot.completionObligation?.closed))
          ) {
            return { applied: 0, skipped: 1, failed: 0, reason: "acceptance-required" }
          }
          const { listDeliveryDecisions } = await import("@/lib/execution/delivery-decision")
          const row = (await listDeliveryDecisions(hold.rootRunId)).find(
            (entry) => entry.id === hold.accepted!.deliveryId
          )
          const decision = row?.deliveryDecision
          const decisionValid =
            Boolean(row) &&
            row?.status === "approved" &&
            decision?.kind === "acceptance" &&
            decision?.outcome?.outcome === "approve"
          let revisionMatches = decisionValid
          if (decisionValid && decision?.subject.kind === "changeset") {
            const verifier = await loadPort("changeset-acceptance")
            revisionMatches = Boolean(
              verifier &&
              (await verifier.matchesRevision({
                changesetId: decision.subject.id,
                rootId: hold.rootRunId,
                expectedRevision: hold.accepted.digest,
              }))
            )
          }
          if (!revisionMatches) {
            await resetIssueCompletionHoldAcceptanceRecord(currentIssue.id, hold.rootRunId).catch(
              () => undefined
            )
            return { applied: 0, skipped: 1, failed: 0, reason: "acceptance-required" }
          }
        }
      }
      return apply(ref, actions)
    },
    assign: (ref, assignee) => apply(ref, [{ kind: "assignee", to: assignee }]),
    comment: (ref, body) => {
      const trimmed = body.trim()
      if (!trimmed) throw new Error("Comment body is required")
      return apply(ref, [{ kind: "comment", body: trimmed }])
    },
    label: async (ref, change) => {
      const actions: IssueBulkAction[] = []
      for (const row of await ensureIssueLabels(change.add ?? [])) {
        actions.push({ kind: "addLabel", labelId: row.id })
      }
      if (change.remove?.length) {
        const { listLabels } = await import("@/lib/db/labels")
        const wanted = new Set(change.remove.map((name) => name.trim().toLowerCase()))
        for (const row of await listLabels("issue")) {
          if (wanted.has(row.name.toLowerCase()))
            actions.push({ kind: "removeLabel", labelId: row.id })
        }
      }
      if (actions.length === 0) throw new Error("Give label names to add or remove")
      return apply(ref, actions)
    },
    onEvent: (handler, options) => onIssueEvent(bindPluginCallbacks(pluginId, handler), options),
    registerSyncProvider: (provider) => {
      if (!provider?.id?.trim()) throw new Error("A sync provider needs an id")
      const def = declarations.get(pluginId)?.find((entry) => entry.id === provider.id)
      if (!def)
        throw new Error("Issue-sync provider must be declared in manifest.issueSyncProviders")
      if (activations.get(pluginId) !== activation)
        throw new Error("Issue-sync provider activation is unavailable")
      const descriptor = provider.resource
      if (
        !descriptor ||
        descriptor.schemaVersion !== def.schemaVersion ||
        descriptor.label !== def.label ||
        typeof descriptor.describe !== "function" ||
        descriptor.schema?.type !== "object" ||
        !descriptor.schema.properties ||
        typeof provider.pull !== "function" ||
        (provider.pullPage !== undefined && typeof provider.pullPage !== "function") ||
        (provider.confirmDeparted !== undefined &&
          typeof provider.confirmDeparted !== "function") ||
        (provider.completeFullScan !== undefined &&
          typeof provider.completeFullScan !== "boolean") ||
        (provider.fullScanOnly !== undefined && typeof provider.fullScanOnly !== "boolean") ||
        (provider.completeFullScan && !provider.pullPage) ||
        (descriptor.kind && descriptor.kind !== "plugin")
      )
        throw new Error("Issue-sync provider does not match its manifest descriptor")
      // A resource form must never solicit a device-local identity or secret.
      assertPortableIssueSyncConfig(descriptor.schema as unknown as Record<string, unknown>)
      const input = { ...provider }
      const connectionRef = input.connectionRef
      if (connectionRef !== undefined && (typeof connectionRef !== "string" || !connectionRef))
        throw new Error("Invalid sync connectionRef")
      let active = true
      const check = () => {
        if (
          !active ||
          activations.get(pluginId) !== activation ||
          !getPermissionGuard().check(pluginId, "issue:write")
        )
          throw new Error("Issue-sync provider unavailable or permission denied: issue:write")
      }
      check()
      const checkConnection = () => {
        check()
        if (!getPermissionGuard().check(pluginId, "auth:consume"))
          throw new Error("Permission denied: auth:consume is required")
      }
      const verify = async (binding?: Parameters<IssueSyncProvider["pull"]>[0]) => {
        check()
        const source = binding?.resource?.captureId
          ? await resolveIssueSyncSource(binding)
          : undefined
        if (connectionRef) {
          checkConnection()
          const ref = binding?.connectionRef ?? connectionRef
          if (source && source.id !== ref) throw new Error("Issue-sync connection identity changed")
          if (ref !== connectionRef && binding) {
            const restored = await resolveIssueSyncSource(binding)
            const captured = binding.resource.captureId
              ? await getRemoteDocumentConnection(binding.resource.captureId)
              : undefined
            const registeredConnection = await getAuthConnection(connectionRef)
            if (
              restored?.id !== ref ||
              (captured?.connectionRef !== connectionRef &&
                registeredConnection?.identityKey !== restored.identityKey)
            )
              throw new Error("Issue-sync connection identity changed")
          }
          await assertSyncConnection(pluginId, ref, checkConnection)
          checkConnection()
        }
      }
      if (connectionRef) checkConnection()
      // Synchronous registration follows ctx.sync; all executions await authorization.
      if (connectionRef) void verify().catch(() => {})
      // Plugins receive a disposable copy, never the Host's mutable authority snapshot.
      const callbackBinding = (binding: Parameters<IssueSyncProvider["pull"]>[0]) =>
        !connectionRef && !binding.resource?.captureId
          ? binding
          : Object.freeze({
              ...binding,
              resource: Object.freeze(structuredClone(binding.resource)),
            })
      const invoke = <T>(
        binding: Parameters<IssueSyncProvider["pull"]>[0],
        credentialContext:
          import("@/lib/execution/personal-credential").PersonalCredentialContext | undefined,
        signal: AbortSignal | undefined,
        callback: () => Promise<T>
      ): Promise<T> =>
        withPluginExecutionContext(pluginId, credentialContext ?? HOST_BACKGROUND, async () => {
          if (connectionRef || binding.resource?.captureId) await verify(binding)
          else check()
          signal?.throwIfAborted()
          const result = await withPluginExecutionContext(
            pluginId,
            credentialContext ?? HOST_BACKGROUND,
            callback
          )
          if (connectionRef || binding.resource?.captureId) await verify(binding)
          else check()
          signal?.throwIfAborted()
          return result
        })
      const registered: IssueSyncProvider = {
        ...input,
        id: `plugin:${pluginId}/${def.id}`,
        label: def.label,
        resource: { ...bindPluginCallbacks(pluginId, descriptor), kind: "plugin" },
        prepare: connectionRef
          ? (binding, credentialContext) =>
              invoke(binding, credentialContext, undefined, async () => ({
                provider: registered,
                connectionRef: binding.connectionRef ?? connectionRef,
              }))
          : undefined,
        resolveBindings: () => [],
        pull: (binding, options) =>
          invoke(binding, options.credentialContext, options.signal, () =>
            input.pull(callbackBinding(binding), {
              since: options.since,
              full: options.full,
              signal: options.signal,
            })
          ),
        ...(input.pullPage
          ? {
              pullPage: (
                ...[binding, options]: Parameters<NonNullable<IssueSyncProvider["pullPage"]>>
              ) =>
                invoke(binding, options.credentialContext, options.signal, () =>
                  input.pullPage!(callbackBinding(binding), {
                    mode: options.mode,
                    cursor: options.cursor,
                    page: options.page,
                    signal: options.signal,
                  })
                ),
            }
          : {}),
        ...(input.confirmDeparted
          ? {
              confirmDeparted: (
                ...[binding, ids, options]: Parameters<
                  NonNullable<IssueSyncProvider["confirmDeparted"]>
                >
              ) =>
                invoke(binding, options.credentialContext, options.signal, () =>
                  input.confirmDeparted!(callbackBinding(binding), ids, { signal: options.signal })
                ),
            }
          : {}),
        ...(input.push
          ? {
              push: (
                ...[binding, ref, patch, issue, context]: Parameters<
                  NonNullable<IssueSyncProvider["push"]>
                >
              ) =>
                invoke(binding, context.credentialContext, context.signal, () =>
                  input.push!(callbackBinding(binding), ref, patch, issue, {
                    idempotencyKey: context.idempotencyKey,
                    by: context.by,
                    editedBy: context.editedBy,
                    signal: context.signal,
                  })
                ),
            }
          : {}),
        ...(input.create
          ? {
              create: (
                ...[binding, issue, credentialContext]: Parameters<
                  NonNullable<IssueSyncProvider["create"]>
                >
              ) =>
                invoke(binding, credentialContext, undefined, () =>
                  input.create!(callbackBinding(binding), issue)
                ),
            }
          : {}),
      }
      Object.defineProperty(registered, "connectionRef", {
        value: connectionRef,
        enumerable: true,
        writable: false,
        configurable: false,
      })
      const unregister = registerIssueSyncProvider(registered)
      const owned = registrations.get(pluginId) ?? new Set<() => void>()
      registrations.set(pluginId, owned)
      const dispose = () => {
        active = false
        unregister()
        owned.delete(dispose)
      }
      owned.add(dispose)
      return dispose
    },
    startRun: async (ref, input) => {
      const engine = input?.engine
      if (!PLUGIN_RUN_ENGINES.has(engine as string)) {
        throw new Error(
          `A plugin starts 'agent-task' or 'agent-team' runs, not '${String(engine)}'`
        )
      }
      const requestKey = requireRunText(input.requestKey, "requestKey", REQUEST_KEY_MAX)
      if (
        input.brief !== undefined &&
        (typeof input.brief !== "string" || input.brief.length > BRIEF_MAX)
      ) {
        throw new Error(`brief must be a string of at most ${BRIEF_MAX} characters`)
      }
      const issue = await requireIssue(ref)
      const parentRunId =
        input.parentRunId === undefined
          ? undefined
          : await pluginRunParent(pluginId, input.parentRunId)
      let workspace: { bundleId: string } | undefined
      if (input.workspace !== undefined) {
        const bundleId = requireRunText(
          input.workspace?.bundleId,
          "workspace.bundleId",
          REQUEST_KEY_MAX
        )
        const { getWorkspaceBundle } = await import("@/lib/task-workspace/client")
        const bundle = await getWorkspaceBundle(bundleId)
        // A workspace is a root's, so the run joins that root.
        if (!bundle || !parentRunId || bundle.ownerRef !== parentRunId) {
          throw new Error(
            `Workspace ${bundleId} is not the workspace of the execution root this run joins`
          )
        }
        workspace = { bundleId }
      }
      const { IssueRunRefusedError, startIssueRunOnce } = await import("@/lib/issues/run/registry")
      try {
        const { run, created } = await startIssueRunOnce({
          issueId: issue.id,
          adapterId: engine as string,
          by,
          origin: "plugin",
          requestKey: `${pluginIssueRunKeyPrefix(pluginId)}${requestKey}`,
          ...(parentRunId ? { parentRunId } : {}),
          ...(workspace ? { workspace } : {}),
          ...(input.brief?.trim() ? { brief: input.brief } : {}),
        })
        return { started: true, run: pluginIssueRunView(run, pluginId), created }
      } catch (error) {
        if (!(error instanceof IssueRunRefusedError)) throw error
        return {
          started: false,
          reason: error.reason,
          ...(error.detail ? { detail: error.detail } : {}),
        }
      }
    },
    getRun: async (runId) => {
      if (typeof runId !== "string" || !runId.trim()) return null
      const { getIssueRun } = await import("@/lib/db/issue-runs")
      const run = await getIssueRun(runId.trim())
      return run ? pluginIssueRunView(run, pluginId) : null
    },
    listRuns: async (ref, options = {}) => {
      const issue = await requireIssue(ref)
      const { listIssueRuns } = await import("@/lib/db/issue-runs")
      const runs = await listIssueRuns({
        issueId: issue.id,
        ...(options.activeOnly ? { activeOnly: true } : {}),
      })
      return runs.map((run) => pluginIssueRunView(run, pluginId))
    },
    cancelRun: async (runId) => {
      const id = requireRunText(runId, "runId", REQUEST_KEY_MAX)
      const [{ getIssueRun }, { cancelIssueRun }] = await Promise.all([
        import("@/lib/db/issue-runs"),
        import("@/lib/issues/run/registry"),
      ])
      const run = await getIssueRun(id)
      if (!run) throw new Error(`No issue run '${id}'`)
      if (!run.requestKey?.startsWith(pluginIssueRunKeyPrefix(pluginId))) {
        throw new Error(`Issue run ${id} was not started by this plugin`)
      }
      const settled = await cancelIssueRun(id)
      return settled ? pluginIssueRunView(settled, pluginId) : null
    },
    holdCompletion: async (ref, input) => {
      const root = await requireOwnedExecutionRoot(pluginId, input?.rootId)
      if (isTerminalRunStatus(root.status)) {
        throw new Error(`Execution root ${root.id} has ended; it holds nothing`)
      }
      const profile = requireRunText(input.profile, "profile", REQUEST_KEY_MAX)
      const issue = await requireIssue(ref)
      return holdIssueCompletionRecord(issue.id, { rootRunId: root.id, profile })
    },
    releaseCompletion: async (ref, rootId) => {
      const root = await requireOwnedExecutionRoot(pluginId, rootId)
      const issue = await requireIssue(ref)
      return releaseIssueCompletionHoldRecord(issue.id, root.id)
    },
    acceptCompletion: async (ref, input) => {
      const root = await requireOwnedExecutionRoot(pluginId, input?.rootId)
      const decisionId = requireRunText(input.decisionId, "decisionId", REQUEST_KEY_MAX)
      const issue = await requireIssue(ref)
      if (isTerminalRunStatus(root.status) || root.completionObligation?.closed) {
        return { outcome: "refused", reason: "not_accepted" }
      }
      // The receipt is the person's recorded answer, never the plugin's word:
      // only an approved acceptance asked on this very root satisfies the hold.
      const { listDeliveryDecisions } = await import("@/lib/execution/delivery-decision")
      const row = (await listDeliveryDecisions(root.id)).find((entry) => entry.id === decisionId)
      const decision = row?.deliveryDecision
      if (
        !row ||
        row.status !== "approved" ||
        decision?.kind !== "acceptance" ||
        decision.outcome?.outcome !== "approve"
      ) {
        return { outcome: "refused", reason: "not_accepted" }
      }
      if (decision.subject.kind === "changeset") {
        // An acceptance bound to a changeset only counts while that changeset
        // (and its published PR, if any) is still at the approved revision.
        const verifier = await loadPort("changeset-acceptance")
        if (
          !verifier ||
          !(await verifier.matchesRevision({
            changesetId: decision.subject.id,
            rootId: root.id,
            expectedRevision: decision.subjectRevision,
          }))
        ) {
          return { outcome: "refused", reason: "not_accepted" }
        }
      }
      const accepted = await acceptIssueCompletionFromDecisionRecord(issue.id, {
        rootRunId: root.id,
        decisionId: row.id,
        digest: decision.subjectRevision,
        label: row.title,
        by: deciderActor(decision.outcome.by),
      })
      return accepted === "no-hold"
        ? { outcome: "refused", reason: "no_hold" }
        : { outcome: "accepted", at: accepted.at }
    },
  }

  // These mutations can persist model output that later appears in system
  // notifications. Fence it before any issue/label write or asynchronous lookup.
  for (const method of ["create", "update", "assign", "comment", "label"] as const) {
    const operation = api[method]
    Object.defineProperty(api, method, {
      value: (...args: unknown[]) => {
        const invocation = pluginExecutionContext(pluginId)
        const context =
          invocation?.executionRunId === undefined &&
          invocation?.localAuthorization === LOCAL_PERSON_RUN
            ? explicitHostPersonalSinkContext("typed-send")
            : personalSinkContextForRun(invocation ?? {}, "plugin issue producer unavailable")
        return assertPersonalSink(context, { kind: "unknown", label: "issue write" }, undefined, {
          pluginId,
          method,
        }).then(() => Reflect.apply(operation, api, args))
      },
    })
  }

  return createGuardedAPI(
    pluginId,
    api,
    {
      get: "issue:read",
      list: "issue:read",
      listEvents: "issue:read",
      onEvent: "issue:read",
      create: "issue:write",
      update: "issue:write",
      assign: "issue:write",
      comment: "issue:write",
      label: "issue:write",
      registerSyncProvider: "issue:write",
      startRun: ["issue:write", "agent:dispatch"],
      getRun: "issue:read",
      listRuns: "issue:read",
      cancelRun: ["issue:write", "agent:dispatch"],
      holdCompletion: ["issue:write", "agent:control"],
      releaseCompletion: ["issue:write", "agent:control"],
      acceptCompletion: ["issue:write", "agent:control"],
      getProject: "issue:read",
    },
    { consentExempt: ["registerSyncProvider"] }
  )
}
