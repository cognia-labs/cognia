"use client"

/**
 * Which keys of a workflow's steps exist where the workflow runs, and the
 * site each belongs to. Reads again after this window stores or removes one.
 */

import { useCallback, useEffect, useState } from "react"

import {
  onWorkflowCredentialChange,
  workflowCredentialStatus,
} from "@/lib/workflow/credentials/credential-gateway"

export type WorkflowCredentialStatus =
  | { state: "loading" }
  /** The Host did not answer: whether a key exists is unknown, not "no". */
  | { state: "failed" }
  /** `origins[id]` is set for every key that exists. */
  | { state: "ready"; origins: Record<string, string> }

const LOADING: WorkflowCredentialStatus = { state: "loading" }

export function useWorkflowCredentialStatus(ids: readonly string[]): {
  status: WorkflowCredentialStatus
  refresh: () => void
} {
  const key = [...ids].sort().join(",")
  const [revision, setRevision] = useState(0)
  const [answer, setAnswer] = useState<{ key: string; status: WorkflowCredentialStatus }>()
  const refresh = useCallback(() => setRevision((current) => current + 1), [])

  useEffect(() => onWorkflowCredentialChange(refresh), [refresh])

  useEffect(() => {
    let current = true
    workflowCredentialStatus(key ? key.split(",") : []).then(
      (found) => {
        if (!current) return
        const origins = Object.fromEntries(found.map(({ id, origin }) => [id, origin]))
        setAnswer({ key, status: { state: "ready", origins } })
      },
      () => {
        if (current) setAnswer({ key, status: { state: "failed" } })
      }
    )
    return () => {
      current = false
    }
  }, [key, revision])

  return { status: answer?.key === key ? answer.status : LOADING, refresh }
}
