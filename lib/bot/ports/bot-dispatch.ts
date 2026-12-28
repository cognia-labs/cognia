import type { BotDispatchPort, BotRunExchange } from "@/types/modules/ports/bot-dispatch"
import { listPeerMessagesOfRuns, type PeerPartyKey } from "@/lib/db/peer-messages"
import { getDb } from "@/lib/db/schema"

const party = (key: PeerPartyKey, name: string): BotRunExchange["from"] => ({
  kind: key.startsWith("bot:") ? "bot" : "squad",
  name,
})

// The bot module's `bot-dispatch` provider. Each method imports its source on
// first use, so a deployment with no bot installed does not load the control
// plane's module graph for every inbound message or finished run.
export const port: BotDispatchPort = {
  connectorInbound: async (input) => {
    const { dispatchConnectorInboundToBots } = await import("../sources/connector-inbound")
    const result = await dispatchConnectorInboundToBots(input)
    return {
      ...(result?.deferred ? { deferred: true as const } : {}),
      ...(result?.retryable?.length ? { retryInstallationIds: result.retryable } : {}),
    }
  },

  desktopEvent: async (input) => {
    const { dispatchDesktopEventToBots } = await import("../sources/desktop-event")
    await dispatchDesktopEventToBots(input)
  },

  // Synchronous by contract (the caller keeps the unsubscribe), so the source
  // loads behind it and a stop that comes first wins.
  watchDesktopEventTypes: (listener) => {
    let stopped = false
    let stop: (() => void) | undefined
    void import("../sources/desktop-event-types")
      .then(({ watchDesktopEventTypes }) => {
        if (!stopped) stop = watchDesktopEventTypes(listener)
      })
      // A chunk that fails to load leaves the Bots without desktop events
      // until the runner starts again; it must not surface as an unhandled
      // rejection.
      .catch(() => undefined)
    return () => {
      stopped = true
      stop?.()
    }
  },

  workflowCompleted: async (input) => {
    const { dispatchWorkflowCompletedToBots } = await import("../sources/workflow-completed")
    await dispatchWorkflowCompletedToBots(input)
  },

  hostEvent: async (input) => {
    const { dispatchHostEventToBot } = await import("../sources/host-event")
    return dispatchHostEventToBot(input)
  },

  // Host-owned deliveries only: a row synced from the host is the host's to
  // cancel. Each one is cancelled through the runtime, which also stops a run
  // it already started.
  cancelConversationDeliveries: async ({ adapterId, conversationKey, cutoff }) => {
    const { UNDELIVERED_BOT_STATUSES } = await import("@/lib/db/bot-event-deliveries")
    const rows = await getDb()
      .botEventDeliveries.where("status")
      .anyOf([...UNDELIVERED_BOT_STATUSES, "deadletter"])
      .filter(
        (row) =>
          !row.syncedFromHost &&
          (row.envelope.receivedAt ?? row.receivedAt) <= cutoff &&
          row.envelope.binding?.adapterId === adapterId &&
          row.envelope.binding.conversationKey === conversationKey
      )
      .toArray()
    if (rows.length === 0) return 0
    const { cancelAcceptedBotDeliveries } = await import("../runtime/run")
    let cancelled = 0
    for (const installationId of new Set(rows.map((row) => row.installationId)))
      cancelled += await cancelAcceptedBotDeliveries(
        installationId,
        rows.filter((row) => row.installationId === installationId).map((row) => row.id)
      )
    return cancelled
  },

  // A reply is left out: its request already says how it ended.
  runExchanges: async (runIds) =>
    (await listPeerMessagesOfRuns(runIds)).flatMap((row) =>
      row.kind === "reply"
        ? []
        : [
            {
              id: row.id,
              kind: row.kind,
              status: row.status,
              from: party(row.fromKey, row.fromName),
              to: party(row.toKey, row.toName),
              ...(row.subject ? { subject: row.subject } : {}),
              ...(row.sourceRunId ? { sourceRunId: row.sourceRunId } : {}),
              ...(row.delegationRunId ? { delegationRunId: row.delegationRunId } : {}),
              ...(row.targetRunId ? { targetRunId: row.targetRunId } : {}),
              createdAt: row.createdAt,
              ...(row.settledAt !== undefined ? { settledAt: row.settledAt } : {}),
            },
          ]
    ),

  runSpend: async (runId) => {
    const { summarizeBotRunCost } = await import("../runtime/run-cost")
    const { tokens, spentUsd, unpricedInvocations } = await summarizeBotRunCost(runId)
    return { tokens, costUsd: spentUsd, partial: unpricedInvocations > 0 }
  },
}
