import {
  CLAUDE_CODE_RETRY_DEFAULT_MAX_WAIT_MS,
  CLAUDE_CODE_RETRY_MIN_MS,
  validateClaudeAgentSdkOptions,
  type ClaudeAgentSdkOptionsV1,
  type ClaudeCodeRuntimePreferences,
} from "@cognia/agent-config-types/claude-agent-sdk-options"
import type { EngineSessionStorage } from "@cognia/agent-config-types"

/** Resolve saved requests after the unattended profile and runtime have been selected. */
export function claudeCodeRuntimeOptions(
  preferences: ClaudeCodeRuntimePreferences | undefined,
  context: { unattended: boolean; current?: ClaudeAgentSdkOptionsV1 }
): ClaudeAgentSdkOptionsV1 | undefined {
  if (!preferences) return context.current
  const namespaceRequested = preferences.allowNestedUserNamespaces === true
  const next: ClaudeAgentSdkOptionsV1 = {
    ...context.current,
    version: 1,
    sandbox: {
      ...context.current?.sandbox,
      allowNestedUserNamespaces: namespaceRequested,
      ...(namespaceRequested
        ? { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false }
        : {}),
    },
  }
  delete next.unattendedRetry
  if (context.unattended && preferences.unattendedRetry?.enabled === true) {
    next.unattendedRetry = {
      maxWaitMs: preferences.unattendedRetry.maxWaitMs ?? CLAUDE_CODE_RETRY_DEFAULT_MAX_WAIT_MS,
      usageLimitRecheckMs:
        preferences.unattendedRetry.usageLimitRecheckMs ?? CLAUDE_CODE_RETRY_MIN_MS,
    }
    const validation = validateClaudeAgentSdkOptions({
      version: 1,
      unattendedRetry: next.unattendedRetry,
    })
    if (!validation.ok) throw new Error(validation.errors.join("; "))
  }
  return next
}

export interface ClaudeSdkRolloutFlags {
  claudeSdkParityV1?: boolean
  claudeSdkSessionStore?: boolean
  claudeSdkCheckpoint?: boolean
  claudeSdkPrewarm?: boolean
}

/** Convert release flags into the only versioned block the sidecar consumes. */
export function claudeSdkRolloutOptions(
  flags: ClaudeSdkRolloutFlags
): ClaudeAgentSdkOptionsV1 | undefined {
  if (!flags.claudeSdkParityV1) return undefined
  if (flags.claudeSdkSessionStore && flags.claudeSdkCheckpoint) {
    throw new Error("Claude SDK session storage and file checkpointing are mutually exclusive")
  }
  return {
    version: 1,
    ...(flags.claudeSdkSessionStore
      ? { persistSession: true, sessionStore: { backend: "host-sqlite" as const } }
      : {}),
    ...(flags.claudeSdkCheckpoint ? { enableFileCheckpointing: true } : {}),
    ...(flags.claudeSdkPrewarm ? { prewarm: { enabled: true } } : {}),
  }
}

/** Build the same tenant/workspace scope used by SDK turns for management calls. */
export async function sdkSessionApiOptions(input: {
  cwd?: string
  storage: "filesystem" | "host-sqlite"
  sessionId?: string
  surface?: "chat" | "cli"
  environment?: import("@/lib/ai/agent/execution/resolve-agent-execution-spec").AgentExecutionResolveInput["environment"]
}): Promise<import("@/lib/ai/agent/execution/claude-session-api").SdkSessionApiOptions> {
  const [
    { getAgentExecutionFlags },
    { resolveAgentExecutionEnvironment },
    { resolveAgentExecutionSpec, sendSpecFromResolved },
  ] = await Promise.all([
    import("@/lib/ai/agent/execution/feature-flags"),
    import("@/lib/ai/agent/execution/host-environment"),
    import("@/lib/ai/agent/execution/resolve-agent-execution-spec"),
  ])
  const { spec } = resolveAgentExecutionSpec({
    surface: input.surface ?? "chat",
    environment: input.environment ?? resolveAgentExecutionEnvironment(),
    flags: getAgentExecutionFlags(),
    policy: { executionKind: "agent", runtimePolicy: "claude-agent-sdk" },
    legacy: { providerId: "anthropic" },
    identity: input.sessionId ? { sessionId: input.sessionId } : undefined,
  })
  return {
    ...(input.cwd ? { cwd: input.cwd } : {}),
    execution: sendSpecFromResolved(spec),
    claudeAgentSdk:
      input.storage === "host-sqlite"
        ? { version: 1, persistSession: true, sessionStore: { backend: "host-sqlite" } }
        : { version: 1 },
  }
}

/** Where the Claude Agent SDK keeps the conversation a send creates or resumes. */
export function sdkSessionStorageFromOptions(
  options: import("@cognia/agent-config-types").SendOptions
): EngineSessionStorage {
  const store = options.claudeAgentSdk?.sessionStore
  return store
    ? {
        backend: store.backend,
        workspace: store.workspace !== undefined ? store.workspace : (options.cwd ?? null),
      }
    : { backend: "filesystem" }
}

/**
 * The SDK options that continue a conversation where `storage` keeps it.
 *
 * Any store needs `persistSession` (the SDK mirrors after its local write) and
 * rules out SDK file checkpointing (backups are never mirrored). The `memory`
 * store also drops prewarm: a warm spare is spawned on the user's real Claude
 * config home before the query's private one exists, so it could leave the
 * very files an in-memory conversation exists to avoid.
 */
export function sdkOptionsForStorage(
  storage: EngineSessionStorage,
  current?: ClaudeAgentSdkOptionsV1
): ClaudeAgentSdkOptionsV1 {
  const next: ClaudeAgentSdkOptionsV1 = { ...current, version: 1 }
  if (storage.backend === "filesystem") {
    delete next.sessionStore
    return next
  }
  next.persistSession = true
  next.sessionStore = {
    ...next.sessionStore,
    backend: storage.backend,
    workspace: storage.workspace ?? null,
  }
  delete next.enableFileCheckpointing
  if (storage.backend === "memory") delete next.prewarm
  return next
}
