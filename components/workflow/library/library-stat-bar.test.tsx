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
import { __resetLibraryStatsCacheForTesting } from "@/lib/db/workflow-stats"
import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"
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
  __resetLibraryStatsCacheForTesting()
  __resetAccountContentCipherForTesting()
  await dbFixture.restore()
  await getDb().workflowRuns.clear()
  await getDb().workflows.clear()
})

afterAll(() => {
  __resetLibraryStatsCacheForTesting()
  __resetAccountContentCipherForTesting()
  __resetDbForTesting()
})

describe("LibraryStatBar", () => {
  it("reactively updates displayed stats when new runs finish (WTA-09, WT-04)", async () => {
    const now = Date.now()
    await getDb().workflowRuns.bulkPut([
      {
        id: "r1",
        workflowId: "wf_bar",
        status: "succeeded",
        triggerKind: "trigger.manual",
        triggerPayload: {},
        startedAt: now - 1000,
        completedAt: now - 500,
        workflowSnapshot: SNAPSHOT,
      },
      {
        id: "r2",
        workflowId: "wf_bar",
        status: "waiting",
        triggerKind: "trigger.manual",
        triggerPayload: {},
        startedAt: now - 400,
        workflowSnapshot: SNAPSHOT,
      },
    ])

    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <LibraryStatBar />
      </NextIntlClientProvider>
    )

    // 1 succeeded + 1 waiting => successRate 1 (100%, waiting excluded from denominator).
    const rateCard = (await screen.findByText("Success rate")).parentElement!
    expect(rateCard).toHaveTextContent(/100%|1$/)

    // Adding a failed run reactively updates the mounted bar to 0.5 / 50%.
    await getDb().workflowRuns.put({
      id: "r3",
      workflowId: "wf_bar",
      status: "failed",
      triggerKind: "trigger.manual",
      triggerPayload: {},
      startedAt: now - 200,
      completedAt: now,
      workflowSnapshot: SNAPSHOT,
    })

    await waitFor(() => expect(rateCard).toHaveTextContent(/50%|0\.5$/))

    // Switching to an empty Host DB while mounted immediately clears Host A's stats (WTA-09).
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
    await waitFor(() => expect(screen.queryByText("Success rate")).toBeNull())
  })
})
