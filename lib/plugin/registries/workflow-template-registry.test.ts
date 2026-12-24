import type { PluginWorkflowTemplateDef } from "@cognia/plugin-contract/types/plugin/plugin-workflow-template"
import {
  __resetWorkflowTemplatesForTesting,
  getWorkflowTemplateWarnings,
  listWorkflowTemplateEntries,
  refreshAllWorkflowTemplateWarnings,
  registerWorkflowTemplate,
  subscribeWorkflowTemplates,
  unregisterWorkflowTemplatesByPlugin,
  validateWorkflowTemplateRequires,
} from "./workflow-template-registry"
import { registerSkill, __resetSkillsForTesting } from "./skill-registry"
import { addPluginCatalogEntry, removePluginCatalogEntry } from "@/lib/workflow/nodes/catalog"

function makeTemplate(
  overrides: Partial<PluginWorkflowTemplateDef> = {}
): PluginWorkflowTemplateDef {
  return {
    id: "tpl",
    name: "Template",
    description: "desc",
    category: "automation",
    nodes: [],
    edges: [],
    ...overrides,
  }
}

beforeEach(() => {
  __resetWorkflowTemplatesForTesting()
  __resetSkillsForTesting()
})

describe("workflow-template-registry", () => {
  it("registers and retrieves a template", () => {
    registerWorkflowTemplate("tpl", makeTemplate(), { pluginId: "p" })
    expect(listWorkflowTemplateEntries()).toEqual([
      expect.objectContaining({
        id: "p:tpl",
        pluginId: "p",
        entry: expect.objectContaining({ name: "Template" }),
      }),
    ])
  })

  it("stamps a missing-skill warning and clears it once the skill arrives", () => {
    registerWorkflowTemplate("tpl", makeTemplate({ requires: { skillIds: ["p:write"] } }), {
      pluginId: "p",
    })
    expect(getWorkflowTemplateWarnings("p:tpl")).toEqual([
      { code: "missing-skill", missingId: "p:write" },
    ])
    // Register the skill, then refresh → warning clears.
    registerSkill("p:write", { id: "p:write" } as never, { pluginId: "p" })
    refreshAllWorkflowTemplateWarnings()
    expect(getWorkflowTemplateWarnings("p:tpl")).toEqual([])
  })

  it("keeps two plugins' templates with the same id apart", () => {
    registerWorkflowTemplate("tpl", makeTemplate({ requires: { skillIds: ["a"] } }), {
      pluginId: "p",
    })
    registerWorkflowTemplate("tpl", makeTemplate({ requires: { skillIds: ["b"] } }), {
      pluginId: "q",
    })
    expect(getWorkflowTemplateWarnings("p:tpl")).toEqual([
      { code: "missing-skill", missingId: "a" },
    ])
    expect(getWorkflowTemplateWarnings("q:tpl")).toEqual([
      { code: "missing-skill", missingId: "b" },
    ])
    unregisterWorkflowTemplatesByPlugin("p")
    expect(listWorkflowTemplateEntries().map(({ id }) => id)).toEqual(["q:tpl"])
  })

  it("follows the node catalog without a manual refresh", () => {
    registerWorkflowTemplate(
      "tpl",
      makeTemplate({ requires: { pluginNodeKinds: ["q.action.late"] } }),
      { pluginId: "p" }
    )
    const changed = jest.fn()
    const unsubscribe = subscribeWorkflowTemplates(changed)
    expect(getWorkflowTemplateWarnings("p:tpl")).toHaveLength(1)
    addPluginCatalogEntry({
      kind: "q.action.late" as never,
      typeVersion: 1,
      category: "plugin",
      label: "Late",
      description: "",
      iconName: "Box",
      keywords: [],
      pluginId: "q",
    })
    expect(getWorkflowTemplateWarnings("p:tpl")).toEqual([])
    removePluginCatalogEntry("q.action.late", 1)
    expect(getWorkflowTemplateWarnings("p:tpl")).toHaveLength(1)
    expect(changed).toHaveBeenCalledTimes(2)
    unsubscribe()
  })

  it("flags missing plugin node kinds against the catalog", () => {
    const result = validateWorkflowTemplateRequires(
      makeTemplate({ requires: { pluginNodeKinds: ["p.action.absent"] } })
    )
    expect(result.ok).toBe(false)
    expect(result.warnings).toContainEqual({
      code: "missing-plugin-node",
      missingId: "p.action.absent",
    })
  })

  it("resolves a plugin node kind present in the catalog", () => {
    addPluginCatalogEntry({
      kind: "p.action.present" as never,
      typeVersion: 1,
      category: "plugin",
      label: "Present",
      description: "",
      iconName: "Box",
      keywords: [],
      pluginId: "p",
    })
    const result = validateWorkflowTemplateRequires(
      makeTemplate({ requires: { pluginNodeKinds: ["p.action.present"] } })
    )
    expect(result.ok).toBe(true)
  })

  it("drops every template contributed by a plugin", () => {
    registerWorkflowTemplate("a", makeTemplate({ id: "a" }), { pluginId: "p" })
    registerWorkflowTemplate("b", makeTemplate({ id: "b" }), { pluginId: "q" })
    const removed = unregisterWorkflowTemplatesByPlugin("p")
    expect(removed).toBe(1)
    expect(listWorkflowTemplateEntries().map(({ id }) => id)).toEqual(["q:b"])
  })
})
