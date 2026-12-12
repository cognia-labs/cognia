/** @jest-environment jsdom */
import { setupDbTestFixture } from "./test-fixture"
import { getDb } from "@/lib/db/schema"
import {
  latestSandboxRunReceipt,
  listSandboxRunReceiptsForRun,
  recordSandboxRunReceipt,
  SANDBOX_RUN_RECEIPT_CAP,
} from "@/lib/db/sandbox-run-receipts"
import type { SandboxRunReceipt } from "@/lib/sandbox/run-receipt"

function receipt(endedAtMs: number, requestedAtMs = endedAtMs - 10): SandboxRunReceipt {
  return {
    provider: "local",
    driver: "docker",
    requestedAtMs,
    endedAtMs,
    limits: [],
    start: { kind: "new", prepareMs: 5 },
    usage: {
      peakMemoryMib: { source: "unavailable", reason: "no_samples" },
      cpuMs: { source: "unavailable", reason: "no_samples" },
    },
    exit: { reason: "completed", code: 0 },
    recovery: { files: "workspace_only", agentSession: "agent_protocol", processes: false },
  }
}

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(restoreDb)
afterEach(async () => {
  await getDb().sandboxRunReceipts.clear()
})

describe("sandbox run receipts", () => {
  test("an agent's latest and a run's receipts read back in order", async () => {
    await recordSandboxRunReceipt({ agentId: "a", runId: "run-1", receipt: receipt(100) }, 1)
    await recordSandboxRunReceipt({ agentId: "a", runId: "run-2", receipt: receipt(300) }, 2)
    await recordSandboxRunReceipt({ agentId: "a", runId: "run-1", receipt: receipt(200) }, 3)
    await recordSandboxRunReceipt({ agentId: "b", receipt: receipt(400) }, 4)

    expect((await latestSandboxRunReceipt("a"))?.endedAt).toBe(300)
    expect((await latestSandboxRunReceipt("b"))?.runId).toBeUndefined()
    expect(await latestSandboxRunReceipt("c")).toBeUndefined()
    expect((await listSandboxRunReceiptsForRun("run-1")).map((row) => row.endedAt)).toEqual([
      100, 200,
    ])
    expect(await listSandboxRunReceiptsForRun("run-3")).toEqual([])
  })

  test("the same run's receipt delivered twice is one row", async () => {
    await recordSandboxRunReceipt({ agentId: "a", runId: "run-1", receipt: receipt(100) }, 1)
    const again = await recordSandboxRunReceipt(
      { agentId: "a", runId: "run-1", receipt: receipt(100) },
      2
    )
    expect(again.id).toBe("a:90:100")
    expect(await getDb().sandboxRunReceipts.count()).toBe(1)
    expect((await latestSandboxRunReceipt("a"))?.receivedAt).toBe(2)
  })

  test("the oldest receipts go once the cap is reached", async () => {
    const rows = Array.from({ length: SANDBOX_RUN_RECEIPT_CAP }, (_, index) => ({
      id: `old:${index}`,
      agentId: "old",
      endedAt: index + 1,
      receivedAt: 0,
      receipt: receipt(index + 1),
    }))
    await getDb().sandboxRunReceipts.bulkPut(rows)
    await recordSandboxRunReceipt({ agentId: "new", receipt: receipt(1_000_000) })
    expect(await getDb().sandboxRunReceipts.count()).toBe(SANDBOX_RUN_RECEIPT_CAP)
    expect(await getDb().sandboxRunReceipts.get("old:0")).toBeUndefined()
    expect(await getDb().sandboxRunReceipts.get("old:1")).toBeDefined()
    expect((await latestSandboxRunReceipt("new"))?.endedAt).toBe(1_000_000)
  })
})
