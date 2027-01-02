import type {
  IntegrationAccountStatusProvider,
  IntegrationActionHandler,
  IntegrationActionJob,
  IntegrationEventNormalizer,
  IntegrationResourceProvider,
  PluginIntegrationDef,
} from "@cognia/plugin-contract/types/plugin/plugin-integration"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/plugin"
import type { PluginTool, PluginToolContext } from "@cognia/plugin-contract/types/plugin/plugin"
import type { PluginNodeContext } from "@cognia/plugin-contract/types/plugin/plugin-workflow"
import type { ServiceConnection } from "@cognia/plugin-contract/types/external-service"
import type { WorkflowStepFinding } from "@cognia/plugin-contract/types/workflow/visual"
import { createWorkflowAPI } from "@/lib/plugin/core/context"
import {
  integrationToolName,
  registerIntegrationDefinitions,
  unregisterIntegrationsByPlugin,
} from "@/lib/integrations/registry"
import {
  approveIntegrationActionJob,
  cancelIntegrationActionJob,
  executeIntegrationAction,
  finishedIntegrationActionJob,
} from "@/lib/integrations/action-runner"
import { getExternalCapability, listExternalServices } from "@/lib/external-services/catalog"
import {
  readOnWebsite,
  WEBSITE_READ_TOOL_TIMEOUT_MS,
  type WebsiteReadInput,
  type WebsiteReadOutcome,
} from "@/lib/external-services/website-read"
import {
  authorizeExternalCapability,
  extractCapabilityResourceScopes,
} from "@/lib/external-services/grants"
import { listCapabilityGrants, listServiceConnections } from "@/lib/db/external-services"
import {
  findIntegrationActionJobByIdempotencyKey,
  getIntegrationAccount,
  isIntegrationActionJobTerminal,
} from "@/lib/db/integrations"
import { getConnectionManager } from "@/lib/plugin/auth/connection-manager"
import type { AuthConnectionRef } from "@cognia/plugin-contract/types/plugin/plugin-auth"

const workflowDisposers = new Map<string, Array<() => void>>()

type ActionAuthorization = ReturnType<typeof authorizeExternalCapability>

/**
 * Whether an account may run an action. Several services can offer the same
 * integration, each with its own pause switch, surfaces and grants. A call
 * names none of them, so it is covered when any of them covers it.
 */
async function authorizeIntegrationAction(input: {
  pluginId: string
  integrationId: string
  actionId: string
  integrationAccountId: string
  args: Record<string, unknown>
  surface: "chat" | "workflow"
  interactive: boolean
  sessionId?: string
  workflowId?: string
}): Promise<ActionAuthorization> {
  const offeredBy = new Set(
    listExternalServices(input.pluginId).flatMap(({ definition }) =>
      definition.providers
        .filter(
          (provider) =>
            provider.kind === "integration" && provider.contributionId === input.integrationId
        )
        .map((provider) => JSON.stringify([definition.id, provider.id]))
    )
  )
  const connections = (await listServiceConnections({ pluginId: input.pluginId })).filter(
    (candidate) =>
      candidate.providerRef.kind === "integration" &&
      candidate.providerRef.accountId === input.integrationAccountId &&
      offeredBy.has(JSON.stringify([candidate.serviceId, candidate.providerId]))
  )
  if (connections.length === 0) return { decision: "deny", reason: "connection-unavailable" }
  const account = await getIntegrationAccount(input.pluginId, input.integrationAccountId)
  const authConnection =
    account?.connectionId !== undefined
      ? await getConnectionManager().getConnection(account.connectionId as AuthConnectionRef)
      : undefined
  // The provider owner needs no consumer grant (ADR-0246 §3), but its writes
  // still go through the ordinary confirmation path below.
  const consumerConnection =
    authConnection && authConnection.ownerPluginId !== input.pluginId ? authConnection : undefined

  const decide = async (connection: ServiceConnection): Promise<ActionAuthorization> => {
    const capability = getExternalCapability({
      pluginId: input.pluginId,
      serviceId: connection.serviceId,
      providerId: connection.providerId,
      capabilityId: input.actionId,
    })
    const extracted = capability
      ? extractCapabilityResourceScopes(capability, input.args)
      : { ok: false as const, reason: "Unknown capability" }
    if (!extracted.ok && (capability?.scopeSelectors?.length ?? 0) > 0) {
      return { decision: "deny", reason: "grant-required" }
    }
    return authorizeExternalCapability({
      capability,
      connection,
      grants: await listCapabilityGrants(connection.id),
      context: {
        interactive: input.interactive,
        ...(consumerConnection
          ? { consumerPluginId: input.pluginId, connectionRevision: consumerConnection.revision }
          : {}),
        surface: input.surface,
        integrationAccountId: input.integrationAccountId,
        sessionId: input.sessionId,
        workflowId: input.workflowId,
        resourceScopes: extracted.ok ? extracted.scopes : [],
      },
    })
  }
  const decisions = await Promise.all(connections.map(decide))
  return (
    decisions.find(({ decision }) => decision === "allow") ??
    decisions.find(({ decision }) => decision === "ask") ??
    decisions[0]
  )
}

type IntegrationAction = PluginIntegrationDef["actions"][number]

/** What the Host asks for beside an action's own input: which account, and which key. */
interface HostFields {
  account: string
  key: string
}

/**
 * The names of the Host's own fields. An action whose input has a field of the
 * same name keeps that one, and the Host's moves aside.
 */
function hostFields(action: IntegrationAction): HostFields {
  const own = (action.inputSchema.properties ?? {}) as Record<string, unknown>
  const free = (name: string): string =>
    Object.hasOwn(own, name) ? free(`integration${name[0].toUpperCase()}${name.slice(1)}`) : name
  return { account: free("accountId"), key: free("idempotencyKey") }
}

/** Split a call into the Host's fields and the action's own input. */
function readCall(
  args: Record<string, unknown>,
  fields: HostFields,
  surface: "chat" | "workflow"
): { accountId: string; idempotencyKey?: string; input: Record<string, unknown> } {
  const { [fields.account]: accountId, [fields.key]: key, ...input } = args
  if (typeof accountId !== "string" || accountId.length === 0) {
    throw new Error(`Integration ${surface} action requires ${fields.account}`)
  }
  return {
    accountId,
    input,
    ...(typeof key === "string" && key.length > 0 ? { idempotencyKey: key } : {}),
  }
}

function actionParamsSchema(action: IntegrationAction, fields: HostFields) {
  const input = action.inputSchema
  const properties =
    input.properties && typeof input.properties === "object"
      ? (input.properties as Record<string, unknown>)
      : {}
  const required = Array.isArray(input.required)
    ? input.required.filter((value): value is string => typeof value === "string")
    : []
  return {
    type: "object",
    properties: {
      [fields.account]: { type: "string", description: "Integration account id" },
      [fields.key]: { type: "string", description: "Stable retry/deduplication key" },
      ...properties,
    },
    required: [fields.account, ...required],
  }
}

/**
 * The workflow node of each action. Two integrations of one plugin may both
 * have a `list`: the first one declared has the short name, which is the one
 * saved workflows use, and the others carry their integration's id.
 */
function workflowNodeKinds(definitions: PluginIntegrationDef[]): Map<IntegrationAction, string> {
  const kinds = new Map<IntegrationAction, string>()
  const taken = new Set<string>()
  const later: Array<{ integrationId: string; action: IntegrationAction }> = []
  for (const { id: integrationId, actions } of definitions) {
    for (const action of actions) {
      const kind = `action.${action.id}`
      if (taken.has(kind)) {
        later.push({ integrationId, action })
        continue
      }
      taken.add(kind)
      kinds.set(action, kind)
    }
  }
  for (const { integrationId, action } of later) {
    const kind = `action.${integrationId}.${action.id}`
    if (taken.has(kind)) {
      throw new Error(
        `Integration "${integrationId}" action "${action.id}" has the workflow node name of another action. Give one of them a different id.`
      )
    }
    taken.add(kind)
    kinds.set(action, kind)
  }
  return kinds
}

/** The key of a step's job. `stepKey` names one round of a loop, where `stepId` is shared. */
function stepJobKey(
  call: { idempotencyKey?: string },
  context: Pick<PluginNodeContext, "runId" | "stepKey" | "stepId">
): string {
  return call.idempotencyKey ?? `${context.runId}:${context.stepKey ?? context.stepId}`
}

/**
 * What a step that ended without a result left behind, going by its job. A job
 * the service may have applied ends the run: no error setting of the step may
 * turn that into a result before somebody has looked.
 */
async function findStepJob(
  context: PluginNodeContext,
  fields: HostFields
): Promise<WorkflowStepFinding> {
  // Without an account the step never had a job.
  if (!context.params[fields.account]) return { state: "not-done" }
  const call = readCall(context.params, fields, "workflow")
  const job = await findIntegrationActionJobByIdempotencyKey(
    call.accountId,
    stepJobKey(call, context)
  )
  if (job?.status === "succeeded") return { state: "done", result: { output: job } }
  // A step that runs again joins a job that is still open.
  const unknown =
    job && isIntegrationActionJobTerminal(job.status) && job.remoteOutcome === "unknown"
  return { state: unknown ? "unknown" : "not-done" }
}

/**
 * Wait for a step's job to end and take its result. A job that a person has to
 * release keeps the step waiting, like an approval step does; anything but
 * success is the step's failure. The job does its own retries, so the step is
 * not run again for it.
 */
async function finishStepJob(
  started: IntegrationActionJob,
  label: string,
  context: PluginNodeContext
): Promise<IntegrationActionJob> {
  let job = started
  if (!isIntegrationActionJobTerminal(job.status)) {
    context.log(
      "info",
      job.status === "awaiting_approval"
        ? `${label} waits for a person to approve it`
        : `${label} has not finished yet`,
      { jobId: job.id }
    )
    job = await finishedIntegrationActionJob(job.id, context.signal)
  }
  if (job.status === "succeeded") return job
  const reason =
    job.remoteOutcome === "unknown"
      ? `it is not known whether the service applied it. Check there before running it again`
      : job.status === "cancelled"
        ? "it was cancelled"
        : "it failed"
  throw Object.assign(new Error(`${label}: ${reason}${job.error ? ` (${job.error})` : ""}`), {
    retryable: false,
  })
}

export async function registerIntegrationsForPlugin(
  pluginId: string,
  manifest: PluginManifest,
  moduleExports: Record<string, unknown>,
  registerAgentTool?: (tool: PluginTool) => () => void
): Promise<void> {
  const definitions = manifest.integrations ?? []
  if (definitions.length === 0) return
  await unregisterIntegrationsForPlugin(pluginId)

  const handlers: Record<string, IntegrationActionHandler> = {}
  const normalizers: Record<string, IntegrationEventNormalizer> = {}
  const resourceProviders: Record<string, IntegrationResourceProvider> = {}
  const accountStatusProviders: Record<string, IntegrationAccountStatusProvider> = {}
  for (const definition of definitions) {
    for (const action of definition.actions) {
      const candidate = moduleExports[action.handler]
      if (typeof candidate !== "function") {
        throw new Error(
          `Integration "${definition.id}" action "${action.id}" handler export "${action.handler}" was not found`
        )
      }
      handlers[`${definition.id}:${action.id}`] = candidate as IntegrationActionHandler
    }
    if (definition.ingress) {
      const candidate = moduleExports[definition.ingress.normalizer]
      if (typeof candidate !== "function") {
        throw new Error(
          `Integration "${definition.id}" normalizer export "${definition.ingress.normalizer}" was not found`
        )
      }
      normalizers[definition.id] = candidate as IntegrationEventNormalizer
    }
    if (definition.resourceProvider) {
      const candidate = moduleExports[definition.resourceProvider.handler]
      if (typeof candidate !== "function") {
        throw new Error(
          `Integration "${definition.id}" resource provider export "${definition.resourceProvider.handler}" was not found`
        )
      }
      resourceProviders[definition.id] = candidate as IntegrationResourceProvider
    }
    if (definition.healthProvider) {
      const candidate = moduleExports[definition.healthProvider.handler]
      if (typeof candidate !== "function") {
        throw new Error(
          `Integration "${definition.id}" health provider export "${definition.healthProvider.handler}" was not found`
        )
      }
      accountStatusProviders[definition.id] = candidate as IntegrationAccountStatusProvider
    }
  }
  registerIntegrationDefinitions({
    pluginId,
    definitions,
    handlers,
    normalizers,
    resourceProviders,
    accountStatusProviders,
  })

  const workflow = createWorkflowAPI(pluginId)
  const nodeKinds = workflowNodeKinds(definitions)
  const disposers: Array<() => void> = []
  for (const definition of definitions) {
    for (const action of definition.actions) {
      const fields = hostFields(action)
      const label = `${definition.label}: ${action.label}`
      if (registerAgentTool) {
        const toolName = integrationToolName(pluginId, definition.id, action.id)
        disposers.push(
          registerAgentTool({
            name: toolName,
            pluginId,
            definition: {
              name: toolName,
              description: action.description ?? label,
              category: "integrations",
              requiresApproval: action.risk !== "read",
              retryable: action.idempotency !== "none",
              ...(action.risk === "read" ? { timeoutMs: WEBSITE_READ_TOOL_TIMEOUT_MS } : {}),
              parametersSchema: actionParamsSchema(action, fields),
            },
            execute: async (args: Record<string, unknown>, context: PluginToolContext) => {
              const call = readCall(args, fields, "chat")
              const authorization = await authorizeIntegrationAction({
                pluginId,
                integrationId: definition.id,
                actionId: action.id,
                integrationAccountId: call.accountId,
                args: call.input,
                surface: "chat",
                interactive: true,
                sessionId: context.sessionId,
              })
              const signal = context.signal ? { signal: context.signal } : {}
              const onWebsite = (failure: WebsiteReadInput["failure"]) =>
                readOnWebsite({
                  pluginId,
                  integrationId: definition.id,
                  actionId: action.id,
                  accountId: call.accountId,
                  args: call.input,
                  failure,
                  sessionId: context.sessionId,
                  ...signal,
                })
              if (authorization.decision === "deny") {
                const website: WebsiteReadOutcome =
                  authorization.reason === "connection-unavailable"
                    ? await onWebsite(authorization.reason)
                    : { status: "not-read" }
                if (website.status === "read") return website.result
                throw new Error(
                  `Integration action denied: ${authorization.reason}` +
                    (website.reason ? `. ${website.reason}` : "")
                )
              }
              const job = await executeIntegrationAction(
                pluginId,
                {
                  integrationId: definition.id,
                  accountId: call.accountId,
                  actionId: action.id,
                  input: call.input,
                  idempotencyKey:
                    call.idempotencyKey ??
                    (action.risk === "read" || action.idempotency === "none"
                      ? undefined
                      : `${context.invocationId ?? crypto.randomUUID()}:${action.id}`),
                  source: "chat",
                },
                {
                  kind: "tool-call",
                  executionRunId: context.executionRunId ?? "",
                  ...(context.sessionId ? { sessionId: context.sessionId } : {}),
                  ...signal,
                }
              )
              if (action.risk === "read" && job.status !== "succeeded") {
                const website = await onWebsite(job)
                if (website.status === "read") {
                  // The answer is here; the API is not asked for it again.
                  await cancelIntegrationActionJob(job.id)
                  return website.result
                }
                if (website.reason) return { ...job, website: website.reason }
              }
              return authorization.decision === "allow" && job.status === "awaiting_approval"
                ? approveIntegrationActionJob(job.id, signal)
                : job
            },
          })
        )
      }
      disposers.push(
        workflow.registerNode({
          kind: nodeKinds.get(action)!,
          typeVersion: 1,
          category: "plugin",
          label: action.label,
          description: action.description ?? label,
          iconName: "Plug",
          keywords: [definition.id, ...definition.resourceKinds, action.risk],
          paramsSchema: actionParamsSchema(action, fields),
          // The job's key comes from the step, so running the step again finds
          // the job it already has. The job limits its own attempts; a step
          // that waits for a person has no limit of its own.
          retryable: true,
          findOutcome: (context) => findStepJob(context, fields),
          timeoutMs: 0,
          execute: async (context) => {
            const call = readCall(context.params, fields, "workflow")
            const authorization = await authorizeIntegrationAction({
              pluginId,
              integrationId: definition.id,
              actionId: action.id,
              integrationAccountId: call.accountId,
              args: call.input,
              surface: "workflow",
              interactive: false,
              workflowId: context.workflowId,
            })
            if (authorization.decision !== "allow") {
              throw new Error(`Integration workflow action denied: ${authorization.reason}`)
            }
            const { signal } = context
            const job = await executeIntegrationAction(
              pluginId,
              {
                integrationId: definition.id,
                accountId: call.accountId,
                actionId: action.id,
                input: call.input,
                idempotencyKey: stepJobKey(call, context),
                source: "workflow",
              },
              { kind: "workflow", workflowId: context.workflowId, runId: context.runId, signal }
            )
            return {
              output: await finishStepJob(
                job.status === "awaiting_approval"
                  ? await approveIntegrationActionJob(job.id, { signal })
                  : job,
                label,
                context
              ),
            }
          },
        })
      )
    }
  }
  workflowDisposers.set(pluginId, disposers)
}

export async function unregisterIntegrationsForPlugin(pluginId: string): Promise<void> {
  for (const dispose of workflowDisposers.get(pluginId) ?? []) dispose()
  workflowDisposers.delete(pluginId)
  unregisterIntegrationsByPlugin(pluginId)
}
