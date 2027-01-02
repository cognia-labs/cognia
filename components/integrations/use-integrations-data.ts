"use client"

import { useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import {
  hasIntegrationHistory,
  listIntegrationActionJobs,
  listIntegrationAudit,
  type IntegrationJobList,
} from "@/lib/db/integrations"
import { getDb } from "@/lib/db/schema"

const JOBS_PAGE = 20

function useJobs(list: IntegrationJobList) {
  const [limit, setLimit] = useState(JOBS_PAGE)
  const jobs = useLiveQuery(() => listIntegrationActionJobs(list, limit), [list, limit])
  const { rows = [], total = 0 } = jobs ?? {}
  return {
    rows,
    total,
    showMore: total > rows.length ? () => setLimit((current) => current + JOBS_PAGE) : undefined,
  }
}

/**
 * What the integrations page shows, one live query per list, so a change to one
 * job re-reads a page of jobs and nothing else. Jobs and audit entries keep
 * growing: the page reads a page of each job list and the latest audit entries,
 * never a whole table.
 */
export function useIntegrationsData() {
  const accounts = useLiveQuery(() => getDb().integrationAccounts.toArray(), [])
  const subscriptions = useLiveQuery(() => getDb().integrationSubscriptions.toArray(), [])
  const waitingJobs = useJobs("waiting")
  const jobsUnderway = useJobs("underway")
  const finishedJobs = useJobs("finished")
  const audit = useLiveQuery(() => listIntegrationAudit(), [])
  const hasHistory = useLiveQuery(() => hasIntegrationHistory(), [])
  return {
    /** Undefined until they are read, so nobody is told they have none. */
    accounts,
    subscriptions: subscriptions ?? [],
    waitingJobs,
    jobsUnderway,
    finishedJobs,
    audit: audit ?? [],
    /** Known to hold no account, subscription, job, event or audit entry. */
    nothingRecorded: accounts?.length === 0 && subscriptions?.length === 0 && hasHistory === false,
  }
}
