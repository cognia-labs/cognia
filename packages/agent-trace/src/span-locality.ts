import type { AgentTraceSpan } from "./types"

/**
 * `metadata.localOnly: true` marks a span that is a LOCAL MIRROR of work some
 * other process already exports.
 *
 * Each model call of a sidecar AI SDK turn is exported by the sidecar's own
 * OpenTelemetry pipeline (the AI SDK's `ai.streamText.doStream` spans, through
 * its OTLP, PostHog and Langfuse destinations). The sidecar also repatriates a
 * content-free copy of each call so the local waterfall shows it
 * (`lib/agent-trace/sidecar-span-bridge.ts`). That copy belongs in the local
 * store only: a renderer exporter that sent it as well would put every model
 * call into the same backend twice.
 */
export const LOCAL_ONLY_METADATA_KEY = "localOnly"

/** True for a span that must stay in the local store and never reach a remote exporter. */
export function isLocalOnlySpan(span: Pick<AgentTraceSpan, "metadata">): boolean {
  return span.metadata?.[LOCAL_ONLY_METADATA_KEY] === true
}
