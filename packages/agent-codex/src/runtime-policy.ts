import { resolveEngineModeForLane } from "@cognia/agent-contracts/engine-mode"
import type { AgentRuntimePolicy } from "@cognia/agent-contracts/runtime-policy"
import { validateCodexWritableRoots } from "./app-server-client"

/**
 * What an enhanced Codex thread is told about the app it runs in (ADR-0268
 * §2). Codex keeps its own instructions, `AGENTS.md` and `~/.codex`
 * configuration; this is the only text Cognia adds, so a thread's prompt
 * sections (project instructions Codex already reads, skills it lists
 * natively) are not sent twice.
 */
export const CODEX_THREAD_APP_NOTE = [
  "You are running inside Cognia, a desktop app that shows this thread as a chat.",
  "The person reads your replies as Markdown and reviews your file changes in the app.",
  "Tools on the `cognia-tools` and `cognia-plugin-tools` MCP servers belong to the app and act there on the person's behalf.",
].join(" ")

export const codexRuntimePolicy: AgentRuntimePolicy = {
  scopeLabel: "Codex",
  serializeConnections: true,
  ownsConnectionTimeout: true,
  ownsExecutionRetries: true,
  confirmsCancelledTurns: true,
  processWriteScope: true,
  requestedWritableRoots: (config, mode, report) =>
    mode === "acceptEdits" && config.codexOptions?.sandboxMode !== "readOnly"
      ? validateCodexWritableRoots(config.codexOptions?.writableRoots, report)
      : [],
  connectionConfig: (config, scope) => ({
    ...config,
    defaultPermissionMode: scope?.permissionMode ?? config.defaultPermissionMode,
    metadata: { ...config.metadata, cogniaCodexWritableCeiling: scope?.ceiling },
    codexOptions: { ...config.codexOptions, writableRoots: scope?.roots ?? [] },
  }),
  // A thread's prompt is replaced by the mode: enhanced sends the app note,
  // pure sends nothing, so Codex runs as its CLI does.
  threadSystemPrompt: (config, _prompt, threadMode) =>
    resolveEngineModeForLane("codex-app-server", threadMode, config.codexOptions?.engineMode) ===
    "pure"
      ? undefined
      : CODEX_THREAD_APP_NOTE,
  sessionMetadata: (config, options, scope) => ({
    codexOptions: { ...config.codexOptions, writableRoots: scope?.roots ?? [] },
    selectedModel:
      options?.model ??
      (config.protocol === "codex-siwc-app-server" &&
      typeof config.metadata?.selectedModel === "string"
        ? config.metadata.selectedModel
        : undefined),
  }),
}
