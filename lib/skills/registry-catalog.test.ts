import { bundledRegistryItems, fromRegistryEntry } from "./registry-catalog"
import lock from "@/skills-lock.json"

it("normalizes every offline entry without a transport", () => {
  expect(bundledRegistryItems().map((item) => item.sourceId)).toEqual(Object.keys(lock.skills))
  expect(
    fromRegistryEntry({
      id: "a",
      source: "owner/repo",
      sourceType: "github",
      skillPath: "a/SKILL.md",
    })
  ).toMatchObject({
    source: "registry",
    rawSkillUrl: "https://raw.githubusercontent.com/owner/repo/main/a/SKILL.md",
  })
})
