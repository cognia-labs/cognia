jest.mock("@/lib/execution/personal-visibility", () => ({
  preparePersonalHistory: async (_sessionId: unknown, messages: readonly { id: string }[]) => {
    const { withholdForReaders } =
      await import("@cognia/plugin-contract/types/execution/personal-visibility")
    return withholdForReaders(messages, [])
  },
  preparePersonalDerivedHistory: async (
    _sessionId: unknown,
    messages: readonly { id: string }[],
    source: { sessionId?: string } = {}
  ) => {
    const { withholdForReaders } =
      await import("@cognia/plugin-contract/types/execution/personal-visibility")
    return withholdForReaders(
      source.sessionId === "private-source"
        ? messages.map((m) => ({
            ...m,
            metadata: {
              personalMarks: [{ person: { kind: "local-person" }, source: "read", markedAt: 1 }],
            },
          }))
        : messages,
      []
    )
  },
}))
import { createTwinTarget, hydrateTwinRetrievalSpans } from "./twin"

it("runs through Chat with an ephemeral Twin Character", async () => {
  const runTurn = jest.fn(async () => ({ text: "answer", sessionId: "eval-session" }))
  const target = createTwinTarget(
    { label: "Alice", twinId: "alice", providerId: "anthropic", model: "m" },
    {
      runTurn,
      fetchSpans: async () => [],
      cleanupSession: async () => undefined,
      isToolCapable: () => true,
    }
  )
  await expect(
    target.run({ id: "c1", datasetId: "d", input: "hello" } as never)
  ).resolves.toMatchObject({
    output: "answer",
  })
  expect(runTurn).toHaveBeenCalledWith(
    expect.objectContaining({
      model: "m",
      providerId: "anthropic",
      character: expect.objectContaining({ twinId: "alice" }),
    })
  )
})

it("hydrates redacted Twin chunks for scoring without mutating persisted spans", async () => {
  const span = {
    id: "span",
    traceId: "a".repeat(32),
    spanId: "b".repeat(16),
    startTime: 1,
    operationName: "retrieval" as const,
    providerName: "cognia.twin" as const,
    sessionId: "eval",
    surface: "chat" as const,
    metadata: {
      twinId: "twin-1",
      chunkIds: ["chunk-1"],
      chunkScores: [0.8],
    },
  }
  const hydrated = await hydrateTwinRetrievalSpans([span], "twin-1", async () => [
    { id: "chunk-1", contentRedacted: "safe [EMAIL]" },
  ])
  expect(hydrated[0].metadata?.retrievedChunks).toEqual([
    { id: "chunk-1", text: "safe [EMAIL]", score: 0.8 },
  ])
  expect(span.metadata).not.toHaveProperty("retrievedChunks")
})

it("blocks unredacted PII before the Twin Eval chat path", async () => {
  const runTurn = jest.fn(async () => ({ text: "answer", sessionId: "eval-session" }))
  const target = createTwinTarget(
    { label: "Alice", twinId: "alice", model: "m" },
    {
      runTurn,
      fetchSpans: async () => [],
      isToolCapable: () => true,
    }
  )

  await expect(
    target.run({ id: "c1", datasetId: "d", input: "Email alice@example.com" } as never)
  ).rejects.toThrow("unredacted PII")
  expect(runTurn).not.toHaveBeenCalled()
})

it("uses only the frozen examples and disables live retrieval on holdout cases", async () => {
  const runTurn = jest.fn(async () => ({ text: "answer", sessionId: "eval-session" }))
  const target = createTwinTarget(
    { label: "Alice", twinId: "alice", model: "m" },
    { runTurn, fetchSpans: async () => [], isToolCapable: () => true }
  )
  await target.run({
    id: "x",
    input: "test",
    datasetId: "d",
    split: "holdout",
    metadata: { twinBenchmarkKind: "decision", twinExamples: "example" },
  } as never)
  expect(runTurn).toHaveBeenCalledWith(
    expect.objectContaining({ prompt: expect.stringContaining("example") })
  )
  expect(runTurn).toHaveBeenCalledWith(
    expect.objectContaining({
      character: expect.not.objectContaining({ twinId: expect.anything() }),
    })
  )
})
