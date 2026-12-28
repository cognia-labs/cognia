/** @jest-environment jsdom */
import type { SessionExecutionContext } from "@cognia/plugin-contract/types/execution-context"

const mockRow: { value: Record<string, unknown> | undefined } = { value: undefined }
jest.mock("@/lib/db/sessions", () => ({
  getSession: async () => mockRow.value,
  updateSession: async (_id: string, patch: object) => {
    mockRow.value = { ...mockRow.value, ...patch }
  },
}))
const mockQueue = { enqueue: jest.fn(), settle: jest.fn(), watch: jest.fn() }
jest.mock("@/lib/db/mobile-outbound-queue", () => ({
  enqueueHostStateIntentIfAvailable: (...args: unknown[]) => mockQueue.enqueue(...args),
  awaitHostStateIntentSettlement: (...args: unknown[]) => mockQueue.settle(...args),
  watchHostStateIntentSettlement: (...args: unknown[]) => mockQueue.watch(...args),
}))
jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: {
    getState: () => ({
      projects: [{ id: "app", roots: [{ id: "r", path: "/repo", isPrimary: true }] }],
    }),
  },
}))

import { chooseSessionEnvironment } from "./session-environment-choice"

const context = { location: "local", projectId: "app", projectRoot: "/repo" }
const tools = { kind: "environment", environmentId: "tools" } as const
const none = { kind: "none" } as const
const chosen = () =>
  (mockRow.value?.executionContext as SessionExecutionContext | undefined)?.environment

beforeEach(() => {
  mockRow.value = { id: "s", projectId: "app", executionContext: { ...context, environment: none } }
  mockQueue.enqueue.mockReset().mockResolvedValue(null)
  mockQueue.settle.mockReset().mockResolvedValue({ outcome: "applied" })
  mockQueue.watch.mockReset()
})

it("is only stored where the conversation is this device's own", async () => {
  await chooseSessionEnvironment("s", tools)
  expect(mockRow.value!.executionContext).toEqual({ ...context, environment: tools })
  expect(mockQueue.settle).not.toHaveBeenCalled()
})

it("gives a conversation without a recorded place its workspace's folder", async () => {
  mockRow.value = { id: "s", projectId: "app" }
  await chooseSessionEnvironment("s", tools)
  expect(mockRow.value!.executionContext).toMatchObject({ ...context, environment: tools })
})

it("refuses a conversation that is not there", async () => {
  mockRow.value = undefined
  await expect(chooseSessionEnvironment("s", tools)).rejects.toThrow("Unknown conversation")
  expect(mockQueue.enqueue).not.toHaveBeenCalled()
})

describe("a conversation a Host holds", () => {
  beforeEach(() => mockQueue.enqueue.mockResolvedValue({ id: "job" }))

  it("tells the Host, and waits for its answer", async () => {
    await chooseSessionEnvironment("s", tools)
    expect(mockQueue.enqueue).toHaveBeenCalledWith({
      sessionId: "s",
      action: { kind: "session.environment", environment: tools },
    })
    expect(mockQueue.settle).toHaveBeenCalledWith("job", { timeoutMs: expect.any(Number) })
    expect(chosen()).toEqual(tools)
  })

  it("puts the earlier choice back when the Host refuses", async () => {
    mockQueue.settle.mockResolvedValue({
      outcome: "rejected",
      code: "host_state_environment_unavailable",
    })
    await expect(chooseSessionEnvironment("s", tools)).rejects.toThrow(
      "host_state_environment_unavailable"
    )
    expect(chosen()).toEqual(none)
  })

  it("keeps the choice while the Host has not answered, and undoes a late refusal", async () => {
    mockQueue.settle.mockResolvedValue({ outcome: "pending" })
    await chooseSessionEnvironment("s", tools)
    expect(chosen()).toEqual(tools)
    const [jobId, late] = mockQueue.watch.mock.calls[0] as [string, (answer: object) => void]
    expect(jobId).toBe("job")
    late({ outcome: "applied" })
    await Promise.resolve()
    expect(chosen()).toEqual(tools)
    late({ outcome: "rejected", code: "x" })
    await new Promise((resolve) => setTimeout(resolve))
    expect(chosen()).toEqual(none)
  })

  it("does not undo what was chosen since", async () => {
    mockQueue.settle.mockResolvedValue({ outcome: "pending" })
    await chooseSessionEnvironment("s", tools)
    await chooseSessionEnvironment("s", { kind: "default" })
    const late = mockQueue.watch.mock.calls[0]![1] as (answer: object) => void
    late({ outcome: "rejected", code: "x" })
    await new Promise((resolve) => setTimeout(resolve))
    expect(chosen()).toBeUndefined()
  })
})
