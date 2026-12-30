/**
 * Reopen the conversation a scheduled external agent left behind.
 *
 * The agent keeps that conversation, so there is no Cognia one to focus until
 * the agent has it open again. This readies the agent, resumes the session and
 * binds a conversation to it. When the run stopped on a question, the reply
 * typed there continues the same task.
 */

import { isExternalAgentSessionExtensionUnsupportedForMethod } from "@cognia/agent-runtime-kit/session-extension-errors"
import type { RunAgentSession } from "./run-artifact-link"

export type OpenRunAgentSessionResult =
  | { ok: true; chatSessionId: string }
  /** This device has no such agent. The run may have happened on another one. */
  | { ok: false; reason: "agent-missing" }
  | { ok: false; reason: "resume-unsupported" }
  | { ok: false; reason: "failed"; detail: string }

/** Never rejects, so a click handler always has an outcome to show. */
export async function openRunAgentSession(
  session: RunAgentSession,
  title?: string
): Promise<OpenRunAgentSessionResult> {
  const { agentId, sessionId, cwd, projectId, lastReply } = session
  try {
    const [
      { ensureExternalAgentReady },
      { getExternalAgentManager },
      { createOpenNativeSessionInChatDeps, openNativeSessionInChat },
    ] = await Promise.all([
      import("@/lib/agent/ensure-external-agent-ready"),
      import("@/lib/ai/agent/external/manager"),
      import("@/lib/ai/agent/external/session/open-native-session-in-chat"),
    ])
    const readiness = await ensureExternalAgentReady(agentId)
    if (!readiness.ok) {
      return readiness.reason === "unknown-agent"
        ? { ok: false, reason: "agent-missing" }
        : { ok: false, reason: "failed", detail: readiness.detail }
    }
    const deps = await createOpenNativeSessionInChatDeps((id, options) =>
      getExternalAgentManager().resumeSession(agentId, id, options)
    )
    const { chatSessionId } = await openNativeSessionInChat(
      agentId,
      { sessionId, title, cwd, projectId, lastReply },
      deps
    )
    return { ok: true, chatSessionId }
  } catch (error) {
    if (isExternalAgentSessionExtensionUnsupportedForMethod(error, "session/resume"))
      return { ok: false, reason: "resume-unsupported" }
    return {
      ok: false,
      reason: "failed",
      detail: error instanceof Error ? error.message : String(error),
    }
  }
}
