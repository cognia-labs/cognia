import test from "node:test"
import assert from "node:assert/strict"
import { normalizeClaudeResultUsage as book } from "./usage.ts"

function result(session_id: string, n: number) {
  return {
    type: "result",
    session_id,
    uuid: session_id + "-" + n,
    total_cost_usd: n,
    usage: { input_tokens: 1, output_tokens: 4 },
    modelUsage: {
      model: { inputTokens: n, outputTokens: n * 5, contextWindow: 200000, costUSD: n },
    },
  }
}

test("Claude usage prices only the increase across resume and fork, including auxiliary calls", () => {
  assert.equal(book(result("a", 1), {}).total_cost_usd, 1)
  const opts = { resumeSessionId: "a" }
  const second = book(result("a", 3), opts)
  assert.equal(second.total_cost_usd, 2)
  assert.deepEqual(second.modelUsage, {
    model: { inputTokens: 2, outputTokens: 10, costUSD: 2, contextWindow: 200000 },
  })
  assert.deepEqual(second.accounting_usage, { input_tokens: 2, output_tokens: 10 })
  assert.deepEqual(second.usage, { input_tokens: 1, output_tokens: 4 })
  assert.deepEqual(book(result("a", 3), opts), second)
  assert.equal(book(result("b", 4), { forkFromSessionId: "a" }).total_cost_usd, 1)
  assert.equal(book(result("a", 5), opts).total_cost_usd, 2)
})

test("restart, resets, zeroed errors and merged steering have distinct baselines", () => {
  const opts = { resumeSessionId: "cold" }
  assert.equal(book(result("cold", 5), opts).total_cost_usd, undefined)
  book({ ...result("cold", 0), is_error: true }, opts)
  book({ ...result("cold", 6), __cogniaIntermediateSteerResult: true }, opts)
  assert.equal(book(result("cold", 7), opts).total_cost_usd, 2)
  assert.equal(book(result("cold", 1), opts).total_cost_usd, 1)
  assert.equal(
    book(result("cold", 2), { ...opts, execution: { tenantId: "other" } }).total_cost_usd,
    undefined
  )
})

test("gateway estimates never masquerade as direct Claude charges", () => {
  const gateway = book(result("gateway", 2), {
    provider: "custom",
    execution: { route: { kind: "gateway" } },
  })
  assert.equal(gateway.total_cost_usd, undefined)
  assert.deepEqual(gateway.accounting_usage, { input_tokens: 2, output_tokens: 10 })
})
