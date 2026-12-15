import type { Options } from "@anthropic-ai/claude-agent-sdk"
import type { SendOptions } from "../src/shared/wire/inbound.ts"
import type { DispatchParams, RuntimeDeps } from "../src/runtimes/claude-agent-sdk/runtime-types.ts"
import { dispatchAnthropic } from "../src/runtimes/claude-agent-sdk/index.ts"

/** Policy tests use the installed engine's registry through the same isolated seam. */
export { BUILTIN_TOOL_NAMES } from "@anthropic-ai/claude-agent-sdk"

/** Inspect the real dispatcher with a local, injected SDK query. */
export function captureClaudeRuntime(
  sendOptions: SendOptions,
  query: NonNullable<RuntimeDeps["query"]>,
  { hostRpc }: { hostRpc?: DispatchParams["hostRpc"] } = {}
) {
  let options!: Options
  const events: Record<string, unknown>[] = []
  const session = dispatchAnthropic(
    {
      sessionId: "test-session",
      firstPrompt: "hello",
      sendOptions: { toolSurface: "none", ...sendOptions },
      emit: (event) => {
        events.push(event)
      },
      log() {},
      ...(hostRpc ? { hostRpc } : {}),
    },
    {
      query: (params) => {
        options = params.options
        return query(params)
      },
    }
  )
  return { session, options, events }
}
