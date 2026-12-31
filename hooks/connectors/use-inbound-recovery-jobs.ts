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

import { useEffect, useReducer, useRef } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  listInboundRecoveryJobs,
  onRemoteRecoveryResolved,
  type InboundRecoveryJob,
} from "@/lib/connectors/inbound-recovery"
import { useInboxWriteReadiness } from "@/lib/connectors/inbox-writes/use-inbox-write-route"
import { transport } from "@/lib/tauri/transport-instance"
import { useLiveQuery } from "dexie-react-hooks"
import { useActiveDatabaseEpoch } from "@/hooks/db/use-active-database-epoch"

/** `unavailable`: this device cannot ask the Host that has them. */
export type RecoveryReadState = "loading" | "unavailable" | "failed" | "ready"

export interface InboundRecoveryRead {
  /** Only `ready` makes an empty list mean that nothing is stalled. */
  state: RecoveryReadState
  /** What was last read, also when reading it again failed. */
  jobs: InboundRecoveryJob[]
}

const LOADING: InboundRecoveryRead = { state: "loading", jobs: [] }
const UNAVAILABLE: InboundRecoveryRead = { state: "unavailable", jobs: [] }
const NONE: InboundRecoveryRead = { state: "ready", jobs: [] }

export function useInboundRecoveryJobs(conversationKey = ""): InboundRecoveryRead {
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
  /** Whose jobs an answer is about. */
  const scope = `${dbEpoch}|${remote}|${conversationKey}`
  const lastRead = useRef<{ scope: string; jobs: InboundRecoveryJob[] } | undefined>(undefined)
  const result = useLiveQuery(async () => {
    if (typeof window === "undefined" || !canRead || !conversationKey) return undefined
    try {
      const jobs = remote
        ? (
            await transport.call<{ jobs: InboundRecoveryJob[] }>("connector_inbound_recovery_get", {
              conversationKey,
            })
          ).jobs
        : await listInboundRecoveryJobs(conversationKey)
      lastRead.current = { scope, jobs }
      return { scope, state: "ready" as const, jobs }
    } catch {
      toast.error(t("loadFailed"), { id: "inbox-recovery-fetch" })
      const known = lastRead.current?.scope === scope ? lastRead.current.jobs : []
      return { scope, state: "failed" as const, jobs: known }
    }
  }, [scope, revision, canRead])
  if (!conversationKey) return NONE
  if (!canRead) return UNAVAILABLE
  return result?.scope === scope ? result : LOADING
}
