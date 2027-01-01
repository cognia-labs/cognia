import { existsSync } from "node:fs"
import { join } from "node:path"

jest.mock("./plugin-api/changesets-api", () => ({
  createChangesetsAPI: (pluginId: string) => ({ pluginId }),
}))

import scm from "./module"

describe("the scm manifest", () => {
  it("declares a stable module whose real-world smoke is still owed", () => {
    expect(scm).toMatchObject({ id: "scm", kind: "module", stage: "stable" })
    expect(scm.acceptance).toEqual({ realSmoke: "pending" })
  })

  it("builds on git, GitHub, the integrations outbound hold and the review model type, and never on the Squads", () => {
    expect(scm.dependsOn).toEqual(["git", "github", "integrations", "twin"])
  })

  it("lists only api files that exist", () => {
    for (const file of scm.api ?? []) expect(existsSync(join(process.cwd(), file))).toBe(true)
  })

  it("contributes ctx.changesets and ctx.sourceControl, loaded lazily", async () => {
    expect(scm.pluginApi?.namespaces).toEqual(["changesets", "sourceControl"])
    const { pluginApi } = await scm.pluginApi!.load()
    expect(Object.keys(pluginApi.namespaces ?? {})).toEqual(["changesets", "sourceControl"])
  })
})
