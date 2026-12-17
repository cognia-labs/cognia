/** @jest-environment jsdom */

import "fake-indexeddb/auto"
import { assertPersonalContextReaders, buildAiSdkInitialConversation } from "./runtime-send"
import { preparePersonalHistory } from "@/lib/execution/personal-visibility"
import { invalidateTranscriptRuntime } from "./revision-events"

jest.mock("@/lib/execution/personal-visibility", () => ({
  preparePersonalHistory: jest.fn(async (_session, messages) => ({
    visibilityDigest: "live",
    messages,
  })),
}))
jest.mock("./revision-events", () => ({ invalidateTranscriptRuntime: jest.fn() }))

it("retires retained history when a paired turn no longer has the same readers", async () => {
  await expect(
    assertPersonalContextReaders("session", { personalContextReadersDigest: "old" }, "run")
  ).rejects.toThrow("personal_history_context_changed")
  expect(preparePersonalHistory).toHaveBeenCalledWith("session", [], { executionRunId: "run" })
  expect(invalidateTranscriptRuntime).toHaveBeenCalledWith("session")
})

it("rebuilds only earlier turns and runs history through the provider gate", async () => {
  const messages = await buildAiSdkInitialConversation(
    [
      { id: "previous", role: "user", parts: [{ type: "text", text: "Call +1 415 555 2671" }] },
      { id: "current", role: "user", parts: [{ type: "text", text: "current" }] },
    ],
    "current"
  )
  expect(messages).toHaveLength(1)
  expect(JSON.stringify(messages)).toContain("Call")
  expect(JSON.stringify(messages)).not.toContain("415 555 2671")
})

it("keeps earlier prose while dropping unfinished tool calls from SDK history", async () => {
  const messages = await buildAiSdkInitialConversation(
    [
      {
        id: "previous",
        role: "assistant",
        parts: [
          { type: "text", text: "Checking" },
          {
            type: "dynamic-tool",
            toolName: "read",
            toolCallId: "unfinished",
            state: "input-available",
            input: {},
          },
        ],
      },
    ],
    null
  )
  expect(JSON.stringify(messages)).toContain("Checking")
  expect(JSON.stringify(messages)).not.toContain("unfinished")
})
