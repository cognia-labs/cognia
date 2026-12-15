import { getPromptDefinition } from "@/lib/prompts/catalog"
import { validatePromptBody } from "@/lib/prompts/template"
import { AI_SDK_CODING_PROMPT, AI_SDK_MINIMAL_RUNTIME_PROMPT } from "./ai-sdk"

describe("AI SDK runtime prompts", () => {
  it.each([AI_SDK_CODING_PROMPT, AI_SDK_MINIMAL_RUNTIME_PROMPT])(
    "publishes $id on the shared CLI and app path",
    (def) => {
      expect(getPromptDefinition(def.id)).toBe(def)
      expect(validatePromptBody(def, def.defaultBody)).toEqual([])
      expect(def.hosts).toEqual(["app", "cli"])
    }
  )

  it("keeps the minimal frame short and neutral about shell vs file tools", () => {
    const body = AI_SDK_MINIMAL_RUNTIME_PROMPT.defaultBody
    const words = body.split(/\s+/)
    expect(words.length).toBeGreaterThanOrEqual(220)
    expect(words.length).toBeLessThanOrEqual(260)
    expect(body).toContain("scripts")
    expect(body).toContain("prune_context")
    expect(body).toContain("executes approved tool calls and returns their results")
    expect(body).toContain("reply without tool calls ends the turn")
    expect(body).toContain("inspect")
    expect(body).toContain("prune with those IDs and concise summaries")
    expect(body).toContain("read_tool_result")
    expect(body).toContain("retained")
    expect(body).not.toMatch(/always prefer|never use|artifact|canvas|a2ui/i)
  })
})
