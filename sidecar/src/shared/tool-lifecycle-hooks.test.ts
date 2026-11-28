import { test } from "node:test"
import assert from "node:assert/strict"
import { attachPreToolContext, composeToolOutputReview } from "./tool-lifecycle-hooks.ts"

type PostCall = {
  toolName: string
  toolUseId?: string
  input: unknown
  output: unknown
  isError: boolean
}

function hooks(
  events: string[],
  post: (call: PostCall) => Record<string, unknown> | Promise<never>
) {
  const calls: PostCall[] = []
  return {
    calls,
    value: {
      has: (event: string) => events.includes(event),
      postToolUse: async (call: PostCall) => {
        calls.push(call)
        return post(call)
      },
    },
  }
}

test("is absent when neither the plugin review nor any tool hook applies", () => {
  assert.equal(composeToolOutputReview(undefined, null), undefined)
  assert.equal(composeToolOutputReview(undefined, hooks(["Stop"], () => ({})).value), undefined)
})

test("the plugin review runs first and the PostToolUse hook sees its output and the call's input", async () => {
  const post = hooks(["PostToolUse"], () => ({
    updatedOutput: "final",
    feedback: "Hook feedback: ok",
  }))
  const review = composeToolOutputReview(
    async (_name, _id, output) => `${String(output)} (reviewed)`,
    post.value
  )!
  const input = { file_path: "a.ts" }
  const out = await review("mcp__cognia-tools__edit", "call-1", "edited", false, input)
  assert.equal(out, "final\n\nHook feedback: ok")
  assert.deepEqual(post.calls, [
    {
      toolName: "mcp__cognia-tools__edit",
      toolUseId: "call-1",
      input,
      output: "edited (reviewed)",
      isError: false,
    },
  ])
})

test("PreToolUse context held for the call joins its result, ahead of post-tool feedback", async () => {
  const review = composeToolOutputReview(
    undefined,
    hooks(["PreToolUse", "PostToolUse"], () => ({ feedback: "after" })).value
  )!
  const input = { pattern: "x" }
  attachPreToolContext(input, "before")
  assert.equal(
    await review("mcp__cognia-tools__grep", "c", "3 matches", false, input),
    "3 matches\n\nbefore\n\nafter"
  )
  // Consumed with the result it belonged to.
  assert.equal(
    await review("mcp__cognia-tools__grep", "c", "3 matches", false, input),
    "3 matches\n\nafter"
  )
})

test("a failing plugin review or hook never costs the model its result", async () => {
  const logs: string[] = []
  const review = composeToolOutputReview(
    async () => {
      throw new Error("review crashed")
    },
    hooks(["PostToolUseFailure"], () => Promise.reject(new Error("hook crashed"))).value,
    (_level, message) => logs.push(message)
  )!
  assert.equal(await review("mcp__x__y", undefined, "boom", true, {}), "boom")
  assert.match(logs[0]!, /hook crashed/)
})

test("MCP content blocks keep their shape when feedback is added", async () => {
  const review = composeToolOutputReview(
    undefined,
    hooks(["PostToolUse"], () => ({ feedback: "note" })).value
  )!
  assert.deepEqual(
    await review("mcp__github__list", "c", { content: [{ type: "text", text: "a" }] }, false, {}),
    {
      content: [
        { type: "text", text: "a" },
        { type: "text", text: "note" },
      ],
    }
  )
})
