"use client"

/**
 * How many conversations have a turn running directly in the checkout at
 * `rootPath` right now (ADR-0268 P2). The new-chat picker shows it beside the
 * worktree choice, so starting a second agent in a busy checkout is a decision
 * rather than a surprise.
 *
 * Live turn state comes from the run-status map every conversation list
 * reads; the rows of just those conversations are read for their execution
 * context, again whenever the set of running conversations changes.
 */

import { useEffect, useMemo, useState } from "react"

import { useSessionRunStatusMap } from "@/hooks/chat/use-session-run-status-map"
import { inFlightIdSet } from "@/lib/chat/aggregate-run-state"
import { localCheckoutPeers } from "@/lib/chat/checkout-peers"
import { getSessionsByIds } from "@/lib/db/sessions"

export function useLocalCheckoutPeers(rootPath: string | undefined): number {
  const statusById = useSessionRunStatusMap()
  const running = useMemo(() => [...inFlightIdSet(statusById)].sort(), [statusById])
  const key = running.join("\n")
  const [counted, setCounted] = useState<{ key: string; root: string; count: number } | null>(null)
  useEffect(() => {
    if (!rootPath || key === "") return
    let alive = true
    void getSessionsByIds(key.split("\n")).then(
      (rows) => {
        if (alive)
          setCounted({ key, root: rootPath, count: localCheckoutPeers(rows, rootPath).length })
      },
      () => undefined
    )
    return () => {
      alive = false
    }
  }, [key, rootPath])
  if (!rootPath || key === "") return 0
  return counted?.key === key && counted.root === rootPath ? counted.count : 0
}
