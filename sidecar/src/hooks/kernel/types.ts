/**
 * The sidecar's own hook records: what the Claude SDK and AI SDK runtimes hand
 * the hook layer (`HookDeps`), the plugin round-trip frames and the SDK's
 * callback shapes. Everything a runner shares with the CLI — the boundary
 * records, the matcher, the decision contract, the failure contract and the
 * handlers — is `@cognia/hooks-kernel` (ADR-0040, 2026-11-24 amendment, D11).
 */
import type {
  AgentIdentity,
  HandlerPolicy,
  HookEntryAudit,
  HookDecision,
  HookTimings,
  HookHandler,
  HookInput,
  HookOutcome,
  HookOutput,
} from "@cognia/hooks-kernel"

export type {
  AgentIdentity,
  HandlerPolicy,
  HookDecision,
  HookGroup,
  HookHandler,
  HookInput,
  HookOutcome,
  HookOutput,
  HookSpecificOutput,
  HooksConfig,
} from "@cognia/hooks-kernel"
export {
  HOOK_PII_BLOCK_REASON,
  asRecord,
  errorMessage,
  fencedHookOutcome,
} from "@cognia/hooks-kernel"

/**
 * One configured entry's record for one fire, as the sidecar reports it:
 * the kernel's `HookEntryAudit` under the entry's stable id, plus the runtime,
 * the policy class and the entry's PII-gated text. The entry's origin path
 * stays out: the frame becomes a canonical event, which a shared run streams.
 */
export interface HookAudit extends HookTimings {
  additionalEntryIds?: string[]
  finalResult?: HookEntryAudit["finalResult"]
  startedAt?: number
  handlerResult?: HookEntryAudit["handlerResult"]
  entryId: string
  hookEvent: string
  stage: HookEntryAudit["stage"]
  provider: string
  handlerType: string
  source?: HookEntryAudit["source"]
  policyClass: "managed" | "user"
  unmatchedBy?: HookEntryAudit["unmatchedBy"]
  skippedBecause?: HookEntryAudit["skippedBecause"]
  result?: HookEntryAudit["result"]
  failure?: HookEntryAudit["failure"]
  /** As this runner sees it; the renderer refines it by the runtime's capability cell. */
  effect?: HookEntryAudit["effect"]
  /** Absent for an entry whose group did not apply. */
  outcome?: "blocked" | "warning" | "context" | "allowed"
  latencyMs: number
  redacted: boolean
  blockReason?: string
  error?: string
}
export interface PluginHookFrame {
  type: "plugin_hook_exec"
  sessionId?: string
  execId: string
  pluginId: string
  hookId: string
  payload: unknown
}
export type PendingPluginHooks = Map<string, { resolve(value: unknown): void }>
export interface NativeHookContext {
  timings?: HookTimings
  eventName?: string
  signal?: AbortSignal
  depth?: number
}
export type NativeHookExecutor = (
  handler: HookHandler,
  payload: string,
  context?: NativeHookContext
) => Promise<HookOutcome>
export interface HookDeps {
  entryIds?: string[][]
  supportsDefer?: boolean
  finalizeDecision?: (decision: HookDecision) => HookDecision
  timings?: HookTimings
  eventName?: string
  provider?: string
  sessionId?: string
  cwd?: string
  agentKind?: string
  agentRef?: string
  agentIdentity?: AgentIdentity
  /** The fire's `tool_kind`, for `toolKinds` selectors. */
  toolKind?: string
  hookDepth?: number
  pluginTools?: readonly { name?: unknown; pluginId?: unknown; manifestPath?: unknown }[]
  mcpDeclaredBy?: Record<string, string>
  pendingPluginHookCalls?: PendingPluginHooks
  newId?: () => string
  executeNativeHandler?: NativeHookExecutor
  personalEgressFenced?: () => boolean
  beginPersonalEgress?: (processUnproven: boolean, toolUseId?: string) => () => void
  finishDetachedPersonalEgress?: () => void
  /** The policy of the entry being run (`policyForEntry`), for its audit. */
  handlerPolicy?: HandlerPolicy
  /** The stable id of the entry being run, for its later records. */
  entryId?: string
  /** The source of the entry being run, for its later records. */
  entrySource?: HookEntryAudit["source"]
  /**
   * Whether the turn's folder is still trusted, asked of the Host before a
   * project or local group runs (ADR-0040, 2026-11-24 amendment, D08).
   */
  projectContentAllowed?: () => Promise<boolean>
  emitRaw?: (frame: PluginHookFrame) => void
  emit?: (frame: PluginHookFrame | HookEnvelope) => void
  emitAudit?: (frame: HookEnvelope) => void
  onAudit?: (audit: HookAudit) => void
  log?: (level: string, message: string) => void
  /** Merged `allowedHttpHookUrls` allowlist from managed/user settings. */
  allowedHttpHookUrls?: readonly string[]
  /** True when the session runs with sandbox confinement enabled (SC05). */
  sandboxEnabled?: boolean
  /** True when the session sandbox policy sets `network: "off"` (SC05). */
  sandboxNetworkOff?: boolean
  /** Injectable HTTP fetch implementation (used in unit tests). */
  fetch?: typeof fetch
}
export interface HookEnvelope {
  type: "event"
  sessionId?: string
  event: Record<string, unknown>
}
export type HookCallback = (
  input: HookInput,
  toolUseId?: string,
  context?: { signal?: AbortSignal }
) => Promise<HookOutput>
export interface HookMatcher {
  matcher?: string
  hooks: HookCallback[]
}
export type HookMap = Record<string, HookMatcher[]>
