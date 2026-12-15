/** @jest-environment node */
import { batchRow, resultRow } from "./batch-ledger"
import type { BatchesCreateInput } from "./batches"

const input = { endpoint: "models/test-model" } as BatchesCreateInput
it("uses the per-row deployment for Anthropic and the job deployment for Gemini and Mistral", () => {
  expect(
    batchRow(
      JSON.stringify({ custom_id: "a", params: { model: "claude", max_tokens: 53 } }),
      input,
      "anthropic"
    )
  ).toEqual({ id: "a", model: "claude", limit: 53 })
  expect(
    batchRow(
      JSON.stringify({ key: "g", request: { generationConfig: { maxOutputTokens: 14 } } }),
      input,
      "google"
    )
  ).toEqual({ id: "g", model: "test-model", limit: 14 })
  expect(
    batchRow(
      JSON.stringify({ custom_id: "a", body: { messages: [] } }),
      { ...input, extra: { model: "small" } },
      "mistral"
    ).model
  ).toBe("small")
  expect(() => batchRow("{}", input, "anthropic")).toThrow("unique key")
  expect(() => batchRow("{", input, "anthropic")).toThrow("JSONL")
})
it("reads provider results by key and leaves incomplete rows pending", () => {
  expect(
    resultRow(
      JSON.stringify({
        custom_id: "c",
        result: { type: "succeeded", message: { usage: { input_tokens: 1, output_tokens: 2 } } },
      })
    )
  ).toEqual({ id: "c", failed: false, usage: { inputTokens: 1, outputTokens: 2 } })
  expect(
    resultRow(
      JSON.stringify({
        key: "g",
        response: { usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 2 } },
      })
    )
  ).toEqual({ id: "g", failed: false, usage: { inputTokens: 7, outputTokens: 2 } })
  expect(resultRow(JSON.stringify({ custom_id: "e", error: { code: "failed" } }))).toEqual({
    id: "e",
    failed: true,
    usage: null,
  })
  expect(resultRow('{"custom_id":"pending","response":{}}')).toBeUndefined()
  expect(resultRow("truncated")).toBeUndefined()
})

it("distinguishes expired work from a row without an answer", () => {
  expect(resultRow('{"custom_id":"a","result":{"type":"expired"}}')).toEqual({
    id: "a",
    failed: true,
    cancelled: true,
    usage: { inputTokens: 0, outputTokens: 0 },
  })
  expect(
    resultRow('{"custom_id":"a","response":{"body":{"usage":{"prompt_tokens":7}}}}')
  ).toBeUndefined()
})
