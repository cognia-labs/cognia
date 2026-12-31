/** @jest-environment jsdom */
import { getSharedBuiltInSkillRegistry } from "@/lib/skills/built-in/registry"
import { builtInSkillFamilies } from "./builtin-skills"

it("registers the families it names", () => {
  const registered = new Set(getSharedBuiltInSkillRegistry().families())
  expect(builtInSkillFamilies.every((family) => registered.has(family))).toBe(true)
})
