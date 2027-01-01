"use client"

/**
 * The comments of one shared issue, read straight from the collaboration
 * server: they are in no mirror, and a comment leaves the issue row as it was.
 *
 * While the change feed is connected it names the issue a comment landed on, so
 * another issue's change costs nothing here. Without the feed the only news is
 * that the issues were pulled again.
 */

import { useCallback, useEffect, useState } from "react"

import type { IssueEvent } from "@cognia/plugin-contract/types/issues/index"
import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { subscribeCollabIssueCommentSignals } from "@/lib/collab/feed"
import {
  getCollabRefreshState,
  isCollabFeedLive,
  subscribeCollabRefreshState,
} from "@/lib/collab/refresh-scheduler"
import { resolveCurrentCollabContext } from "@/lib/collab/runtime-client"

const NO_COMMENTS: IssueEvent[] = []

export function useSharedIssueComments(
  issueId: string | null | undefined,
  orgId: string | null | undefined
): { comments: IssueEvent[]; reload: () => void } {
  const [read, setRead] = useState<{ orgId: string; issueId: string; events: IssueEvent[] }>()
  const [revision, setRevision] = useState(0)
  const reload = useCallback(() => setRevision((value) => value + 1), [])

  useEffect(() => {
    if (!issueId || !orgId) return
    let current = true
    // What was read last stays on screen while the server is unreachable; the
    // next pull that succeeds is the news that it can be asked again.
    let failed = false
    async function load(issueId: string, orgId: string) {
      const context = await resolveCurrentCollabContext()
      if (!current || context?.orgId !== orgId) return
      const rows = await context.client.listEvents(orgId, issueId)
      if (!current) return
      const events: IssueEvent[] = []
      for (const { id, kind, ts, actor, payload } of rows) {
        if (
          kind !== "commented" ||
          !payload ||
          typeof payload !== "object" ||
          !("body" in payload) ||
          typeof payload.body !== "string"
        )
          continue
        events.push({
          id,
          issueId,
          kind,
          ts,
          payload: { kind, commentId: id, body: payload.body, by: actor },
        })
      }
      setRead({ orgId, issueId, events: events.sort((a, b) => b.ts - a.ts) })
    }
    void load(issueId, orgId).catch(() => {
      failed = true
    })

    const account = getActiveAccountId()
    const lastPull = () => getCollabRefreshState(account, { orgId, leg: "issues" }).successSequence
    let seen = lastPull()
    const stopPulls = subscribeCollabRefreshState(() => {
      const pull = lastPull()
      if (pull === seen) return
      seen = pull
      if (failed || !isCollabFeedLive(account)) reload()
    })
    const stopSignals = subscribeCollabIssueCommentSignals(account, (signal) => {
      if (signal.reason === "gap" || signal.issueId === issueId) reload()
    })
    return () => {
      current = false
      stopPulls()
      stopSignals()
    }
  }, [issueId, orgId, revision, reload])

  return {
    comments: read && read.issueId === issueId && read.orgId === orgId ? read.events : NO_COMMENTS,
    reload,
  }
}
