import { validatePluginManifest } from "../manifest"
import { defineToolRenderer } from "./define-tool-renderer"

describe("defineToolRenderer", () => {
  it.each([
    ["with a label", { label: "Demo Lookup" }],
    ["with only what the type requires", {}],
  ])("returns an entry %s that the manifest validator accepts", (_form, optional) => {
    const def = {
      toolName: "demo_lookup",
      entry: "src/renderers/demo-lookup.tsx",
      export: "DemoLookupCard",
      ...optional,
    }

    expect(defineToolRenderer(def)).toBe(def)
    expect(
      validatePluginManifest({
        id: "demo",
        name: "Demo",
        version: "1.0.0",
        description: "Draws a demo lookup.",
        type: "frontend",
        main: "index.js",
        capabilities: ["tool-renderer"],
        permissions: ["extension:ui"],
        toolRenderers: [defineToolRenderer(def)],
      })
    ).toMatchObject({ valid: true, errors: [] })
  })
})
