import type { AgentTraceSpan } from "./types"
import { accountingContributions, accountingSpans, isAccountingProjection } from "./accounting"

const usage = (inputTokens: number) => ({
  inputTokens,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
})
const span = (spanId: string, extra: Partial<AgentTraceSpan> = {}): AgentTraceSpan => ({
  id: spanId,
  spanId,
  traceId: "trace",
  startTime: 0,
  operationName: "invoke_agent",
  providerName: "openai",
  sessionId: "s",
  surface: "chat",
  ...extra,
})
const totals = (spans: AgentTraceSpan[]) =>
  accountingContributions(spans).reduce(
    (sum, row) => ({
      cost: sum.cost + (row.costUsdEstimate ?? 0),
      input: sum.input + (row.usage?.inputTokens ?? 0),
    }),
    { cost: 0, input: 0 }
  )

it("counts one measurement for an explicit mirror, with independent metric fallback", () => {
  const root = span("root", { usage: usage(100), costUsdEstimate: 0.01 })
  const mirror = span("mirror", {
    parentSpanId: "root",
    operationName: "chat",
    usage: usage(100),
    costUsdEstimate: 0.01,
    metadata: { accountingParentSpanId: "root" },
  })
  expect(totals([root, mirror])).toEqual({ cost: 0.01, input: 100 })
  expect(totals([{ ...root, costUsdEstimate: undefined }, mirror])).toEqual({
    cost: 0.01,
    input: 100,
  })
  expect(totals([mirror])).toEqual({ cost: 0.01, input: 100 })
})

it("keeps full inclusive totals when only a partial child is present", () => {
  expect(
    totals([
      span("root", {
        usage: usage(100),
        costUsdEstimate: 1,
        metadata: { accountingScope: "aggregate" },
      }),
      span("child", { parentSpanId: "root", usage: usage(30), costUsdEstimate: 0.3 }),
    ])
  ).toEqual({ cost: 1, input: 100 })
})

it("preserves unrelated charges, legacy roots and trace boundaries", () => {
  const root = span("root", { usage: usage(100), costUsdEstimate: 1 })
  const independent = span("embed", {
    parentSpanId: "root",
    operationName: "embeddings",
    costUsdEstimate: 0.2,
  })
  const otherTrace = span("mirror", {
    traceId: "other",
    costUsdEstimate: 0.4,
    metadata: { accountingParentSpanId: "root" },
  })
  expect(totals([root, independent, otherTrace, root])).toEqual({ cost: 1.6, input: 100 })
})

it("handles cyclic and orphan parents without losing independent metrics", () => {
  expect(
    totals([
      span("a", { parentSpanId: "b", costUsdEstimate: 1 }),
      span("b", { parentSpanId: "a", costUsdEstimate: 2 }),
    ])
  ).toEqual({ cost: 3, input: 0 })
})

it("retains partial inclusive lower bounds independently for usage and cost", () => {
  const parent = span("p", {
    usage: usage(100),
    costUsdEstimate: 1,
    metadata: { accountingScope: "aggregate", usageKnown: false, costKnown: false },
  })
  const child = span("c", { parentSpanId: "p", usage: usage(30), costUsdEstimate: 0.3 })
  expect(totals([parent, child])).toEqual({ input: 100, cost: 1 })
  expect(totals([parent, { ...child, usage: usage(130), costUsdEstimate: 1.3 }])).toEqual({
    input: 130,
    cost: 1.3,
  })
  expect(
    totals([
      { ...parent, metadata: { accountingScope: "aggregate", usageKnown: true, costKnown: false } },
      child,
    ])
  ).toEqual({ input: 100, cost: 1 })
})

it("collapses sibling mirrors before folding partial ownership but retains missing-owner bills", () => {
  const parent = span("p", {
    usage: usage(10),
    costUsdEstimate: 0.1,
    metadata: { usageKnown: false, costKnown: false },
  })
  const mirror = (id: string) =>
    span(id, { usage: usage(30), costUsdEstimate: 0.3, metadata: { accountingParentSpanId: "p" } })
  expect(totals([parent, mirror("a"), mirror("b")])).toEqual({ input: 30, cost: 0.3 })
  expect(totals([span("p"), mirror("a"), mirror("b")])).toEqual({ input: 30, cost: 0.3 })
  expect(totals([mirror("a"), mirror("b")])).toEqual({ input: 60, cost: 0.6 })
})

it("does not erase cyclic aggregate/mirror bills or unrelated squad roots", () => {
  for (const extra of [{ accountingScope: "aggregate" }, { role: "squad-run" }] as const) {
    expect(
      totals([
        span("a", { parentSpanId: "b", costUsdEstimate: 1, metadata: extra }),
        span("b", { parentSpanId: "a", costUsdEstimate: 2, metadata: extra }),
      ]).cost
    ).toBe(3)
  }
  expect(
    totals([
      span("a", { costUsdEstimate: 1, metadata: { accountingParentSpanId: "b" } }),
      span("b", { costUsdEstimate: 2, metadata: { accountingParentSpanId: "a" } }),
    ]).cost
  ).toBe(3)
  expect(
    totals([
      span("a", { costUsdEstimate: 1, metadata: { role: "squad-run" } }),
      span("b", { costUsdEstimate: 2, metadata: { role: "squad-run" } }),
    ]).cost
  ).toBe(3)
})

// Audit A10: a projection is only correct over the set it was computed from.
// Re-attributing a subset of projections — the spans a filter kept — counted a
// mirror whose owner was cut away, and subtracted a partial aggregate's
// children a second time.
describe("accountingSpans is idempotent over its own projections", () => {
  const root = span("root", { usage: usage(100), costUsdEstimate: 0.5 })
  const mirror = span("mirror", {
    parentSpanId: "root",
    operationName: "chat",
    usage: usage(100),
    costUsdEstimate: 0.5,
    metadata: { accountingParentSpanId: "root" },
  })
  const cost = (spans: AgentTraceSpan[]) =>
    spans.reduce((sum, row) => sum + (row.costUsdEstimate ?? 0), 0)

  it("keeps a projected mirror at zero once its owner is filtered away", () => {
    const projected = accountingSpans([root, mirror])
    expect(projected.every(isAccountingProjection)).toBe(true)
    const mirrorOnly = projected.filter((row) => row.spanId === "mirror")
    expect(cost(accountingSpans(mirrorOnly))).toBe(0)
    // Raw, the same subset is an unowned measurement and counts in full.
    expect(cost(accountingSpans([mirror]))).toBe(0.5)
  })

  it("passes a partial aggregate's residual through instead of subtracting again", () => {
    const aggregate = span("agg", {
      costUsdEstimate: 3,
      metadata: { role: "squad-run", costKnown: false },
    })
    const child = span("child", { parentSpanId: "agg", costUsdEstimate: 1 })
    const once = accountingSpans([aggregate, child])
    const twice = accountingSpans(once)
    expect(twice.map((row) => row.costUsdEstimate)).toEqual(once.map((row) => row.costUsdEstimate))
    expect(cost(twice)).toBe(cost(once))
  })

  it("still folds raw duplicates of one span into one row, in first-seen order", () => {
    const projected = accountingSpans([root, mirror, { ...root }])
    expect(projected.map((row) => row.spanId)).toEqual(["root", "mirror"])
  })
})

// F05: each model call of an AI SDK turn is a `chat` child of the turn root,
// which already reports the whole turn's usage. Counted beside the root, every
// token of the turn was counted twice.
describe("component spans are parts of their parent's measurement", () => {
  const tokens = (rows: ReturnType<typeof accountingContributions>) =>
    rows.reduce(
      (sum, row) => ({
        input: sum.input + (row.usage?.inputTokens ?? 0),
        output: sum.output + (row.usage?.outputTokens ?? 0),
        cacheRead: sum.cacheRead + (row.usage?.cacheReadTokens ?? 0),
      }),
      { input: 0, output: 0, cacheRead: 0 }
    )
  const step = (id: string, input: number, output: number, cacheRead: number) =>
    span(id, {
      parentSpanId: "root",
      operationName: "chat",
      usage: {
        inputTokens: input,
        outputTokens: output,
        cacheReadTokens: cacheRead,
        cacheCreationTokens: 0,
      },
      metadata: { accountingScope: "component" },
    })
  const turn = {
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 900,
    cacheCreationTokens: 0,
  }
  const root = span("root", { usage: turn, costUsdEstimate: 0.02 })
  const steps = [step("s1", 60, 30, 400), step("s2", 40, 20, 500)]

  it("counts the turn's usage once when the root and its model calls are both present", () => {
    expect(tokens(accountingContributions([root, ...steps]))).toEqual({
      input: 100,
      output: 50,
      cacheRead: 900,
    })
    expect(totals([root, ...steps]).cost).toBe(0.02)
    // The raw values of each call stay inspectable; only the projection clears.
    const projected = accountingSpans([root, ...steps])
    expect(projected.find((row) => row.spanId === "s1")?.usage).toBeUndefined()
    expect(steps[0].usage?.inputTokens).toBe(60)
    const rows = accountingContributions([root, ...steps])
    expect(rows.find((row) => row.span.spanId === "s1")?.usageKnown).toBe(true)
  })

  it("counts the model calls when the root reported nothing", () => {
    expect(tokens(accountingContributions([span("root"), ...steps]))).toEqual({
      input: 100,
      output: 50,
      cacheRead: 900,
    })
  })

  it("keeps only what a partial root measured beyond its calls", () => {
    const partial = span("root", {
      usage: { ...turn, inputTokens: 150 },
      metadata: { usageKnown: false },
    })
    expect(tokens(accountingContributions([partial, ...steps])).input).toBe(150)
  })

  it("folds through the root's provider mirror and leaves sibling charges alone", () => {
    const mirror = span("provider", {
      parentSpanId: "root",
      operationName: "chat",
      usage: turn,
      costUsdEstimate: 0.02,
      metadata: { accountingParentSpanId: "root" },
    })
    const embed = span("embed", {
      parentSpanId: "root",
      operationName: "embeddings",
      usage: usage(7),
      costUsdEstimate: 0.001,
    })
    expect(tokens(accountingContributions([root, mirror, ...steps, embed])).input).toBe(107)
    expect(totals([root, mirror, ...steps, embed]).cost).toBeCloseTo(0.021)
  })

  it("nests under an aggregate above the root without being counted again", () => {
    const run = span("run", { usage: usage(500), metadata: { role: "squad-run" } })
    const child = { ...root, parentSpanId: "run" }
    expect(tokens(accountingContributions([run, child, ...steps])).input).toBe(500)
  })
})
