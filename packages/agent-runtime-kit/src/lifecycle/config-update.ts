/**
 * What an edit does to a saved configuration, and whether the running agent has
 * to be rebuilt for it.
 *
 * Both answers come from the resulting configuration. Reading them off the keys
 * an edit carries is what made a rename end every open session: the editor
 * sends its complete form, so a rename arrives with the protocol, the launch
 * and the timeouts it did not change.
 */

import { normalizeAgentModelRoleOverrides } from "@cognia/agent-contracts/external-agent"
import type {
  ExternalAgentConfig,
  UpdateExternalAgentInput,
} from "@cognia/agent-contracts/external-agent"

import { mergeConnection } from "./connection"

type EditableConfig = Omit<ExternalAgentConfig, "createdAt" | "updatedAt">

/** A whole number above zero, or `undefined` for anything else. */
export function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined
}

/**
 * The configuration an edit produces.
 *
 * An omitted field keeps its saved value; each field that can be cleared says
 * below how. `validitySnapshot` is not merged here: it is an observation about
 * the agent, and the store that records it normalizes it.
 */
export function mergeConfigUpdate<T extends EditableConfig>(
  saved: T,
  updates: UpdateExternalAgentInput
): T {
  const modelRoles = normalizeAgentModelRoleOverrides(updates.modelRoles)
  const cogniaModel = updates.cogniaModel === undefined ? saved.cogniaModel : updates.cogniaModel
  return {
    ...saved,
    ...mergeConnection(saved, updates),
    name: updates.name ?? saved.name,
    description: updates.description ?? saved.description,
    enabled: updates.enabled ?? saved.enabled,
    defaultPermissionMode: updates.defaultPermissionMode ?? saved.defaultPermissionMode,
    autoApprovePatterns: updates.autoApprovePatterns ?? saved.autoApprovePatterns,
    requireApprovalFor: updates.requireApprovalFor ?? saved.requireApprovalFor,
    codexOptions: updates.codexOptions ?? saved.codexOptions,
    sandboxPolicy: updates.sandboxPolicy ?? saved.sandboxPolicy,
    cogniaModel,
    modelRoles: cogniaModel
      ? modelRoles === undefined
        ? saved.modelRoles
        : (modelRoles ?? undefined)
      : undefined,
    stateIsolation: updates.stateIsolation ?? saved.stateIsolation,
    // `null` is the clear (follow the active account), like `cogniaModel`.
    subscriptionAccountId:
      updates.subscriptionAccountId === undefined
        ? saved.subscriptionAccountId
        : updates.subscriptionAccountId || undefined,
    // `null` clears; anything that is not a positive whole number is ignored.
    maxConcurrentSessions:
      updates.maxConcurrentSessions === null
        ? undefined
        : (positiveInteger(updates.maxConcurrentSessions) ?? saved.maxConcurrentSessions),
    sessionIdleTimeout:
      updates.sessionIdleTimeout === null
        ? undefined
        : (positiveInteger(updates.sessionIdleTimeout) ?? saved.sessionIdleTimeout),
    timeout: updates.timeout ?? saved.timeout,
    retryConfig: updates.retryConfig
      ? ({ ...saved.retryConfig, ...updates.retryConfig } as ExternalAgentConfig["retryConfig"])
      : saved.retryConfig,
    tags: updates.tags ?? saved.tags,
    // The user's own statement about this build (merge layer `user-declared`).
    // Replaced wholesale rather than merged, because the editor sends the
    // complete declaration every time and a merge would make a removed row
    // unremovable. An EMPTY object is the CLEAR: the editor's "work it out" is
    // the absence of a declaration, and absence needs a spelling that survives
    // a partial update.
    declaredCapabilities: updates.declaredCapabilities
      ? Object.keys(updates.declaredCapabilities).length > 0
        ? updates.declaredCapabilities
        : undefined
      : saved.declaredCapabilities,
  }
}

/**
 * What each editable field reaches.
 *
 * `runtime` fields are read by the launch, the adapter or the live instance, so
 * a new value needs a new instance. `label` fields only describe the agent.
 * Written as a complete record so that a new field cannot be added to the edit
 * surface without deciding which of the two it is.
 */
const FIELD_REACH: Readonly<Record<keyof UpdateExternalAgentInput, "runtime" | "label">> = {
  name: "label",
  description: "label",
  tags: "label",
  // Turning an agent on or off is its own transition, not a new launch.
  enabled: "label",
  validitySnapshot: "label",
  protocol: "runtime",
  transport: "runtime",
  process: "runtime",
  network: "runtime",
  metadata: "runtime",
  codexOptions: "runtime",
  sandboxPolicy: "runtime",
  timeout: "runtime",
  retryConfig: "runtime",
  // Both change the spawn env: the state root the runtime's home variables
  // point into, and the subscription account's credential overlay (ADR-0216).
  stateIsolation: "runtime",
  subscriptionAccountId: "runtime",
  // The manager reads these from the live instance's config.
  cogniaModel: "runtime",
  modelRoles: "runtime",
  maxConcurrentSessions: "runtime",
  sessionIdleTimeout: "runtime",
  defaultPermissionMode: "runtime",
  autoApprovePatterns: "runtime",
  requireApprovalFor: "runtime",
  declaredCapabilities: "runtime",
}

const RUNTIME_FIELDS = (Object.keys(FIELD_REACH) as (keyof UpdateExternalAgentInput)[]).filter(
  (key) => FIELD_REACH[key] === "runtime"
)

const LABEL_METADATA_KEYS: ReadonlySet<string> = new Set([
  "displayName",
  "notes",
  "tags",
  "icon",
  "description",
  "lastSeenAt",
  // Which plugin made the configuration.
  "createdByPluginId",
  // Whether the user has read a warning.
  "providerUndoWarningAcknowledged",
])

/**
 * Values that say the same as leaving the field out. The editor writes them
 * down for a configuration that never had the field, which changes nothing.
 */
const IMPLIED_VALUES: Readonly<Record<string, unknown>> = {
  stateIsolation: "shared",
  defaultPermissionMode: "default",
  "codexOptions.sandboxMode": "workspaceWrite",
  "codexOptions.networkAccess": false,
}

/** One spelling per meaning: sorted keys, and nothing for an empty value. */
function canonical(value: unknown, path: string): unknown {
  if (value === null || value === undefined || value === "") return undefined
  if (path in IMPLIED_VALUES && IMPLIED_VALUES[path] === value) return undefined
  if (Array.isArray(value)) {
    return value.length > 0 ? value.map((item) => canonical(item, `${path}[]`) ?? null) : undefined
  }
  if (typeof value !== "object" || value instanceof Date) return value
  const entries = Object.entries(value)
    .filter(([key]) => path !== "metadata" || !LABEL_METADATA_KEYS.has(key))
    .map(([key, item]) => [key, canonical(item, `${path}.${key}`)] as const)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1))
  return entries.length > 0 ? Object.fromEntries(entries) : undefined
}

/** Would these two configurations start and drive the agent differently? */
export function runtimeConfigChanged(before: EditableConfig, after: EditableConfig): boolean {
  return RUNTIME_FIELDS.some(
    (key) =>
      JSON.stringify(canonical(before[key], key)) !== JSON.stringify(canonical(after[key], key))
  )
}
