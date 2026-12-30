"use client"

import { useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import {
  hasIntegrationHistory,
  listFinishedIntegrationActionJobs,
  listIntegrationAudit,
  listOpenIntegrationActionJobs,
} from "@/lib/db/integrations"
import { getDb } from "@/lib/db/schema"

const FINISHED_JOBS_PAGE = 20

/**
 * What the integrations page shows, one live query per list, so a change to one
 * job re-reads the jobs and nothing else. Jobs and audit entries keep growing:
 * the page reads the open jobs, a page of finished ones and the latest audit
 * entries, never a whole table.
 */
export function useIntegrationsData() {
  const accounts = useLiveQuery(() => getDb().integrationAccounts.toArray(), [])
  const subscriptions = useLiveQuery(() => getDb().integrationSubscriptions.toArray(), [])
  const openJobs = useLiveQuery(() => listOpenIntegrationActionJobs(), [])
  const [finishedLimit, setFinishedLimit] = useState(FINISHED_JOBS_PAGE)
  const finished = useLiveQuery(
    () => listFinishedIntegrationActionJobs(finishedLimit),
    [finishedLimit]
  )
  const audit = useLiveQuery(() => listIntegrationAudit(), [])
  const hasHistory = useLiveQuery(() => hasIntegrationHistory(), [])
  return {
    /** Undefined until they are read, so nobody is told they have none. */
    accounts,
    subscriptions: subscriptions ?? [],
    openJobs: openJobs ?? [],
    finishedJobs: finished?.rows ?? [],
    showMoreFinishedJobs: finished?.more
      ? () => setFinishedLimit((limit) => limit + FINISHED_JOBS_PAGE)
      : undefined,
    audit: audit ?? [],
    /** Known to hold no account, subscription, job, event or audit entry. */
    nothingRecorded: accounts?.length === 0 && subscriptions?.length === 0 && hasHistory === false,
  }
}
