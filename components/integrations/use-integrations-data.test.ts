/** @jest-environment jsdom */

import { act, renderHook, waitFor } from "@testing-library/react"
import type { IntegrationActionJob } from "@cognia/plugin-contract/types/plugin/plugin-integration"
import {
  appendIntegrationAudit,
  createIntegrationAccount,
  updateIntegrationActionJob,
} from "@/lib/db/integrations"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { useIntegrationsData } from "./use-integrations-data"

function job(index: number, status: IntegrationActionJob["status"]): IntegrationActionJob {
  const at = new Date(Date.UTC(2026, 7, 1, 0, index)).toISOString()
  return {
    id: `${status}-${index}`,
    pluginId: "example",
    integrationId: "example",
    accountId: "account",
    actionId: "write",
    input: {},
    status,
    risk: "write",
    source: "manual",
    attempts: 0,
    maxAttempts: 1,
    createdAt: at,
    updatedAt: at,
  }
}

describe("useIntegrationsData", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(restoreDb)

  it("pages through each list of jobs by itself, and counts all of them", async () => {
    await getDb().integrationActionJobs.bulkAdd(
      (["awaiting_approval", "queued", "succeeded"] as const).flatMap((status) =>
        Array.from({ length: 25 }, (_unused, index) => job(index, status))
      )
    )
    const { result } = renderHook(() => useIntegrationsData())
    const shown = () =>
      [result.current.waitingJobs, result.current.jobsUnderway, result.current.finishedJobs].map(
        ({ rows }) => rows.length
      )
    await waitFor(() => expect(shown()).toEqual([20, 20, 20]))
    expect(result.current.waitingJobs.rows[0].id).toBe("awaiting_approval-24")
    expect(result.current.waitingJobs.total).toBe(25)

    act(() => result.current.waitingJobs.showMore?.())
    await waitFor(() => expect(shown()).toEqual([25, 20, 20]))
    expect(result.current.waitingJobs.showMore).toBeUndefined()
    expect(result.current.finishedJobs.showMore).toBeDefined()
  })

  it("re-reads only the jobs when a job changes", async () => {
    await createIntegrationAccount("example", {
      integrationId: "example",
      providerId: "example-oauth",
      authSessionId: "opaque",
      remoteAccountId: "acct",
      label: "Example",
    })
    await appendIntegrationAudit({
      pluginId: "example",
      integrationId: "example",
      kind: "event.issue.updated",
      outcome: "succeeded",
    })
    await getDb().integrationActionJobs.add(job(0, "queued"))
    const { result } = renderHook(() => useIntegrationsData())
    await waitFor(() => {
      expect(result.current.accounts).toHaveLength(1)
      expect(result.current.audit).toHaveLength(1)
      expect(result.current.jobsUnderway.rows).toHaveLength(1)
    })
    const { accounts, audit } = result.current

    await act(async () => {
      await updateIntegrationActionJob("queued-0", { status: "running" })
    })
    await waitFor(() => expect(result.current.jobsUnderway.rows[0].status).toBe("running"))
    expect(result.current.accounts).toBe(accounts)
    expect(result.current.audit).toBe(audit)
  })

  it("knows an empty page from one that has only history left", async () => {
    const { result } = renderHook(() => useIntegrationsData())
    expect(result.current.nothingRecorded).toBe(false)
    await waitFor(() => expect(result.current.nothingRecorded).toBe(true))
    await act(async () => {
      await getDb().integrationActionJobs.add(job(0, "succeeded"))
    })
    await waitFor(() => expect(result.current.nothingRecorded).toBe(false))
  })
})
