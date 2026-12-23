"use client"

import { useCallback, useEffect } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import type {
  ApprovalDecision,
  ApprovalResponseOptions,
  PendingApproval,
} from "@cognia/agent-config-types"
import { useSessionDecisionInLine } from "@/hooks/chat/use-session-decision-in-line"
import { useStableCallback } from "@/hooks/ui/use-stable-callback"
import { useChatStore } from "@/stores/chat"
import { useLinkedDecisionStore } from "@/stores/chat/linked-decision-store"
import { useExternalElicitationStore } from "@/stores/agent/external-elicitation-store"
import { ExternalAgentElicitationDialog } from "@/components/agent/external-agent/elicitation-dialog"
import { ToolApprovalDialog } from "./tool-approval-dialog"
import { routeChatApprovalDecision } from "@/lib/chat/approval-routing"

/** Blocking decisions belong to the conversation, independent of its host page. */
export function ChatSessionGates({
  sessionId,
  respondToApproval,
  presentation = "modal",
}: {
  sessionId: string
  respondToApproval: (
    approval: PendingApproval,
    decision: ApprovalDecision,
    options?: ApprovalResponseOptions
  ) => Promise<void>
  /**
   * `"dock"` keeps remote-run recovery wired while delegating UI rendering to
   * the composer's Fused Upper Deck (`SessionDecisionDock`). `"modal"`
   * (default) renders the fallback blocking dialogs for non-composer hosts.
   */
  presentation?: "modal" | "dock"
}) {
  const t = useTranslations("chat.toolApproval")
  const { approval, elicitation: pending } = useSessionDecisionInLine(sessionId)
  const reportLinkedGone = useStableCallback((settled: boolean) =>
    toast.info(settled ? t("linkedSettled") : t("linkedUnconfirmed"))
  )

  // Rehydrate still-open remote external-agent approvals/forms/questions and
  // re-attach live stream updates when a conversation opens, returns to the
  // foreground, or receives a push deep link for this exact session (F3, F8).
  useEffect(() => {
    let cancelled = false
    let recoveryGen = 0
    let stopLive: (() => void) | undefined
    let liveRunId: string | undefined
    let unwatchLink: (() => void) | undefined
    // The decision a notification named, until the Host has said whether it
    // still waits.
    let tappedDecision: string | undefined

    const runRecovery = async () => {
      const gen = ++recoveryGen
      const [
        { getPendingRemoteRun, recoverRemoteExternalRun, takePendingExternalDecisionLink },
        { hostSupportsRunStatusQuery },
      ] = await Promise.all([
        import("@/lib/ai/agent/external/runtimes/remote/remote-run-client"),
        import("@/lib/ai/agent/external/runtimes/remote/remote-host-configs"),
      ])
      if (cancelled || gen !== recoveryGen) return

      const pendingRun = getPendingRemoteRun(sessionId)
      const stashed = takePendingExternalDecisionLink(sessionId)
      if (stashed?.decisionId) {
        tappedDecision = stashed.decisionId
        useLinkedDecisionStore.getState().link(sessionId, stashed.decisionId)
      }
      const params =
        typeof window !== "undefined" ? new URLSearchParams(window.location.search) : null
      const urlSession = params?.get("session")?.trim() || undefined
      // Only read URL `decision`/`run` params when they target THIS session;
      // never steal another session's deep-link params during cold-start routing.
      const urlMatchesSession = !urlSession || urlSession === sessionId
      const urlDecision =
        stashed?.decisionId ??
        (urlMatchesSession ? params?.get("decision")?.trim() || undefined : undefined)
      const linkedRun =
        stashed?.runId ??
        (urlMatchesSession ? params?.get("run")?.trim() || undefined : undefined) ??
        (urlDecision?.includes(":") ? urlDecision.split(":")[0] : undefined)

      // An older deep link must not replace the subscription for a newer run.
      const urlRun = pendingRun?.runId ?? linkedRun
      let stamp = pendingRun?.stamp
      let agentId = pendingRun?.agentId
      if (!stamp && (urlDecision || urlRun || hostSupportsRunStatusQuery())) {
        // Storage may have been evicted by iOS/Android OS or opened from a push
        // deep link: resolve the session's Host config stamp directly.
        const { getSession } = await import("@/lib/db/sessions")
        const row = await getSession(sessionId).catch(() => undefined)
        if (cancelled || gen !== recoveryGen) return
        const hostConfigId = row?.runtimeRef?.kind === "host" ? row.runtimeRef.configId : undefined
        if (hostConfigId && hostSupportsRunStatusQuery()) {
          const { getRemoteHostConfig } =
            await import("@/lib/ai/agent/external/runtimes/remote/remote-host-configs")
          const record = await getRemoteHostConfig(hostConfigId).catch(() => null)
          if (cancelled || gen !== recoveryGen) return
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

      if (cancelled || gen !== recoveryGen || !stamp) return
      // Keep any existing live subscription intact across `visibilitychange`:
      // `recoverRemoteExternalRun` returns `stop: undefined` if this run is
      // already attached (so streamed parts are preserved), or returns a new
      // `stop` only when a fresh subscription was created.
      const outcome = await recoverRemoteExternalRun(sessionId, {
        stamp,
        isCurrent: () => !cancelled && gen === recoveryGen,
        ...(urlRun ? { runId: urlRun } : {}),
        ...(agentId ? { agentId } : {}),
      }).catch(() => undefined)
      if (cancelled || gen !== recoveryGen) {
        outcome?.stop?.()
        return
      }
      const inspected = outcome?.inspection
      const run = inspected?.run
      if (tappedDecision && inspected && (!run || tappedDecision.startsWith(`${run.runId}:`))) {
        const waiting = inspected.pendingDecisions.some((d) => d.decisionId === tappedDecision)
        tappedDecision = undefined
        // A Host that no longer knows the run cannot say how its ask ended.
        if (!waiting) reportLinkedGone(run !== undefined && run.state !== "unknown")
      }
      if (!outcome || outcome.status === "none") return
      const inspectedId = outcome.inspection?.run?.runId ?? outcome.pendingRun?.runId ?? urlRun
      if (outcome.status !== "running") {
        const pending = getPendingRemoteRun(sessionId)
        if (liveRunId && (liveRunId !== inspectedId || (pending && pending.runId !== liveRunId)))
          return
        stopLive?.()
        const chat = useChatStore.getState()
        if (liveRunId && chat.sessions[sessionId]?.status === "streaming")
          chat.setSessionStatus(sessionId, "idle")
        stopLive = undefined
        liveRunId = undefined
      } else if (outcome.stop) {
        stopLive?.()
        stopLive = outcome.stop
        liveRunId = inspectedId
      }
    }

    void runRecovery()

    void import("@/lib/ai/agent/external/runtimes/remote/remote-run-client").then(
      ({ onPendingExternalDecisionLink }) => {
        if (cancelled) return
        unwatchLink = onPendingExternalDecisionLink((targetSessionId) => {
          if (targetSessionId === sessionId) void runRecovery()
        })
      }
    )

    const onVisibility = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        void runRecovery()
      }
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility)
    }

    return () => {
      cancelled = true
      unwatchLink?.()
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility)
      }
      stopLive?.()
    }
  }, [sessionId, reportLinkedGone])
  const respond = useCallback(
    async (decision: ApprovalDecision, options?: ApprovalResponseOptions) => {
      if (!approval) return
      await routeChatApprovalDecision(approval, decision, respondToApproval, options)
    },
    [approval, respondToApproval]
  )
  if (presentation === "dock") return null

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
        hostAnswersUnsupported={pending?.hostAnswersUnsupported}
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
