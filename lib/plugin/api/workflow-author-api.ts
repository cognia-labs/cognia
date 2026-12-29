/**
 * Host-governed workflow authoring and execution façade for plugins.
 *
 * The approval cards a plugin asks for go to the conversation its run was
 * triggered from, through that conversation's channel (the
 * `conversation-channel` port): the façade checks the origin against its
 * session and never draws or delivers a channel's card itself.
 */

import { invokeEgressMethod } from "@/lib/plugin/security/permission-guard"
import {
  openPluginRunIds,
  pluginDispatchContext,
  pluginExecutionContext,
} from "@/lib/plugin/core/invocation-identity"
import {
  invocationExecutionRunId,
  invocationSessionId,
  resolveInvocationRoot,
} from "@/lib/plugin/core/invocation-root"
import { getWorkflowRun } from "@/lib/db/workflows"
import { remoteWorkflowSession } from "@/lib/task-workspace/remote-workflow"
import type { EditorStore } from "@/lib/workflow/editor/store"
import { copyPersonalOperation } from "@/lib/execution/personal-operation"
import { personalSinkContextForRun } from "@/lib/execution/personal-sink"
import {
  conversationChannelFor,
  recordConversationCallbackBinding,
} from "@/lib/chat/conversation-channel"
import type { ConversationWorkflowOrigin } from "@/types/modules/ports/conversation-channel"
import type {
  PluginRunWorkflowInput,
  RunWorkflowInput,
} from "@cognia/plugin-contract/lib/workflow/runtime/orchestrator"
import type {
  WorkflowTriggeredFrom,
  WorkflowNodeKind,
} from "@cognia/plugin-contract/types/workflow/visual"
import type { NodeCatalogEntry } from "@/lib/workflow/nodes/catalog"

import { getEditorStore, listEditorStores } from "@/lib/workflow/editor/store-registry"
import { useProposalStore } from "@/lib/workflow/editor/proposal-store"
import { runAutoLayoutForStore } from "@/lib/workflow/editor/auto-layout"
import { explainLastRun, explainValidation } from "@/lib/workflow/runtime/error-explainer"
import { listCopilotTemplates, materializeCopilotTemplate } from "@/lib/workflow/copilot-templates"
import {
  NODE_CATALOG,
  getPluginCatalogSnapshot,
  nodeCatalogEntry,
} from "@/lib/workflow/nodes/catalog"
import { defaultTypeVersionFor } from "@/lib/workflow/editor/node-handles"
import { KNOWN_KINDS, paramsJsonSchemaFor } from "@/lib/workflow/nodes/params-schemas"
import { refreshAllWorkflowTemplateWarnings } from "@/lib/plugin/registries/workflow-template-registry"
import { runWorkflow } from "@/lib/workflow/runtime/orchestrator"
import { originOfCaller, type CallerOrigin } from "@/lib/workflow/runtime/run-origin"
import { executeRunWorkflowTyped } from "@/lib/workflow/publish/run-workflow-typed-tool"
import {
  WORKFLOW_RUNNER_TOOL_DEFINITION,
  WORKFLOW_RUNNER_TOOL_NAME,
} from "@/lib/workflow/publish/runner-tool"
import {
  findWorkflowById,
  findWorkflowByName,
  listWorkflowSummaries,
} from "@/lib/workflow/library/lookup"
import {
  approvalActorScope,
  resolveWorkflowTriggerOrigin,
} from "@/lib/workflow/runtime/trigger-origin"
import { buildApprovalSurface } from "@/lib/ai/agent/execution/hitl/workflow-approval-surface"
import { createWorkflowWaitEvent, emitWorkflowWaitEvent } from "@/lib/db/workflow-waitpoints"
import type {
  PluginWorkflowAuthorAPI,
  PluginWorkflowEditorSnapshot,
} from "@cognia/plugin-contract/lib/plugin/api/workflow-author-api"
export type {
  EmitPluginWorkflowWaitEventInput,
  PluginWorkflowAuthorAPI,
  PluginWorkflowEditorCommand,
  PluginWorkflowEditorMutationResult,
  PluginWorkflowEditorResolution,
  PluginWorkflowEditorSnapshot,
  RecordPluginWorkflowCallbackInput,
  StageWorkflowProposalInput,
} from "@cognia/plugin-contract/lib/plugin/api/workflow-author-api"

type RemoteSession = NonNullable<ReturnType<typeof remoteWorkflowSession>>
const remoteEditors = new Map<
  string,
  { lease: RemoteSession; store: EditorStore; proposal: boolean; signal: AbortSignal }
>()

/** The plugin's synchronous API can only see the editor for this Host execution. */
export async function withRemoteWorkflowEditor<T>(
  lease: RemoteSession,
  runId: string | undefined,
  id: unknown,
  proposal: boolean,
  signal: AbortSignal,
  invoke: () => T
): Promise<Awaited<T>> {
  if (!runId || (id !== undefined && id !== lease.workflowId) || (proposal && !lease.propose))
    throw new Error("Remote workflow scope mismatch")
  const content = await lease.read(runId, lease.workflowId, signal)
  const store = await createRemoteWorkflowEditor(lease.workflowId, content)
  signal.throwIfAborted()
  lease.assertLive()
  if (remoteEditors.has(runId)) throw new Error("Remote workflow invocation already active")
  remoteEditors.set(runId, { lease, store, proposal, signal })
  try {
    return await invoke()
  } finally {
    remoteEditors.delete(runId)
  }
}

/** Reads and approved writes must use the same graph validation and editor conversion. */
export async function createRemoteWorkflowEditor(expectedId: string, content: string) {
  const { createEditorStore } = await import("@/lib/workflow/editor/store")
  const { parseWorkflowImport } = await import("@/lib/workflow/editor/workflow-json")
  const { DEFAULT_WORKFLOW_SETTINGS } =
    await import("@cognia/plugin-contract/types/workflow/visual")
  let parsed: ReturnType<typeof parseWorkflowImport>
  try {
    parsed = parseWorkflowImport(content)
  } catch {
    throw new Error("Invalid remote workflow graph")
  }
  const { id: workflowId, name, nodes, edges, createdAt, updatedAt } = parsed
  if (
    workflowId !== expectedId ||
    !name ||
    !nodes ||
    !edges ||
    createdAt === undefined ||
    updatedAt === undefined
  )
    throw new Error("Invalid remote workflow graph")
  return createEditorStore({
    schemaVersion: 2,
    settings: DEFAULT_WORKFLOW_SETTINGS,
    ...parsed,
    id: workflowId,
    name,
    nodes,
    edges,
    createdAt,
    updatedAt,
  })
}

function currentRemoteEditor(pluginId?: string) {
  if (pluginId !== "cognia-workflow-ai") return
  const dispatch = pluginDispatchContext(pluginId)
  const view = dispatch.executionRunId ? remoteEditors.get(dispatch.executionRunId) : undefined
  const lease = remoteWorkflowSession(dispatch.sessionId)
  if (!view && !lease && (dispatch.executionRunId || !remoteEditors.size)) return
  if (!view || view.lease !== lease) throw new Error("Missing remote workflow invocation")
  view.signal.throwIfAborted()
  view.lease.assertLive()
  return view
}

function snapshotEditor(
  workflowId: string,
  store = getEditorStore(workflowId)
): PluginWorkflowEditorSnapshot | undefined {
  if (!store) return undefined
  const state = store.getState()
  return {
    workflowId,
    workflow: structuredClone(state.toWorkflow()),
    baseWorkflow: structuredClone(state.baseWorkflow),
    nodes: structuredClone(state.nodes),
    edges: structuredClone(state.edges),
    viewport: structuredClone(state.viewport),
    selectedNodeIds: [...state.selectedNodeIds],
    selectedEdgeIds: [...state.selectedEdgeIds],
    runStatusByStepId: structuredClone(state.runStatusByStepId),
    validationByStepId: structuredClone(state.validationByStepId),
    lastRunByStepId: structuredClone(state.lastRunByStepId),
  }
}

function requireEditor(workflowId: string) {
  const store = getEditorStore(workflowId)
  if (!store) throw new Error(`Workflow editor for "${workflowId}" is not open.`)
  return store
}

/**
 * The IM origin a plugin names, checked against the session it names: the
 * Host's record of that session's trigger is authoritative.
 */
async function resolveApprovalOrigin(
  requested: WorkflowTriggeredFrom
): Promise<ConversationWorkflowOrigin> {
  if (
    requested.source !== "im" ||
    !requested.sessionId ||
    !requested.adapterId ||
    !requested.conversationKey
  )
    throw new Error("Workflow approval requires an IM origin with a session")
  const resolved = await resolveWorkflowTriggerOrigin(requested.sessionId)
  if (
    !resolved ||
    resolved.source !== "im" ||
    resolved.adapterId !== requested.adapterId ||
    resolved.conversationKey !== requested.conversationKey
  )
    throw new Error("Workflow approval origin no longer matches its IM session")
  return {
    ...resolved,
    source: "im",
    sessionId: requested.sessionId,
    adapterId: requested.adapterId,
    conversationKey: requested.conversationKey,
  }
}

/** The channel the origin's conversation is bound to. Throws when none serves it. */
async function approvalChannel(origin: ConversationWorkflowOrigin) {
  const channel = await conversationChannelFor({
    conversationKey: origin.conversationKey,
    adapterId: origin.adapterId,
  })
  if (!channel) throw new Error("Workflow approval delivery target is unavailable or incomplete")
  return channel
}

/**
 * What a run that the plugin starts takes over from the run it is started in.
 * With calls open in several runs and none named, only one thing is certain: if
 * nobody watches one of them, somebody may be missing.
 */
async function callerOrigin(
  pluginId: string | undefined,
  executionRunId: string | undefined
): Promise<CallerOrigin | undefined> {
  if (executionRunId || !pluginId) return originOfCaller(executionRunId)
  const callers = await Promise.all(openPluginRunIds(pluginId).map(originOfCaller))
  return callers.some((caller) => caller?.origin.attended === false)
    ? { origin: { attended: false } }
    : undefined
}

/**
 * The run a plugin starts, as the Host starts it. Only the fields a plugin may
 * decide are taken over: a version it named would lend its draft what a person
 * allowed for that version, and an existing run's id would let its graph
 * continue under that run's identity.
 */
async function hostRunInput(
  pluginId: string | undefined,
  input: PluginRunWorkflowInput,
  context: { sessionId?: string; executionRunId?: string; invocationId?: string }
): Promise<RunWorkflowInput> {
  const { sessionId, invocationId, ...rest } = input
  const {
    executionBinding: _binding,
    origin: _origin,
    projectId: _project,
    ...run
  } = rest as RunWorkflowInput
  const call = invocationId ?? context.invocationId
  // Asked before anything is awaited: the call may settle meanwhile.
  const callSession = invocationSessionId(call) ?? context.sessionId
  const callRoot = resolveInvocationRoot(call)
  const startedIn = callerOrigin(pluginId, invocationExecutionRunId(call) ?? context.executionRunId)
  if (run.runId && (await getWorkflowRun(run.runId)))
    throw new Error(`Workflow run ${run.runId} already exists; a new run needs an id of its own`)
  const caller = await startedIn
  // The plugin may start it for another conversation. That one has its own
  // place, but still nobody to ask when nobody watches the calling run.
  if (sessionId && sessionId !== caller?.origin.sessionId) {
    const attended = caller?.origin.attended === false ? { attended: false } : {}
    return { ...run, origin: { sessionId, ...attended } }
  }
  const conversation = caller?.origin.sessionId ?? callSession
  const workspaceRoot = conversation || caller?.projectId ? undefined : await callRoot
  return {
    ...run,
    ...(caller?.projectId ? { projectId: caller.projectId } : {}),
    origin: {
      ...(conversation ? { sessionId: conversation } : {}),
      ...(workspaceRoot ? { workspaceRoot } : {}),
      ...caller?.origin,
    },
  }
}

export function canStageRemoteWorkflowProposal(pluginId: string) {
  const view = currentRemoteEditor(pluginId)
  return view?.proposal === true && view.lease.propose
}

export function createWorkflowAuthorAPI(pluginId?: string): PluginWorkflowAuthorAPI {
  return {
    resolveEditor(workflowId) {
      const remoteWorkspace = currentRemoteEditor(pluginId)
      if (remoteWorkspace) {
        const id = remoteWorkspace.lease.workflowId
        if (workflowId && workflowId !== id)
          return { ok: false, reason: "not-open", requestedId: workflowId }
        return { ok: true, editor: snapshotEditor(id, remoteWorkspace.store)! }
      }
      if (workflowId) {
        const editor = snapshotEditor(workflowId)
        return editor
          ? { ok: true, editor }
          : { ok: false, reason: "not-open", requestedId: workflowId }
      }
      const open = listEditorStores()
      if (open.length === 0) return { ok: false, reason: "not-open" }
      if (open.length > 1) {
        return { ok: false, reason: "ambiguous", openIds: open.map((entry) => entry.workflowId) }
      }
      return { ok: true, editor: snapshotEditor(open[0].workflowId)! }
    },

    mutateEditor(workflowId, command) {
      if (currentRemoteEditor(pluginId)) throw new Error("Remote workflows cannot modify a canvas")
      const state = requireEditor(workflowId).getState()
      switch (command.kind) {
        case "add-node":
          return {
            kind: command.kind,
            nodeId: state.addNode(command.nodeKind, command.position, command.overrides),
          }
        case "remove-nodes":
          state.removeNodes(command.ids)
          return { kind: command.kind }
        case "remove-edges":
          state.removeEdges(command.ids)
          return { kind: command.kind }
        case "connect":
          return { kind: command.kind, edgeId: state.connect(command) }
        case "update-edge":
          return { kind: command.kind, updated: state.updateEdge(command.id, command.patch) }
        case "update-node":
          state.updateNodeData(command.id, command.patch)
          return { kind: command.kind }
        case "revalidate-node":
          return { kind: command.kind, validation: state.revalidateNode(command.id) }
        case "apply-proposal":
          return {
            kind: command.kind,
            ...state.applyProposalOps(command.ops, command.expectedRevision),
          }
        case "set-nodes":
          state.setNodes(command.nodes)
          return { kind: command.kind }
        case "group-nodes":
          return { kind: command.kind, groupId: state.groupSelected(command.ids) }
        case "select-nodes":
          state.setSelectedNodes(command.ids)
          return { kind: command.kind }
        case "set-viewport":
          state.setViewport(command.viewport)
          return { kind: command.kind }
        case "pulse-node":
          state.pulseNode(command.id, command.durationMs)
          return { kind: command.kind }
      }
    },

    stageProposal(input) {
      const remoteWorkspace = currentRemoteEditor(pluginId)
      if (remoteWorkspace) {
        if (
          !remoteWorkspace.proposal ||
          !remoteWorkspace.lease.propose ||
          input.workflowId !== remoteWorkspace.lease.workflowId
        )
          throw new Error("Remote proposal is not authorized")
        return useProposalStore.getState().openProposal(remoteWorkspace.lease.proposalKey, input)
      }
      return useProposalStore.getState().openProposal(input.workflowId, input)
    },

    async autoLayoutEditor(workflowId, direction) {
      if (currentRemoteEditor(pluginId)) throw new Error("Remote workflows cannot modify a canvas")
      const store = requireEditor(workflowId)
      const outcome = await runAutoLayoutForStore(store, { direction })
      return outcome === "applied" ? store.getState().nodes.length : 0
    },

    explainEditorValidation(workflowId) {
      const state = requireEditor(workflowId).getState()
      return explainValidation(
        state.validationByStepId,
        state.nodes.map((node) => ({
          id: node.id,
          label: node.data.label ?? node.id,
          kind: node.data.kind,
        }))
      )
    },

    explainEditorLastRun(workflowId) {
      const state = requireEditor(workflowId).getState()
      return explainLastRun(
        state.lastRunByStepId,
        state.nodes.map((node) => ({
          id: node.id,
          label: node.data.label ?? node.id,
          kind: node.data.kind,
        }))
      )
    },

    listCopilotTemplates,
    materializeCopilotTemplate,
    listNodeCatalog: () => [
      ...NODE_CATALOG.map(authoringCatalogEntry),
      ...getPluginCatalogSnapshot(),
    ],
    getNodeCatalogEntry: (kind) =>
      authoringCatalogEntry(nodeCatalogEntry(kind as WorkflowNodeKind)),
    refreshTemplateWarnings: refreshAllWorkflowTemplateWarnings,
    runWorkflow: async (input) => {
      const context = (pluginId ? pluginExecutionContext(pluginId) : undefined) ?? {}
      const run = await hostRunInput(pluginId, input, context)
      return invokeEgressMethod(
        context,
        runWorkflow as (...args: unknown[]) => unknown,
        {},
        [run],
        pluginId ?? "host-workflow"
      ) as ReturnType<typeof runWorkflow>
    },
    executeRunWorkflowTyped: async (args) => {
      const context = (pluginId ? pluginExecutionContext(pluginId) : undefined) ?? {}
      const caller = await callerOrigin(pluginId, context.executionRunId)
      const execute = () => executeRunWorkflowTyped(args, context, caller)
      if (context.executionRunReserved && context.executionRunId) {
        const { getExecutionRun } = await import("@/lib/db/execution-runs")
        if (!(await getExecutionRun(context.executionRunId))) {
          const { runPersonalEgressOperation } = await import("@/lib/execution/personal-egress")
          // A proven reservation has no row to read yet. Keep every explicit
          // privacy dependency; only the absent reservation is not a producer.
          const gateContext = copyPersonalOperation(context, { ...context, executionRunId: "" })
          return runPersonalEgressOperation(gateContext, execute)
        }
      }
      return invokeEgressMethod(
        context,
        execute,
        {},
        [],
        pluginId ?? "host-workflow"
      ) as ReturnType<typeof executeRunWorkflowTyped>
    },
    getRunnerToolDefinition: () => ({
      name: WORKFLOW_RUNNER_TOOL_NAME,
      definition: WORKFLOW_RUNNER_TOOL_DEFINITION,
    }),
    listWorkflowSummaries,
    findWorkflowByName,
    findWorkflowById,
    resolveTriggerOrigin: resolveWorkflowTriggerOrigin,
    approvalActorScope,
    prepareWorkflowApproval: async ({ workflowId, runParams, triggeredFrom: requestedOrigin }) => {
      const personalContext = personalSinkContextForRun(
        pluginId ? (pluginExecutionContext(pluginId) ?? {}) : {},
        "workflow plugin invocation unavailable"
      )
      const triggeredFrom = await resolveApprovalOrigin(requestedOrigin)
      const card = await (
        await approvalChannel(triggeredFrom)
      ).approveWorkflowRun({
        personalContext,
        workflowId,
        ...(runParams ? { runParams } : {}),
        triggeredFrom,
      })
      return { sent: true, ...card }
    },
    prepareFanoutApproval: async ({ workflowId, workflowName, triggeredFrom: requestedOrigin }) => {
      const personalContext = personalSinkContextForRun(
        pluginId ? (pluginExecutionContext(pluginId) ?? {}) : {},
        "workflow plugin invocation unavailable"
      )
      const triggeredFrom = await resolveApprovalOrigin(requestedOrigin)
      const card = await (
        await approvalChannel(triggeredFrom)
      ).approveWorkflowFanout({
        personalContext,
        workflowId,
        workflowName,
        triggeredFrom,
        actorScope: approvalActorScope(triggeredFrom),
      })
      return { sent: true, ...card }
    },
    recordCallbackBinding: async (input) => {
      if (input.kind === "skill_invoke")
        throw new Error("Only the built-in skill dispatcher can issue skill confirmations")
      if (
        (input.kind === "wf_approve" || input.kind === "wf_cancel") &&
        typeof input.payload?.workflowId === "string"
      ) {
        const { createPublishedWorkflowDependencyBinding } =
          await import("@/lib/workflow/runtime/execution-authority")
        const lockedDependency = await createPublishedWorkflowDependencyBinding(
          input.payload.workflowId
        )
        await recordInChannel({ ...input, payload: { ...input.payload, lockedDependency } })
        return
      }
      await recordInChannel(input)
    },
    buildApprovalSurface,
    emitWaitEvent: ({ id, key, correlationId, source, data }) =>
      emitWorkflowWaitEvent(
        createWorkflowWaitEvent({
          // The plugin's own namespace: its id cannot name another's event.
          ...(id ? { id: `wfe_plugin:${pluginId ?? "host"}:${id}` } : {}),
          key,
          ...(correlationId ? { correlationId } : {}),
          source,
          ...(data !== undefined ? { data } : {}),
        })
      ),
  }
}

/** Record a plugin's card choice with the channel that serves it. Throws when none does. */
async function recordInChannel(
  input: Parameters<typeof recordConversationCallbackBinding>[0]
): Promise<void> {
  if (!(await recordConversationCallbackBinding(input)))
    throw new Error("No conversation channel serves this callback binding")
}

/** Keep inspector presentation schemas separate from the versioned authoring contract. */
function authoringCatalogEntry(entry: NodeCatalogEntry): NodeCatalogEntry {
  if (entry.pluginId || !KNOWN_KINDS.includes(entry.kind)) return entry
  const typeVersion = defaultTypeVersionFor(entry.kind)
  return { ...entry, typeVersion, paramsSchema: paramsJsonSchemaFor(entry.kind) }
}
