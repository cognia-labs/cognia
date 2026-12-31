/**
 * Who answers what a task's turn asks to do: the outbound policy first, then a
 * person (ADR-0224, ADR-0239). A task started on a live voice call runs as the
 * chat would while the person is there (ADR-0290 §3, §6): the chat's command
 * review answers what the task asks before it waits for the person. After the
 * call it is like any scheduled task, where only a person answers.
 */

import type { AppSettings, PermissionRequestEvent } from "@cognia/agent-config-types"
import type { CapturePermissionDecision } from "@/lib/ai/agent/execution/capture-types"
import { reviewSessionTool } from "@/lib/ai/agent/execution/permissions/session-review"
import type { UnattendedPermissionResponder } from "@/lib/ai/agent/execution/permissions/unattended-responder"
import type {
  OutboundAwareDecision,
  OutboundToolPlannerOptions,
} from "@/lib/policy/action-review/plan-tool-call"
import { whilePersonAsked } from "@/lib/automation/ask-person"
import { isOnLiveVoiceCall } from "@/lib/runtime/live-voice-call"
import type { ScheduledTask } from "@/types/scheduler"

/**
 * ADR-0239: the task's outbound calls are planned in the task's own origin (its
 * root, its person-edit epoch, the conversation `/schedule` came from).
 */
export function taskOutboundPolicy(
  task: ScheduledTask,
  executionRunId: string
): OutboundToolPlannerOptions {
  return {
    unattended: true,
    executionRunId,
    origin: async () => {
      const { taskPlanOrigin } = await import("@/lib/policy/action-review/plan-context")
      return taskPlanOrigin(task)
    },
  }
}

export async function answerTaskRequest(
  request: PermissionRequestEvent,
  turn: {
    /** See {@link taskOutboundPolicy}. */
    outboundPolicy: OutboundToolPlannerOptions
    /** The chat whose call the task came from. */
    callChatId: string | undefined
    settings: AppSettings | null
    responder: Pick<UnattendedPermissionResponder, "onPermissionRequest">
  }
): Promise<OutboundAwareDecision> {
  const { answerWithOutboundPolicy } = await import("@/lib/policy/action-review/plan-tool-call")
  return answerWithOutboundPolicy(
    request,
    turn.outboundPolicy,
    async (asked) =>
      (await reviewWhileOnCall(asked, turn.callChatId, turn.settings)) ??
      whilePersonAsked(asked.sessionId, async () => turn.responder.onPermissionRequest(asked))
  )
}

/** Null when a person has to answer. */
export async function reviewWhileOnCall(
  request: PermissionRequestEvent,
  /** The chat the call belongs to. */
  chatId: string | undefined,
  settings: AppSettings | null
): Promise<CapturePermissionDecision | null> {
  if (
    !chatId ||
    !isOnLiveVoiceCall(chatId) ||
    request.requiresHumanApproval ||
    request.outbound ||
    (request.permissionClass && request.permissionClass !== "workspace")
  ) {
    return null
  }
  const reviewed = await reviewSessionTool(request, settings).catch(() => null)
  // Hung up while the review ran: from here on only a person answers.
  if (!isOnLiveVoiceCall(chatId)) return null
  if (reviewed?.decision === "deny") {
    return {
      decision: "deny",
      message: `auto-denied (${reviewed.source}): ${reviewed.reason}`,
      attribution: { authority: "policy-deny" },
    }
  }
  return reviewed?.decision === "allow" && !request.requiresPerCallApproval
    ? { decision: "allow", attribution: { authority: "policy-rule" } }
    : null
}
