/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { recordSandboxRunReceipt } from "@/lib/db/sandbox-run-receipts"
import type { SandboxRunReceipt } from "@/lib/sandbox/run-receipt"
import { useLatestSandboxRunReceipt, useSandboxRunReceiptsForRun } from "./use-sandbox-run-receipts"

function receipt(endedAtMs: number): SandboxRunReceipt {
  return {
    provider: "local",
    driver: "docker",
    requestedAtMs: endedAtMs - 1,
    endedAtMs,
    limits: [],
    start: { kind: "new", prepareMs: 1 },
    usage: {
      peakMemoryMib: { source: "unavailable", reason: "no_samples" },
      cpuMs: { source: "unavailable", reason: "no_samples" },
    },
    exit: { reason: "completed" },
    recovery: { files: "workspace_only", agentSession: "agent_protocol", processes: false },
  }
}

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(restoreDb)
afterEach(async () => {
  await getDb().sandboxRunReceipts.clear()
})

describe("sandbox run receipt hooks", () => {
  it("follow an agent's latest receipt as new ones arrive", async () => {
    await recordSandboxRunReceipt({ agentId: "a", runId: "run-1", receipt: receipt(10) })
    const { result } = renderHook(() => useLatestSandboxRunReceipt("a"))
    await waitFor(() => expect(result.current?.endedAt).toBe(10))
    await act(async () => {
      await recordSandboxRunReceipt({ agentId: "a", runId: "run-2", receipt: receipt(20) })
    })
    await waitFor(() => expect(result.current?.runId).toBe("run-2"))
  })

  it("list a run's receipts, and nothing without a run", async () => {
    await recordSandboxRunReceipt({ agentId: "a", runId: "run-1", receipt: receipt(10) })
    await recordSandboxRunReceipt({ agentId: "b", runId: "run-1", receipt: receipt(5) })
    const { result } = renderHook(() => useSandboxRunReceiptsForRun("run-1"))
    await waitFor(() => expect(result.current.map((row) => row.agentId)).toEqual(["b", "a"]))
    const none = renderHook(() => useSandboxRunReceiptsForRun(undefined))
    expect(none.result.current).toEqual([])
    const noAgent = renderHook(() => useLatestSandboxRunReceipt(undefined))
    expect(noAgent.result.current).toBeUndefined()
  })
})
