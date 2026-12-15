"use client"

/**
 * Durable inbound jobs for a conversation or the Host's Needs Me list needing
 * an operator decision (continue safely / retry from the start / dismiss).
 *
 * Extracted from `inbound-recovery-panel.tsx`. Unlike its siblings that file
 * had **no** SSR guard on the live query — `getDb()` off the DOM throws — so
 * one is added here.
 */

import { useEffect, useReducer } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { useInboxWriteReadiness } from "@/lib/connectors/inbox-writes/use-inbox-write-route"
import { transport } from "@/lib/tauri/transport-instance"
import { useLiveQuery } from "dexie-react-hooks"
import { useActiveDatabaseEpoch } from "@/hooks/db/use-active-database-epoch"
import { getDb } from "@/lib/db/schema"
import type { ConnectorInboundJobRow } from "@/lib/db/connector-types"

export type InboundRecoveryJob = Pick<
  ConnectorInboundJobRow,
  "id" | "conversationKey" | "sourceMessageId" | "executionRunId" | "recoveryReason" | "updatedAt"
>
const NO_RECOVERY_JOBS: InboundRecoveryJob[] = []
const refreshEvent = new EventTarget()

export async function resolveRemoteRecovery(
  job: InboundRecoveryJob,
  action: "continue" | "retry" | "dismiss"
) {
  const { id, conversationKey, updatedAt } = job
  try {
    const result = await transport.call<{ changed: boolean }>(
      "connector_inbound_recovery_resolve",
      {
        id,
        conversationKey,
        updatedAt,
        action,
        ...(action === "retry" ? { confirmed: true } : {}),
      },
      { idempotencyKey: crypto.randomUUID() }
    )
    return result.changed
  } finally {
    refreshEvent.dispatchEvent(new Event("refresh"))
  }
}

export function useInboundRecoveryJobs(
  scope: string | { all: true; targetScopeKey: string } | undefined
): InboundRecoveryJob[] {
  const conversationKey = typeof scope === "string" ? scope : ""
  const targetScopeKey = typeof scope === "object" ? scope.targetScopeKey : undefined
  const { route, availability } = useInboxWriteReadiness("connector_inbound_recovery_resolve")
  const t = useTranslations("inbox.conversationList")
  const remote = route === "remote"
  const canRead = !remote || availability.state === "available"
  const [revision, refresh] = useReducer((n: number) => n + 1, 0)
  useEffect(() => {
    if (!remote || !canRead || (!conversationKey && !targetScopeKey)) return
    const timer = setInterval(refresh, 30_000)
    refreshEvent.addEventListener("refresh", refresh)
    return () => {
      clearInterval(timer)
      refreshEvent.removeEventListener("refresh", refresh)
    }
  }, [conversationKey, targetScopeKey, remote, canRead])
  const dbEpoch = useActiveDatabaseEpoch()
  const result = useLiveQuery<{
    epoch: number
    conversationKey: string
    rows: InboundRecoveryJob[]
    remote?: boolean
    targetScopeKey?: string
  }>(async () => {
    if (
      typeof window === "undefined" ||
      !canRead ||
      (!conversationKey && !(remote && targetScopeKey))
    ) {
      return { epoch: dbEpoch, conversationKey, rows: [] }
    }
    if (remote) {
      const { jobs } = await transport
        .call<{ jobs: InboundRecoveryJob[] }>(
          "connector_inbound_recovery_get",
          targetScopeKey ? { all: true } : { conversationKey }
        )
        .catch(() => {
          toast.error(t("loadFailed"), { id: "inbox-recovery-fetch" })
          return { jobs: NO_RECOVERY_JOBS }
        })
      return { epoch: dbEpoch, conversationKey, rows: jobs, remote, targetScopeKey }
    }
    const rows = await getDb()
      .connectorInboundJobs.where("conversationKey")
      .equals(conversationKey)
      .filter((job) => job.status === "recovery_required")
      .toArray()
    return { epoch: dbEpoch, conversationKey, rows }
  }, [conversationKey, dbEpoch, remote, revision, canRead, targetScopeKey])
  return canRead &&
    result &&
    !!result.remote === remote &&
    result.epoch === dbEpoch &&
    result.targetScopeKey === targetScopeKey &&
    result.conversationKey === conversationKey
    ? result.rows
    : NO_RECOVERY_JOBS
}
