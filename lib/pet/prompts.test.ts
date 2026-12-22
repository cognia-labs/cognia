import { HATCH_PET_SPRITE_PROMPT } from "./hatch-prompt"
import petModule from "./module"
import { prompts } from "./prompts"
import { PET_PUSH_PROMPTS } from "./push/prompts"
import { PET_TEMPLATE_PERSONA_PROMPT } from "./template"

describe("pet prompts", () => {
  it("lists the sprite hatch, the template's persona and what the pet says on its own", () => {
    expect(prompts).toEqual([
      HATCH_PET_SPRITE_PROMPT,
      PET_TEMPLATE_PERSONA_PROMPT,
      ...PET_PUSH_PROMPTS,
    ])
  })

  it("is what the manifest contributes to the prompt catalog", async () => {
    expect((await petModule.prompts()).prompts).toBe(prompts)
  })
})
