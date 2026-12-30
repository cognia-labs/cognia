/** Build-only adapter that forwards packaged MCP sidecar operations to the host. */
import {
  proxyToHost,
  proxyToRenderer,
} from "@/lib/external-bridge/orchestration-proxy-client"

/**
 * An `AbortSignal` cannot cross the socket: it would arrive as `{}` and cancel
 * nothing. A trailing one cancels the request itself instead.
 */
function hostCall(command: string, ...args: unknown[]): Promise<unknown> {
  const last = args.at(-1)
  return last instanceof AbortSignal
    ? proxyToHost(command, { arguments: args.slice(0, -1) }, last)
    : proxyToHost(command, { arguments: args })
}

function rendererCall(command: string, input: unknown, signal?: AbortSignal): Promise<unknown> {
  return proxyToRenderer(command, input as Record<string, unknown>, signal)
}

interface ScheduleRequest {
  signal?: AbortSignal
  assertCurrent(): void
}

/**
 * This process has no account database to compare against, so only the client's
 * cancellation can end a request here. The Host checks the account when it
 * serves the call.
 */
export function captureScheduleRequest(signal?: AbortSignal): ScheduleRequest {
  return { signal, assertCurrent: () => signal?.throwIfAborted() }
}

export const runtimeQuery = (...args: unknown[]) => hostCall("runtimeQuery", ...args)
export const agentDispatch = (...args: unknown[]) => hostCall("agentDispatch", ...args)
export const teamRun = (...args: unknown[]) => hostCall("teamRun", ...args)
export const teamList = (...args: unknown[]) => hostCall("teamList", ...args)
export const planList = (...args: unknown[]) => hostCall("planList", ...args)
export const planRun = (...args: unknown[]) => hostCall("planRun", ...args)
export const pluginToolInvoke = (...args: unknown[]) => hostCall("pluginToolInvoke", ...args)
export const scheduleTask = (input: unknown, request?: ScheduleRequest) =>
  rendererCall("schedule_task", input, request?.signal)
export const listScheduledTasks = (input: unknown, request?: ScheduleRequest) =>
  rendererCall("list_scheduled_tasks", input, request?.signal)
export const cancelScheduledTask = (input: unknown, request?: ScheduleRequest) =>
  rendererCall("cancel_scheduled_task", input, request?.signal)
export const spawnTask = (input: unknown) => rendererCall("spawn_task", input)
// ADR-0201: browser_* MCP tools run in the renderer (plugin executors, consent, pane).
export const browserTool = (input: unknown) => rendererCall("browser_tool", input)
// ADR-0203: workspace / git / shell tools run in the renderer (grants, consent, host fs/git/jobs).
export const workspaceTool = (input: unknown) => rendererCall("workspace_tool", input)
// ADR-0115 §12: retrieval_* run in the renderer (grants, knowledge ACLs, the Code Graph sidecar).
export const retrievalTool = (input: unknown) => rendererCall("retrieval_tool", input)

export const usageQuery = (...args: unknown[]) => hostCall("usageQuery", ...args)
export const sessionHealth = (...args: unknown[]) => hostCall("sessionHealth", ...args)
export const optimizationFindings = (...args: unknown[]) => hostCall("optimizationFindings", ...args)
export const issuesList = (...args: unknown[]) => hostCall("issuesList", ...args)
export const issuesGet = (...args: unknown[]) => hostCall("issuesGet", ...args)
export const issuesCreate = (...args: unknown[]) => hostCall("issuesCreate", ...args)
export const issuesUpdate = (...args: unknown[]) => hostCall("issuesUpdate", ...args)
export const issuesComment = (...args: unknown[]) => hostCall("issuesComment", ...args)

export const connectorsListAdapters = (...args: unknown[]) =>
  hostCall("connectorsListAdapters", ...args)
export const connectorsListConversations = (...args: unknown[]) =>
  hostCall("connectorsListConversations", ...args)
export const connectorsGetAudit = (...args: unknown[]) => hostCall("connectorsGetAudit", ...args)
export const connectorsExportAudit = (...args: unknown[]) =>
  hostCall("connectorsExportAudit", ...args)
export const connectorsListDrafts = (...args: unknown[]) =>
  hostCall("connectorsListDrafts", ...args)
export const connectorsSendMessage = (...args: unknown[]) =>
  hostCall("connectorsSendMessage", ...args)

export const recordLesson = (...args: unknown[]) => hostCall("recordLesson", ...args)
export const saveSkillDraft = (...args: unknown[]) => hostCall("saveSkillDraft", ...args)
export const ingestNote = (...args: unknown[]) => hostCall("ingestNote", ...args)
export const memorySearch = (...args: unknown[]) => hostCall("memorySearch", ...args)
export const memoryList = (...args: unknown[]) => hostCall("memoryList", ...args)
export const memoryStore = (...args: unknown[]) => hostCall("memoryStore", ...args)
export const memoryUpdate = (...args: unknown[]) => hostCall("memoryUpdate", ...args)
export const memoryForget = (...args: unknown[]) => hostCall("memoryForget", ...args)

/** Sidecar projection of the host-owned immutable workflow service. */
export const proxiedWorkflowMcpHost = {
  listDeployments: () => hostCall("workflowListDeployments"),
  createRun: (input: unknown) => hostCall("workflowRunCreate", input),
  getRun: (input: unknown) => hostCall("workflowRunGet", input),
  listEvents: (input: unknown) => hostCall("workflowEventsList", input),
  cancelRun: (input: unknown) => hostCall("workflowRunCancel", input),
}

export const listSkills = (...args: unknown[]) => hostCall("listSkills", ...args)
export const getSkill = (...args: unknown[]) => hostCall("getSkill", ...args)
export const createSkill = (...args: unknown[]) => hostCall("createSkill", ...args)
export const updateSkill = (...args: unknown[]) => hostCall("updateSkill", ...args)
export const deleteSkill = (...args: unknown[]) => hostCall("deleteSkill", ...args)
/** Takes the caller's open transaction, which only the Host's database can have. */
export const deleteSkillsInTransaction = async (): Promise<never> => {
  throw new Error("deleteSkillsInTransaction runs inside the Host's own database transaction")
}
export const listSkillsByIds = (...args: unknown[]) => hostCall("listSkillsByIds", ...args)
export const listEnabledSkillsByIds = (...args: unknown[]) =>
  hostCall("listEnabledSkillsByIds", ...args)
export const resolveEffectiveSkills = (...args: unknown[]) =>
  hostCall("resolveEffectiveSkills", ...args)
export const activeEffectiveSkillIds = (...args: unknown[]) =>
  hostCall("activeEffectiveSkillIds", ...args)
export const recordSkillUsage = (...args: unknown[]) => hostCall("recordSkillUsage", ...args)
export const renderSkillsCatalog = (...args: unknown[]) =>
  hostCall("renderSkillsCatalog", ...args)
export const renderSkillsSection = (...args: unknown[]) =>
  hostCall("renderSkillsSection", ...args)
export const upsertSkillByCanonicalId = (...args: unknown[]) =>
  hostCall("upsertSkillByCanonicalId", ...args)
export const duplicateSkill = (...args: unknown[]) => hostCall("duplicateSkill", ...args)
export const bulkImportSkills = (...args: unknown[]) => hostCall("bulkImportSkills", ...args)
export const persistSkillBundle = (...args: unknown[]) => hostCall("persistSkillBundle", ...args)
export const workflowSkillBody = (...args: unknown[]) => hostCall("workflowSkillBody", ...args)
export const listCharacters = (...args: unknown[]) => hostCall("listCharacters", ...args)
export const getCharacter = (...args: unknown[]) => hostCall("getCharacter", ...args)
export const createCharacter = (...args: unknown[]) => hostCall("createCharacter", ...args)
export const updateCharacter = (...args: unknown[]) => hostCall("updateCharacter", ...args)
export const deleteCharacter = (...args: unknown[]) => hostCall("deleteCharacter", ...args)
export const listCharactersByIds = (...args: unknown[]) =>
  hostCall("listCharactersByIds", ...args)
export const resolveCharacterById = (...args: unknown[]) =>
  hostCall("resolveCharacterById", ...args)
export const resolveCharacterVariants = (...args: unknown[]) =>
  hostCall("resolveCharacterVariants", ...args)
export const listResolvedCharacters = (...args: unknown[]) =>
  hostCall("listResolvedCharacters", ...args)
export const listCharacterVariants = (...args: unknown[]) =>
  hostCall("listCharacterVariants", ...args)
export const createCharacterVariant = (...args: unknown[]) =>
  hostCall("createCharacterVariant", ...args)
export const recordCall = (...args: unknown[]) => hostCall("recordCall", ...args)
