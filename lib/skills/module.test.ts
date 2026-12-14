import skillsModule from "./module"
import { builtInSeeds } from "./builtin-seed"
import { prompts } from "./prompts"

describe("skills module manifest", () => {
  it("declares the skills kernel member", () => {
    expect(skillsModule).toMatchObject({ id: "skills", kind: "kernel", stage: "kernel" })
  })

  it("opens the UI other modules embed, and only that", () => {
    expect(skillsModule.api).toEqual([
      "components/skills/skill-marketplace.tsx",
      "hooks/skills/use-effective-skills.ts",
      "hooks/skills/use-plugin-skills.ts",
      "hooks/skills/use-skill-recorder.ts",
    ])
  })

  it("contributes the skill editor's prompts to the catalog", async () => {
    expect((await skillsModule.prompts!()).prompts).toBe(prompts)
  })

  it("contributes the built-in skills' seed to the data layer", async () => {
    expect((await skillsModule.builtinSeeds!.load()).builtInSeeds).toBe(builtInSeeds)
  })
})
