import type { LlmClient } from "@/lib/ai/llm-client-contract"

import type { HandOverRequest } from "./hand-over"
import { decideHandOver } from "./hand-over-decision"

const tools = ["start_task", "stop_task"].map((name) => ({
  type: "function" as const,
  name,
  description: `Does ${name}.`,
  parameters: { type: "object" as const, properties: { title: { type: "string" as const } } },
}))
const request: HandOverRequest = { conversation: "In the call:\nUser: fix the login", done: [] }

function ask(answer: string, over: Partial<HandOverRequest> = {}) {
  const complete = jest.fn(async (_prompt: string, _options?: unknown) => answer)
  const decision = decideHandOver({
    request: { ...request, ...over },
    tools,
    tasks: "No tasks.",
    client: { complete } as unknown as LlmClient,
  })
  return { decision, complete }
}

it("shows the tools, the tasks and the conversation, and reads which tools to use", async () => {
  const { decision, complete } = ask(
    'Sure:\n```json\n{"calls":[{"tool":"start_task","arguments":{"title":"Login"}}]}\n```'
  )

  await expect(decision).resolves.toEqual({
    calls: [{ tool: "start_task", arguments: { title: "Login" } }],
  })
  const [prompt, options] = complete.mock.calls[0]
  expect(prompt).toContain("- start_task: Does start_task.")
  expect(prompt).toContain('"title"')
  expect(prompt).toContain("# Tasks started from this chat\nNo tasks.")
  expect(prompt).toContain("User: fix the login")
  expect(prompt).not.toContain("# Done for this hand-over")
  expect(options).toMatchObject({ temperature: 0, maxRetries: 0 })
})

it("shows what was done for this hand-over", async () => {
  const { decision, complete } = ask('{"say":" It has started. "}', {
    done: [{ call: { tool: "start_task", arguments: { title: "Login" } }, output: "task 1" }],
  })

  await expect(decision).resolves.toEqual({ say: "It has started." })
  expect(complete.mock.calls[0][0]).toContain('start_task {"title":"Login"} gave task 1')
})

it("takes no tools for nothing to do, and a tool without arguments", async () => {
  await expect(ask('{"calls":[]}').decision).resolves.toEqual({ calls: [] })
  await expect(ask('{"calls":[],"say":"Which one?"}').decision).resolves.toEqual({
    say: "Which one?",
  })
  await expect(ask('{"calls":[{"tool":"stop_task"}]}').decision).resolves.toEqual({
    calls: [{ tool: "stop_task", arguments: {} }],
  })
})

it.each([
  ["prose", "I would start a task."],
  ["an unknown tool", '{"calls":[{"tool":"rm","arguments":{}}]}'],
  ["arguments that are no object", '{"calls":[{"tool":"stop_task","arguments":"1"}]}'],
  ["empty words", '{"say":" "}'],
  ["nothing at all", "{}"],
])("does nothing on %s", async (_, answer) => {
  await expect(ask(answer).decision).rejects.toThrow()
})

it("sends nothing that holds personal data", async () => {
  const { decision, complete } = ask("{}", {
    done: [
      { call: { tool: "start_task", arguments: {} }, output: "mail jane.doe@example.com about it" },
    ],
  })

  await expect(decision).rejects.toThrow("personal data")
  expect(complete).not.toHaveBeenCalled()
})

it("says what is missing when no model is set up", async () => {
  await expect(decideHandOver({ request, tools, tasks: "", client: null })).resolves.toEqual({
    say: expect.stringContaining("no model is set up"),
  })
})
