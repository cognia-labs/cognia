"use client"

import { useEffect, useState } from "react"

import { resolveCurrentCollabContext, type CurrentCollabContext } from "@/lib/collab/runtime-client"

/** This profile's collaboration context, or null while it is for another org than `orgId`. */
export function useCollabContext(
  orgId: string | null | undefined,
  resolveContext: () => Promise<CurrentCollabContext | null> = resolveCurrentCollabContext
): CurrentCollabContext | null {
  const [context, setContext] = useState<CurrentCollabContext | null>(null)
  useEffect(() => {
    let cancelled = false
    void resolveContext().then((resolved) => {
      if (!cancelled) setContext(resolved)
    })
    return () => {
      cancelled = true
    }
  }, [orgId, resolveContext])
  return context && context.orgId === orgId ? context : null
}
