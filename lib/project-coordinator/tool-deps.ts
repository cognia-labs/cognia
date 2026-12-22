/**
 * Production dependency wiring for project-coordinator built-in agent tools.
 *
 * Connects the pure tool definitions in `./agent-tools.ts` to session storage,
 * thread lifecycle operations, workspace memory writes, and PII gating.
 */

import { hasNoLeakingPiiDeep } from "@cognia/redact"
import type { ProjectCoordinatorToolDeps } from "./agent-tools"
import { getSession, updateSession } from "@/lib/db/sessions"
import { listMessages } from "@/lib/db/messages"
import { rememberFact } from "@/lib/memory/write/remember-fact"
import { extractAssistantText } from "@/lib/chat/message-text"
import { getProjectCoordinatorHostAdapter } from "./host-adapter"
import { setProjectPreference } from "./preferences"
import { projectAccess } from "./project-access"
import { resolveThreadRuntimeSpec } from "./runtime-choice"
import { createThreadSession } from "./thread-session"
import {
  checkThreadCreation,
  defaultThreadRuntimeDeps,
  messageThread,
  resolveThread,
  startThread,
  stopThread,
} from "./thread-runtime"

/** Production wiring for the project-coordinator builtin tools. */
export function resolveProjectCoordinatorToolDeps(): ProjectCoordinatorToolDeps {
  const runtime = defaultThreadRuntimeDeps()
  return {
    getSession,
    listThreads: runtime.listThreads,
    statusOf: (sessionId) => getProjectCoordinatorHostAdapter().statusOf(sessionId),
    checkCreation: (projectId, coordinatorSessionId) =>
      checkThreadCreation(projectId, coordinatorSessionId, runtime),
    createThread: (input) => createThreadSession(input),
    startThread: (threadId, by) => startThread(threadId, by, runtime),
    messageThread: (threadId, text) => messageThread(threadId, text, runtime),
    stopThread: (threadId) => stopThread(threadId, runtime),
    resolveThread: (threadId) => resolveThread(threadId, "coordinator", runtime),
    listMessages,
    remember: ({ text, sessionId }) => rememberFact({ text, scope: "workspace", sessionId }),
    setPreference: (projectId, key, value) =>
      setProjectPreference(projectId, key, value, projectAccess),
    declareThreadState: async (thread, state) => {
      if (!thread.projectThread) return
      await updateSession(thread.id, {
        projectThread: { ...thread.projectThread, declaredState: state },
      })
    },
    gate: hasNoLeakingPiiDeep,
    assistantText: extractAssistantText,
    listExternalRuntimes: () => getProjectCoordinatorHostAdapter().listExternalRuntimes(),
    resolveRuntime: (spec) => {
      const adapter = getProjectCoordinatorHostAdapter()
      return resolveThreadRuntimeSpec(
        spec,
        adapter.listExternalRuntimes(),
        adapter.defaultBuiltinEngine()
      )
    },
  }
}
