import { validatePluginManifest } from "../manifest"
import { defineMessageRenderer } from "./define-message-renderer"

describe("defineMessageRenderer", () => {
  it.each([
    ["with a label", { label: "Demo Result" }],
    ["with only what the type requires", {}],
  ])("returns an entry %s that the manifest validator accepts", (_form, optional) => {
    const def = {
      partType: "x-demo-result",
      entry: "src/renderers/demo-result.tsx",
      export: "DemoResultRenderer",
      ...optional,
    }

    expect(defineMessageRenderer(def)).toBe(def)
    expect(
      validatePluginManifest({
        id: "demo",
        name: "Demo",
        version: "1.0.0",
        description: "Draws a demo result.",
        type: "frontend",
        main: "index.js",
        capabilities: ["message-renderer"],
        permissions: ["extension:ui"],
        messageRenderers: [defineMessageRenderer(def)],
      })
    ).toMatchObject({ valid: true, errors: [] })
  })
})
