import {
  SKILL_AI_INTENT_PROMPTS,
  SKILL_AI_REQUEST_PROMPT,
  SKILL_AI_SYSTEM_PROMPT,
} from "./ai-prompts"
import { prompts } from "./prompts"

describe("skills prompt contributions", () => {
  it("lists the skill editor assistant's framing, intents and request once each", () => {
    const ids = prompts.map((prompt) => prompt.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(prompts).toEqual([
      SKILL_AI_SYSTEM_PROMPT,
      ...Object.values(SKILL_AI_INTENT_PROMPTS),
      SKILL_AI_REQUEST_PROMPT,
    ])
  })
})
