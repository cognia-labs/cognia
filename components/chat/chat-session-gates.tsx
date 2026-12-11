"use client"

import { useCallback, useEffect } from "react"
import type {
  ApprovalDecision,
  ApprovalResponseOptions,
  PendingApproval,
} from "@cognia/agent-config-types"
import { useChatStore, useSessionPendingApprovals } from "@/stores/chat"
import {
  useExternalElicitationStore,
  useSessionPendingElicitation,
} from "@/stores/agent/external-elicitation-store"
import { ExternalAgentElicitationDialog } from "@/components/agent/external-agent/elicitation-dialog"
import { ToolApprovalDialog } from "./tool-approval-dialog"
import { routeChatApprovalDecision } from "@/lib/chat/approval-routing"

/** Blocking decisions belong to the conversation, independent of its host page. */
export function ChatSessionGates({
  sessionId,
  respondToApproval,
}: {
  sessionId: string
  respondToApproval: (
    approval: PendingApproval,
    decision: ApprovalDecision,
    options?: ApprovalResponseOptions
  ) => Promise<void>
}) {
  const approvals = useSessionPendingApprovals(sessionId)
  const approval = approvals.find((a) => a.status !== "interrupted") ?? approvals[0] ?? null
  const pending = useSessionPendingElicitation(sessionId)

  // Rehydrate still-open remote external-agent approvals/forms/questions and
  // re-attach live stream updates when a conversation reopens after background,
  // cold start, storage eviction, or tapping a push notification (F3, F8).
  useEffect(() => {
    let cancelled = false
    let stopLive: (() => void) | undefined
    void (async () => {
      const [{ getPendingRemoteRun, recoverRemoteExternalRun }, { hostSupportsRunStatusQuery }] =
        await Promise.all([
          import("@/lib/ai/agent/external/runtimes/remote/remote-run-client"),
          import("@/lib/ai/agent/external/runtimes/remote/remote-host-configs"),
        ])
      if (cancelled) return

      const pendingRun = getPendingRemoteRun(sessionId)
      const params =
        typeof window !== "undefined" ? new URLSearchParams(window.location.search) : null
      const urlDecision = params?.get("decision")?.trim() || undefined
      const urlRun =
        params?.get("run")?.trim() ||
        (urlDecision?.includes(":") ? urlDecision.split(":")[0] : undefined)

      let stamp = pendingRun?.stamp
      let agentId = pendingRun?.agentId
      if (!stamp && (urlDecision || urlRun || hostSupportsRunStatusQuery())) {
        // Storage may have been evicted by iOS/Android OS or opened from a push
        // deep link: resolve the session's Host config stamp directly.
        const { getSession } = await import("@/lib/db/sessions")
        const row = await getSession(sessionId).catch(() => undefined)
        if (cancelled) return
        const hostConfigId = row?.runtimeRef?.kind === "host" ? row.runtimeRef.configId : undefined
        if (hostConfigId && hostSupportsRunStatusQuery()) {
          const { getRemoteHostConfig } =
            await import("@/lib/ai/agent/external/runtimes/remote/remote-host-configs")
          const record = await getRemoteHostConfig(hostConfigId).catch(() => null)
          if (cancelled) return
          if (record) {
            stamp = {
              configId: record.configId,
              revision: record.revision,
              lifecycleGeneration: record.lifecycleGeneration,
            }
            agentId = record.configId
          }
        }
      }

      if (cancelled || !stamp) return
      const outcome = await recoverRemoteExternalRun(sessionId, {
        stamp,
        ...(urlRun ? { runId: urlRun } : {}),
        ...(agentId ? { agentId } : {}),
      }).catch(() => undefined)
      if (cancelled) {
        outcome?.stop?.()
        return
      }
      stopLive = outcome?.stop
      // Clear consumed push deep-link params so a later refresh does not replay them.
      if (
        params &&
        (params.has("decision") || params.has("run")) &&
        typeof window !== "undefined"
      ) {
        params.delete("decision")
        params.delete("run")
        const query = params.toString()
        const nextUrl = `${window.location.pathname}${query ? `?${query}` : ""}${window.location.hash}`
        window.history.replaceState(window.history.state, "", nextUrl)
      }
    })()
    return () => {
      cancelled = true
      stopLive?.()
    }
  }, [sessionId])
  const respond = useCallback(
    async (decision: ApprovalDecision, options?: ApprovalResponseOptions) => {
      if (!approval) return
      await routeChatApprovalDecision(approval, decision, respondToApproval, options)
    },
    [approval, respondToApproval]
  )
  return (
    <>
      <ToolApprovalDialog
        approval={approval}
        onRespond={respond}
        onDismiss={() =>
          approval && useChatStore.getState().clearApproval(approval.requestId, sessionId)
        }
        onCancelRun={(runId) => {
          void import("@/lib/ai/agent/execution/delegation/cancel-subagent").then(
            ({ cancelSubagentRun }) => cancelSubagentRun(runId)
          )
        }}
      />
      <ExternalAgentElicitationDialog
        key={sessionId}
        request={pending?.request ?? null}
        onRespond={async (response) => {
          if (!pending) return
          const { deliverExternalElicitation } =
            await import("@/lib/ai/agent/external/session/chat-decision-bridge")
          await deliverExternalElicitation(pending, response, { strict: true })
          useExternalElicitationStore.getState().remove(sessionId, pending.request.id)
        }}
      />
    </>
  )
}
