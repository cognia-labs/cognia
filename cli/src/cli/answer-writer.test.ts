import type { CaptureStreamEvent } from "@/lib/ai/agent/execution/capture-types"

import { createAnswerWriter } from "./answer-writer"

function answer(deltas: string[], final: string | undefined): string {
  let text = ""
  const writer = createAnswerWriter({
    write: (chunk) => {
      text += chunk
    },
    error: () => undefined,
    json: () => undefined,
  })
  for (const delta of deltas) writer.onEvent({ type: "text-delta", delta } as CaptureStreamEvent)
  writer.finish(final)
  return text
}

describe("createAnswerWriter", () => {
  it.each([
    ["deltas only", ["con", "tinued"], undefined],
    ["final text only", [], "continued"],
    ["both", ["con", "tinued"], "continued"],
  ])("prints the answer once: %s", (_name, deltas, final) => {
    expect(answer(deltas, final)).toBe("continued\n")
  })
})
