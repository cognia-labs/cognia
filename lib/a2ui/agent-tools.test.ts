import type { ToolSurfaceContext } from "@/lib/modules/manifest-types"
import {
  A2UI_COMPONENT_DESCRIPTORS_TOOL,
  A2UI_DESCRIPTOR_LIMIT,
  describeA2UIComponents,
  standardComponentDescriptor,
  standardComponentDescriptorLines,
  toolFamily,
} from "./agent-tools"
import { getStandardComponentTypes } from "./catalog"
import { createA2UIComponentBundle } from "./component-definitions"
import { getA2UIEnumPropertyDefinitions } from "./component-properties"

const surfaceCtx = (a2ui?: boolean): ToolSurfaceContext =>
  ({
    session: null,
    agent: null,
    settings: null,
    activeGoal: null,
    prompts: { snapshot: null, context: {} },
    host: { kind: "app" },
    activeProject: null,
    ...(a2ui === undefined ? {} : { a2ui }),
  }) as unknown as ToolSurfaceContext

describe("a2ui tool family (T03)", () => {
  it("is offered only to a run the kernel resolved with A2UI on", async () => {
    const offered = await toolFamily.surface(surfaceCtx(true))
    expect(offered?.tools.map((tool) => tool.name)).toEqual([A2UI_COMPONENT_DESCRIPTORS_TOOL])
    expect(await toolFamily.surface(surfaceCtx(false))).toBeNull()
    expect(await toolFamily.surface(surfaceCtx())).toBeNull()
  })

  it("returns the factory example and enums the inline block printed", () => {
    const [type] = getStandardComponentTypes()
    expect(standardComponentDescriptor(type!)).toEqual({
      component: type,
      example: createA2UIComponentBundle(type!, "example").components,
      enums: getA2UIEnumPropertyDefinitions(type!),
    })
    expect(standardComponentDescriptorLines()).toHaveLength(getStandardComponentTypes().length)
  })

  it("answers the named types case-insensitively, once each, and lists unknown names", async () => {
    const result = (await toolFamily.run(
      A2UI_COMPONENT_DESCRIPTORS_TOOL,
      { components: ["button", "Button", " Card ", "NotAComponent"] },
      {} as never
    )) as { ok: boolean; descriptors: { component: string }[]; unknown?: string[] }
    expect(result.ok).toBe(true)
    expect(result.descriptors.map((d) => d.component)).toEqual(["Button", "Card"])
    expect(result.unknown).toEqual(["NotAComponent"])
  })

  it("rejects malformed arguments without reading the catalog", () => {
    for (const args of [
      {},
      { components: [] },
      { components: "Button" },
      { components: [""] },
      { components: [1] },
      { components: ["Button"], extra: true },
      { components: Array.from({ length: A2UI_DESCRIPTOR_LIMIT + 1 }, () => "Button") },
    ])
      expect(describeA2UIComponents(args as Record<string, unknown>)).toEqual({
        ok: false,
        code: "invalid_arguments",
      })
  })

  it("refuses a name the family does not offer", async () => {
    expect(await toolFamily.run("a2ui_other", {}, {} as never)).toEqual({
      ok: false,
      code: "unknown_tool",
    })
  })
})
