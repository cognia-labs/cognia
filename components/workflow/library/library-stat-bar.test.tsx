/** @jest-environment jsdom */
import { createRecreatedDbTestFixture } from "@/lib/db/test-fixture"
import { act, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import enMessages from "@/i18n/messages/en.json"
import {
  __resetDbForTesting,
  activateAccountDatabase,
  activeDatabaseName,
  getDb,
} from "@/lib/db/schema"
import {
  __resetAccountContentCipherForTesting,
  AccountContentCipher,
  activateAccountContentCipher,
} from "@/lib/accounts/content-cipher"
import type { VisualWorkflow, WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"
import { LibraryStatBar } from "./library-stat-bar"

jest.setTimeout(30_000)

const SNAPSHOT: VisualWorkflow = {
  id: "wf_bar",
  schemaVersion: 2,
  name: "Bar flow",
  createdAt: 0,
  updatedAt: 0,
  nodes: [],
  edges: [],
  settings: {
    errorPolicy: "stop",
    timeoutMs: 60_000,
    concurrency: 1,
    retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
  },
}

const dbFixture = createRecreatedDbTestFixture()
beforeAll(dbFixture.initialize)
afterAll(dbFixture.dispose)
beforeEach(async () => {
  __resetAccountContentCipherForTesting()
  await dbFixture.restore()
  await getDb().workflowRuns.clear()
  await getDb().workflows.clear()
})

afterAll(() => {
  __resetAccountContentCipherForTesting()
  __resetDbForTesting()
})

const PRODUCTION = {
  id: "prod",
  accountId: "acc_bar",
  workflowId: "wf_bar",
  environment: "production",
  versionId: "v1",
  revision: 1,
  status: "active",
  createdAt: 0,
  updatedAt: 0,
} as const

function finished(id: string, status: "succeeded" | "failed"): WorkflowRunRow {
  const now = Date.now()
  return {
    id,
    workflowId: "wf_bar",
    status,
    triggerKind: "trigger.manual",
    triggerPayload: {},
    startedAt: now - 1000,
    completedAt: now - 500,
    deploymentId: "prod",
    workflowSnapshot: SNAPSHOT,
  }
}

describe("LibraryStatBar", () => {
  it("shows how production does, over a stated number of runs, as runs finish (WF63, WTA-09)", async () => {
    await getDb().workflows.put(SNAPSHOT)
    await getDb().workflowDeployments.put(PRODUCTION)
    await getDb().workflowRuns.bulkPut([
      finished("r1", "succeeded"),
      { ...finished("draft", "failed"), deploymentId: undefined },
    ])

    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <LibraryStatBar />
      </NextIntlClientProvider>
    )

    const card = (label: string) => screen.getByText(label).parentElement!
    await screen.findByText("Production success rate (7d)")
    expect(card("Production success rate (7d)")).toHaveTextContent(/(100%|1)of 1 finished/)
    expect(card("Deployed")).toHaveTextContent("1")
    expect(card("Drafts")).toHaveTextContent("0")
    expect(card("Production failures today")).toHaveTextContent("0")

    await getDb().workflowRuns.put(finished("r2", "failed"))
    await waitFor(() =>
      expect(card("Production success rate (7d)")).toHaveTextContent(/(50%|0\.5)of 2 finished/)
    )
    expect(card("Production failures today")).toHaveTextContent("1")

    // An empty Host database has nothing to show.
    await act(async () => {
      activateAccountDatabase("acc_bar", "host_empty")
      const cipher = await AccountContentCipher.fromRawKey(
        "acc_bar",
        activeDatabaseName(),
        new Uint8Array(32).fill(9)
      )
      activateAccountContentCipher(cipher)
      getDb()
      await getDb().workflowRuns.clear()
      await getDb().workflows.clear()
    })
    await waitFor(() => expect(screen.queryByText("Deployed")).toBeNull())
  })
})
