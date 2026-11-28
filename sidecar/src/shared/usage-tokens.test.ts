import { test } from "node:test"
import assert from "node:assert/strict"

import { usageTokens } from "./usage-tokens.ts"

test("counts input, output and cache tokens in either SDK's spelling", () => {
  assert.equal(
    usageTokens({
      input_tokens: 10,
      output_tokens: 5,
      cache_read_input_tokens: 3,
      cache_creation_input_tokens: 2,
    }),
    20
  )
  assert.equal(usageTokens({ inputTokens: 7, outputTokens: 1 }), 8)
  assert.equal(usageTokens({}), 0)
})
