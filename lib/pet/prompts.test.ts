import { HATCH_PET_SPRITE_PROMPT } from "./hatch-prompt"
import petModule from "./module"
import { prompts } from "./prompts"

describe("pet prompts", () => {
  it("lists only the sprite hatch now that the persona and soul prompts are gone", () => {
    expect(prompts).toEqual([HATCH_PET_SPRITE_PROMPT])
  })

  it("is what the manifest contributes to the prompt catalog", async () => {
    expect((await petModule.prompts()).prompts).toBe(prompts)
  })
})
