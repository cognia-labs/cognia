"use client"

/**
 * Workspace access requests, read from the server: the caller's own, or the
 * pending ones they may decide. Not mirrored, so the change feed says when to
 * read again; each write reads again too.
 */

import { useCallback, useEffect, useRef, useState } from "react"

import type { CollabAccessRequest } from "@/lib/collab/client"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"

import { useCollabAccessSignal } from "./use-collab-access-signal"

export type AccessRequestScope =
  { mine: true; workspaceId: string | null } | { mine: false; workspaceId: string | null }

export interface AccessRequestsView {
  /** `null` until the first answer for this scope. */
  requests: CollabAccessRequest[] | null
  /** What the last read was refused with. */
  error: unknown
  reload: () => void
}

/** `context` null asks nothing. */
export function useAccessRequests(
  context: CurrentCollabContext | null,
  { mine, workspaceId }: AccessRequestScope
): AccessRequestsView {
  const key = context
    ? JSON.stringify([context.client.baseUrl, context.orgId, context.userId, mine, workspaceId])
    : null
  const [answer, setAnswer] = useState<{
    key: string
    requests?: CollabAccessRequest[]
    error?: unknown
  } | null>(null)
  const [revision, setRevision] = useState(0)
  const reload = useCallback(() => setRevision((value) => value + 1), [])
  useCollabAccessSignal((signals) => {
    if (signals.some((signal) => signal.reason === "gap" || signal.entity === "access_request")) {
      reload()
    }
  }, key !== null)

  const asked = useRef(context)
  useEffect(() => {
    asked.current = context
  })
  useEffect(() => {
    const current = asked.current
    if (!key || !current) return
    const controller = new AbortController()
    current.client
      .listAccessRequests(current.orgId, {
        ...(mine ? { mine } : { status: "pending" }),
        ...(workspaceId ? { workspaceId } : {}),
        signal: controller.signal,
      })
      .then(
        (requests) => {
          if (!controller.signal.aborted) setAnswer({ key, requests })
        },
        (cause) => {
          if (controller.signal.aborted) return
          // What was read before stays: a failed re-read says nothing about it.
          setAnswer((previous) => ({
            key,
            ...(previous?.key === key ? { requests: previous.requests } : {}),
            error: cause,
          }))
        }
      )
    return () => controller.abort()
  }, [key, mine, workspaceId, revision])

  const current = answer?.key === key ? answer : null
  return { requests: current?.requests ?? null, error: current?.error ?? null, reload }
}
