"use client"

/**
 * One question to the collaboration server whose answer is not mirrored: asked
 * again when the change feed says it may have changed, or on demand.
 */

import { useCallback, useEffect, useRef, useState } from "react"

import type { CollabAccessSignal } from "@/lib/collab/feed"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"

import { useCollabAccessSignal } from "./use-collab-access-signal"

type ChangedEntity = Extract<CollabAccessSignal, { reason: "changed" }>["entity"]

export interface ServerAnswer<T> {
  /** `null` until the first answer to this question. */
  value: T | null
  /** When `value` was read. */
  readAt: number | null
  /** What the last read was refused with. `value` is then from before it. */
  error: unknown
  /** Ask again. An answer still on its way is dropped: it may be from before. */
  reload: () => void
  /** Show what a write answered without waiting for the read that follows it. */
  revise: (change: (value: T) => T) => void
}

/**
 * `question` tells two questions apart, `changedBy` names what makes an answer
 * out of date. `context` null asks nothing.
 */
export function useServerAnswer<T>(
  context: CurrentCollabContext | null,
  question: string,
  changedBy: readonly ChangedEntity[],
  ask: (context: CurrentCollabContext, signal: AbortSignal) => Promise<T>
): ServerAnswer<T> {
  const key = context
    ? JSON.stringify([context.client.baseUrl, context.orgId, context.userId, question])
    : null
  const [answer, setAnswer] = useState<{
    key: string
    read?: { value: T; at: number }
    error?: unknown
  } | null>(null)
  const [revision, setRevision] = useState(0)
  const asking = useRef<AbortController | null>(null)
  const reload = useCallback(() => {
    asking.current?.abort()
    setRevision((value) => value + 1)
  }, [])
  const revise = useCallback(
    (change: (value: T) => T) => {
      reload()
      setAnswer((previous) =>
        previous?.read
          ? { ...previous, read: { ...previous.read, value: change(previous.read.value) } }
          : previous
      )
    },
    [reload]
  )
  useCollabAccessSignal((signals) => {
    if (signals.some((signal) => signal.reason === "gap" || changedBy.includes(signal.entity))) {
      reload()
    }
  }, key !== null)

  const latest = useRef({ context, ask })
  useEffect(() => {
    latest.current = { context, ask }
  })
  useEffect(() => {
    const { context: current, ask } = latest.current
    if (!key || !current) return
    const controller = new AbortController()
    asking.current = controller
    ask(current, controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) setAnswer({ key, read: { value, at: Date.now() } })
      },
      (cause) => {
        if (controller.signal.aborted) return
        // What was read before stays: a failed re-read says nothing about it.
        setAnswer((previous) => ({
          key,
          ...(previous?.key === key ? { read: previous.read } : {}),
          error: cause,
        }))
      }
    )
    return () => controller.abort()
  }, [key, revision])

  const current = answer?.key === key ? answer : null
  return {
    value: current?.read?.value ?? null,
    readAt: current?.read?.at ?? null,
    error: current?.error ?? null,
    reload,
    revise,
  }
}
