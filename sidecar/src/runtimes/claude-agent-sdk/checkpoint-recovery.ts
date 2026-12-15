import { applyEmbeddedClaudeExecutable } from "./executable.ts"
import type { SendOptions } from "../../shared/wire/inbound.ts"

// The file history belongs to a native transcript. Keep its location after
// turn teardown, without retaining a Query, a provider key or the user's input.
export function checkpointLocation(resume: string, options: SendOptions) {
  const { HOME, CLAUDE_CONFIG_DIR } = options.env ?? {}
  return { resume, cwd: options.cwd, HOME, CLAUDE_CONFIG_DIR }
}

export async function recoverCheckpoint(
  location: ReturnType<typeof checkpointLocation>,
  userMessageId: string,
  dryRun: boolean,
  signal: AbortController
) {
  // The host also imports checkpointLocation when only the AI SDK is installed.
  const { query } = await import("@anthropic-ai/claude-agent-sdk")
  const { resume, cwd, HOME, CLAUDE_CONFIG_DIR } = location
  const restored = query({
    prompt: "",
    options: applyEmbeddedClaudeExecutable({
      resume,
      cwd,
      enableFileCheckpointing: true,
      abortController: signal,
      env: {
        ...process.env,
        ...(HOME ? { HOME } : {}),
        ...(CLAUDE_CONFIG_DIR ? { CLAUDE_CONFIG_DIR } : {}),
      },
      tools: [],
      settingSources: [],
      strictMcpConfig: true,
    }),
  })
  try {
    return await restored.rewindFiles(userMessageId, { dryRun })
  } finally {
    restored.close()
  }
}
