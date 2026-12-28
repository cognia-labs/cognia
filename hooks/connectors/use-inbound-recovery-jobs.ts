"use client"

/**
 * Durable inbound jobs of a conversation needing an operator decision
 * (continue safely / retry from the start / dismiss). The Needs me list reads
 * every conversation's through `hooks/inbox/responsibility-feed.ts`.
 *
 * Extracted from `inbound-recovery-panel.tsx`. Unlike its siblings that file
 * had **no** SSR guard on the live query — `getDb()` off the DOM throws — so
 * one is added here.
 */

import { useEffect, useReducer } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  onRemoteRecoveryResolved,
  toInboundRecoveryJob,
  type InboundRecoveryJob,
} from "@/lib/connectors/inbound-recovery"
import { useInboxWriteReadiness } from "@/lib/connectors/inbox-writes/use-inbox-write-route"
import { transport } from "@/lib/tauri/transport-instance"
import { useLiveQuery } from "dexie-react-hooks"
import { useActiveDatabaseEpoch } from "@/hooks/db/use-active-database-epoch"
import { getDb } from "@/lib/db/schema"

const NO_RECOVERY_JOBS: InboundRecoveryJob[] = []

export function useInboundRecoveryJobs(conversationKey = ""): InboundRecoveryJob[] {
  const { route, availability } = useInboxWriteReadiness("connector_inbound_recovery_resolve")
  const t = useTranslations("inbox.conversationList")
  const remote = route === "remote"
  const canRead = !remote || availability.state === "available"
  const [revision, refresh] = useReducer((n: number) => n + 1, 0)
  useEffect(() => {
    if (!remote || !canRead || !conversationKey) return
    const timer = setInterval(refresh, 30_000)
    const off = onRemoteRecoveryResolved(refresh)
    return () => {
      clearInterval(timer)
      off()
    }
  }, [conversationKey, remote, canRead])
  const dbEpoch = useActiveDatabaseEpoch()
  const result = useLiveQuery<{
    epoch: number
    conversationKey: string
    rows: InboundRecoveryJob[]
    remote?: boolean
  }>(async () => {
    if (typeof window === "undefined" || !canRead || !conversationKey) {
      return { epoch: dbEpoch, conversationKey, rows: [] }
    }
    if (remote) {
      const { jobs } = await transport
        .call<{ jobs: InboundRecoveryJob[] }>("connector_inbound_recovery_get", { conversationKey })
        .catch(() => {
          toast.error(t("loadFailed"), { id: "inbox-recovery-fetch" })
          return { jobs: NO_RECOVERY_JOBS }
        })
      return { epoch: dbEpoch, conversationKey, rows: jobs, remote }
    }
    const rows = await getDb()
      .connectorInboundJobs.where("conversationKey")
      .equals(conversationKey)
      .filter((job) => job.status === "recovery_required")
      .toArray()
    return { epoch: dbEpoch, conversationKey, rows: rows.map(toInboundRecoveryJob) }
  }, [conversationKey, dbEpoch, remote, revision, canRead])
  return canRead &&
    result &&
    !!result.remote === remote &&
    result.epoch === dbEpoch &&
    result.conversationKey === conversationKey
    ? result.rows
    : NO_RECOVERY_JOBS
}
