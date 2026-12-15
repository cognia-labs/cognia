import { test } from "node:test"
import assert from "node:assert/strict"
import { appendRuntimeMeter, createRuntimeMeter } from "./runtime-meter.ts"
import { createVerificationBudget } from "./verification-budget.ts"

test("project one transient meter on the last user, do not mutate user content or move the cache breakpoint to the meter", () => {
  const prompt = [
    {
      role: "user",
      content: [{ type: "text", text: "original" }],
      providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
    },
  ]
  const before = structuredClone(prompt)
  const projected = appendRuntimeMeter(prompt, "[meter] 1")
  assert.equal(projected.length, 1)
  assert.deepEqual(prompt, before)
  assert.deepEqual(projected[0]?.content, [
    { ...before[0]?.content[0], providerOptions: before[0]?.providerOptions },
    { type: "text", text: "[meter] 1" },
  ])
  assert.equal(appendRuntimeMeter([{ role: "tool", content: [] }], "[meter] 2").length, 2)
})
test("count only uncached input at full price, hide missing prices, count each request once, and include factual allowance", () => {
  const meter = createRuntimeMeter()
  const budget = createVerificationBudget()
  budget.reset({ startedAtEpochMs: Date.now(), deadlineEpochMs: Date.now() + 60000 })
  const options = {
    enabled: true,
    contextWindow: 1000,
    pricingPerToken: {
      inputUsd: 0.01,
      cachedInputUsd: 0.001,
      cacheWriteUsd: 0.02,
      outputUsd: 0.01,
    },
  }
  meter.start(options, 1, 0)
  assert.doesNotMatch(meter.line(100, budget, 200), /\$|Use verification/)
  meter.observe({ input: 100, read: 50, write: 10, output: 20 })
  const line = meter.line(300, budget, 1000)
  assert.match(line, /\$0.8500/)
  assert.match(line, /30%/)
  assert.match(line, /allowance/)
  meter.observe(undefined)
  assert.match(meter.line(100, budget, 2000), /step 3/)
  assert.doesNotMatch(meter.line(100, budget, 2000), /\$/)
  meter.start({ enabled: true }, 2, 0)
  meter.observe({ input: 100, read: 50, write: 0, output: 20 })
  assert.doesNotMatch(meter.line(100, budget, 2000), /\$/)
})

test("runtime options fail closed and tier pricing uses the inclusive input count", async () => {
  const { validateRuntimeOptions } = await import("./runtime-meter.ts")
  for (const bashMaxTimeoutMs of [999, 86400001, NaN, Infinity, 3000.1])
    assert.throws(() => validateRuntimeOptions({ bashMaxTimeoutMs }))
  for (const bashMaxTimeoutMs of [1000, 86400000])
    assert.doesNotThrow(() => validateRuntimeOptions({ bashMaxTimeoutMs }))
  assert.throws(() =>
    validateRuntimeOptions({
      runtimeMeter: { enabled: true, pricingPerToken: { inputUsd: 1, outputUsd: -1 } },
    })
  )
  const meter = createRuntimeMeter()
  meter.start(
    {
      enabled: true,
      pricingPerToken: {
        inputUsd: 0.01,
        outputUsd: 0.01,
        longContextAbove: 100,
        long: { inputUsd: 0.02, outputUsd: 0.03, cachedInputUsd: 0.001 },
      },
    },
    1,
    0
  )
  meter.observe({ input: 150, output: 1, read: 100, write: 0 })
  const line = meter.line(150, createVerificationBudget(), 2000)
  assert.match(line, /\$1.1300/)
})

test("enhanced verification guidance shares the same user tail with meter facts exactly once", () => {
  const meter = createRuntimeMeter()
  const budget = createVerificationBudget()
  const now = Date.now()
  budget.reset({ startedAtEpochMs: now, deadlineEpochMs: now + 60000 })
  meter.start({ enabled: true, factsOnly: false }, 1, now)
  const line = meter.line(100, budget, now)
  assert.match(line, /Use verification_batch/)
  assert.equal(line.split("allowance").length, 2)
  assert.equal(line.split("[meter]").length, 2)
  meter.start({ enabled: false, factsOnly: true }, 2, now)
  assert.doesNotMatch(
    meter.line(100, budget, now),
    /Use verification_batch|context|input|\[meter\]/
  )
})
