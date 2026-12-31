/** Optional integration behavior consumed by a Host-neutral runtime coordinator. */
import type { ProtocolAdapter, SessionCreateOptions, CatalogModel } from "./adapter"
import type { EngineMode } from "./engine-mode"
import type {
  AcpPermissionMode,
  AcpSessionModelState,
  ExternalAgentConfig,
  ExternalAgentExecutionOptions,
  ExternalAgentSession,
} from "./external-agent"
export interface ProcessWriteScope {
  roots: string[]
  ceiling?: string[]
  permissionMode: AcpPermissionMode | undefined
  users: number
  ready: Promise<void>
}
export interface NativeChildSession {
  id: string
  parentId: string
  title: string
  completed: boolean
  transcript: string
}
export interface NativeChildControls {
  listChildren(parentId: string): Promise<string[]>
  inspect(parentId: string, childId: string): Promise<NativeChildSession>
  recoveryPrompt(parentId: string, childId: string): Promise<string>
}
/** Package-owned reconciliation of an asynchronously projected native session index. */
export interface AgentSessionCatalog {
  deleted(sessionId: string, cwd?: string): void
  listed<T extends { sessionId: string }>(sessions: T[], options?: { cwd?: string }): T[]
  clear(): void
}
export interface AgentRuntimePolicy {
  createSessionCatalog?(config: ExternalAgentConfig): AgentSessionCatalog | undefined
  prepareTaskConfig?(config: ExternalAgentConfig): Promise<ExternalAgentConfig>
  serializeConnections?: boolean
  ownsConnectionTimeout?: boolean
  ownsExecutionRetries?: boolean
  /**
   * True when the adapter keeps a stopped turn's session `"executing"` until
   * the agent itself confirmed the end, so a cancelled ending on a session that
   * is idle again proves that the agent stopped. An adapter that ends a stopped
   * turn on its own leaves this out.
   */
  confirmsCancelledTurns?: boolean
  /**
   * True when `connect()` does not start or probe the runtime's local service
   * or SDK bridge until the first session opens. Manager leaves `healthStatus`
   * at `"unknown"` until a live session or explicit endpoint health probe runs.
   */
  deferredServiceStartup?: boolean
  passEffectivePermissionMode?: boolean
  scopeLabel?: string
  processWriteScope?: boolean
  requestedWritableRoots?(
    config: ExternalAgentConfig,
    mode: AcpPermissionMode | undefined,
    report: (root: string, reason: string) => void
  ): string[]
  connectionConfig?(
    config: ExternalAgentConfig,
    scope: ProcessWriteScope | undefined
  ): ExternalAgentConfig
  sessionMetadata?(
    config: ExternalAgentConfig,
    options: ExternalAgentExecutionOptions | undefined,
    scope: ProcessWriteScope | undefined
  ): Record<string, unknown>
  /**
   * The system prompt an official engine receives for a chat thread's turn
   * (ADR-0268 §2), in place of Cognia's thread prompt `prompt`. `threadMode`
   * is the thread's own pick, absent when it has none. `undefined` sends no
   * prompt. An integration without this hook receives the thread prompt as
   * given; a run that is not a thread turn never reaches it.
   */
  threadSystemPrompt?(
    config: ExternalAgentConfig,
    prompt: string | undefined,
    threadMode: EngineMode | undefined
  ): string | undefined
  authoritativeSessions?(adapter: ProtocolAdapter): boolean
  handleProcessExit?(adapter: ProtocolAdapter, processId: string): Promise<string[] | undefined>
  prepareCachedSession?(
    adapter: ProtocolAdapter,
    session: ExternalAgentSession,
    options: SessionCreateOptions
  ): Promise<ExternalAgentSession | undefined>
  nativeChildren?(adapter: ProtocolAdapter): NativeChildControls | undefined
  discoverModels?(
    adapter: ProtocolAdapter
  ): Promise<
    | { kind: "session-models"; models: AcpSessionModelState }
    | { kind: "catalog"; models: CatalogModel[] }
    | undefined
  >
  projectCapabilities?(
    config: ExternalAgentConfig,
    capabilities: ProtocolAdapter["capabilities"]
  ): ProtocolAdapter["capabilities"]
}
export const DEFAULT_RUNTIME_POLICY: Readonly<AgentRuntimePolicy> = Object.freeze({})
