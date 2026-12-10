"use client"

/**
 * Durable inbound jobs for one conversation that stalled mid-flight and need
 * an operator decision (continue safely / retry from the start / dismiss).
 *
 * Extracted from `inbound-recovery-panel.tsx`. Unlike its siblings that file
 * had **no** SSR guard on the live query — `getDb()` off the DOM throws — so
 * one is added here.
 */

import { useLiveQuery } from "dexie-react-hooks"
import { useActiveDatabaseEpoch } from "@/hooks/db/use-active-database-epoch"
import { getDb } from "@/lib/db/schema"
import type { ConnectorInboundJobRow } from "@/lib/db/connector-types"

const NO_RECOVERY_JOBS: ConnectorInboundJobRow[] = []

export function useInboundRecoveryJobs(
  conversationKey: string | undefined
): ConnectorInboundJobRow[] {
  const dbEpoch = useActiveDatabaseEpoch()
  const result = useLiveQuery<{
    epoch: number
    conversationKey: string
    rows: ConnectorInboundJobRow[]
  }>(async () => {
    if (typeof window === "undefined" || !conversationKey) {
      return { epoch: dbEpoch, conversationKey: conversationKey ?? "", rows: [] }
    }
    const rows = await getDb()
      .connectorInboundJobs.where("conversationKey")
      .equals(conversationKey)
      .filter((job) => job.status === "recovery_required")
      .toArray()
    return { epoch: dbEpoch, conversationKey, rows }
  }, [conversationKey, dbEpoch])
  return result && result.epoch === dbEpoch && result.conversationKey === (conversationKey ?? "")
    ? result.rows
    : NO_RECOVERY_JOBS
}
