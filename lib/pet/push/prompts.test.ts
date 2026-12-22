import { hasNoLeakingPii } from "@cognia/redact"
import { prompts } from "@/lib/pet/prompts"

import { PET_PUSH_PROMPTS } from "./prompts"

describe("the pet's push prompts", () => {
  it("are in the Prompt Center, each under its own id, and pass the outbound gate", () => {
    expect(new Set(PET_PUSH_PROMPTS.map((prompt) => prompt.id)).size).toBe(PET_PUSH_PROMPTS.length)
    for (const prompt of PET_PUSH_PROMPTS) {
      expect(prompts).toContain(prompt)
      expect(hasNoLeakingPii(prompt.defaultBody)).toBe(true)
    }
  })
})
