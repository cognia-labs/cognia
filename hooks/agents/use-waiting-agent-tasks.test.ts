/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { act, renderHook, waitFor } from "@testing-library/react"
import { getDb } from "@/lib/db/schema"
import { serializePendingStarts } from "@/lib/scheduler/pending-starts"
import type { AgentTask } from "@/types/agent/agent-task"
import { useWaitingAgentTasks } from "./use-waiting-agent-tasks"

const card = (id: string, status: AgentTask["status"], scheduledTaskId?: string) =>
  ({ id, status, scheduledTaskId }) as AgentTask
const queue = (id: string, waits: boolean) =>
  getDb().scheduledTasks.put({
    id,
    pendingStarts: waits
      ? serializePendingStarts([
          {
            kind: "queued",
            executionId: `run-${id}`,
            triggerSource: "run-now",
            queuedAt: new Date(1),
            expiresAt: new Date(2),
          },
        ])
      : undefined,
  } as never)

afterAll(async () => {
  await getDb().delete()
})

it("names the cards whose start waits, and stops once it left the queue", async () => {
  await queue("s1", true)
  await queue("s2", false)
  await queue("s3", true)
  const tasks = [
    card("a", "pending", "s1"),
    card("b", "failed", "s2"),
    // Its next start waits while it still runs: the card says it runs.
    card("c", "in_progress", "s3"),
    card("d", "pending"),
  ]
  const { result } = renderHook(() => useWaitingAgentTasks(tasks))
  expect([...result.current]).toEqual([])
  await waitFor(() => expect([...result.current]).toEqual(["a"]))
  await act(async () => {
    await queue("s1", false)
  })
  await waitFor(() => expect([...result.current]).toEqual([]))
})
