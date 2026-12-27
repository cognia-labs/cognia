/**
 * Unit tests for `cli/src/x/model-selector.ts`.
 */

import { selectModel } from "./model-selector"

const MODELS = [
  { id: "claude-opus-5-5", label: "Claude Opus 5.5 · claude-opus-5-5" },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5 · claude-sonnet-5-5" },
]

/** Answers the prompts in turn and keeps what was asked. */
function user(...answers: (string | null)[]) {
  const prompts: string[] = []
  return {
    prompts,
    readLine: async (prompt: string) => {
      prompts.push(prompt)
      return answers.shift() ?? null
    },
  }
}

describe("selectModel", () => {
  it.each([[""], [null]])("keeps the remembered model on %j", async (answer) => {
    const { prompts, readLine } = user(answer)
    expect(await selectModel("claude", MODELS, "claude-sonnet-5-5", { readLine })).toBe(
      "claude-sonnet-5-5"
    )
    expect(prompts).toEqual([expect.stringContaining("Claude Sonnet 5.5 · claude-sonnet-5-5")])
  })

  it("keeps a remembered model no provider here lists: the gateway may have it", async () => {
    const { readLine } = user("")
    expect(await selectModel("claude", MODELS, "team/house-model", { readLine })).toBe(
      "team/house-model"
    )
  })

  it.each([
    ["1", "claude-opus-5-5"],
    ["my-custom-model", "my-custom-model"],
  ])("takes %s over the remembered model", async (answer, expected) => {
    const { readLine } = user(answer)
    expect(await selectModel("claude", MODELS, "claude-sonnet-5-5", { readLine })).toBe(expected)
  })

  it("shows the others when asked", async () => {
    const { prompts, readLine } = user("list", "1")
    expect(await selectModel("claude", MODELS, "claude-sonnet-5-5", { readLine })).toBe(
      "claude-opus-5-5"
    )
    expect(prompts[1]).toContain("Claude Opus 5.5 · claude-opus-5-5")
  })

  it.each([
    ["2", "claude-sonnet-5-5"],
    ["", "claude-opus-5-5"],
    [null, "claude-opus-5-5"],
    [" custom-model-xyz ", "custom-model-xyz"],
  ])("lists what is offered and takes %j", async (answer, expected) => {
    const { prompts, readLine } = user(answer)
    expect(await selectModel("claude", MODELS, undefined, { readLine })).toBe(expected)
    expect(prompts[0]).toContain("Select a model for claude")
    for (const { label } of MODELS) expect(prompts[0]).toContain(label)
  })

  it("asks for an id when no provider offers one, and chooses nothing itself", async () => {
    const typed = user("house-model")
    expect(await selectModel("codex", [], undefined, typed)).toBe("house-model")
    expect(typed.prompts[0]).toContain("No provider is set up")
    expect(await selectModel("codex", [], undefined, user(""))).toBeNull()
  })

  it("without a terminal uses what is remembered and never picks one", async () => {
    const isTTY = false
    expect(await selectModel("claude", MODELS, "claude-sonnet-5-5", { isTTY })).toBe(
      "claude-sonnet-5-5"
    )
    expect(await selectModel("claude", MODELS, undefined, { isTTY })).toBeNull()
  })
})
