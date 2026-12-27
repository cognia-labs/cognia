import type { ModelMapping } from "@cognia/provider-types/model-mapping"

import { aliasNameProblem } from "./alias-name"

const alias = (id: string, name: string): ModelMapping => ({
  id,
  alias: name,
  providers: [{ providerId: "openai", modelId: "gpt-4.1" }],
  distribution: "priority",
  enabled: true,
  createdAt: 1,
  updatedAt: 1,
})

describe("aliasNameProblem", () => {
  const stored = [alias("a", "fast"), alias("b", "smart")]

  it("lets a new name through", () => {
    expect(aliasNameProblem(alias("c", "cheap"), stored)).toBeNull()
  })

  it("finds the same name in another letter case, for a new alias and for a rename", () => {
    expect(aliasNameProblem(alias("c", "Fast"), stored)).toBe("taken")
    expect(aliasNameProblem(alias("b", " FAST "), stored)).toBe("taken")
  })

  it("keeps the name of automatic routing", () => {
    expect(aliasNameProblem(alias("c", "Auto"), stored)).toBe("reserved")
  })

  it("lets an alias keep its name, even one that was stored twice", () => {
    expect(aliasNameProblem(alias("a", "Fast"), stored)).toBeNull()
    expect(aliasNameProblem(alias("d", "Fast"), [...stored, alias("d", "Fast")])).toBeNull()
  })
})
