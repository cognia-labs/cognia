import {
  __resetWorkflowTemplatesForTesting,
  registerWorkflowTemplate,
} from "@/lib/plugin/registries/workflow-template-registry"
import { addPluginCatalogEntry, removePluginCatalogEntry } from "@/lib/workflow/nodes/catalog"

import { missingTemplateDependencies } from "./template-dependencies"

const graph = (...kinds: string[]) => ({
  id: "acme:report",
  payload: { nodes: kinds.map((type, index) => ({ id: `n${index}`, type })), edges: [] },
})

afterEach(() => __resetWorkflowTemplatesForTesting())

describe("missingTemplateDependencies", () => {
  it("reads the plugin node kinds a packaged template uses from its graph", () => {
    const template = graph("trigger.manual", "acme.action.fetch", "acme.action.fetch")
    expect(missingTemplateDependencies(template)).toEqual(["acme.action.fetch"])

    addPluginCatalogEntry({
      kind: "acme.action.fetch" as never,
      typeVersion: 1,
      category: "plugin",
      label: "Fetch",
      description: "",
      iconName: "Box",
      keywords: [],
      pluginId: "acme",
    })
    expect(missingTemplateDependencies(template)).toEqual([])
    removePluginCatalogEntry("acme.action.fetch", 1)
    expect(missingTemplateDependencies(template)).toEqual(["acme.action.fetch"])
  })

  it("adds what a manifest template declares, naming each id once", () => {
    registerWorkflowTemplate(
      "report",
      {
        id: "report",
        name: "Report",
        description: "",
        category: "general",
        nodes: [],
        edges: [],
        requires: { skillIds: ["acme:write"], pluginNodeKinds: ["acme.action.fetch"] },
      },
      { pluginId: "acme" }
    )
    expect(missingTemplateDependencies(graph("acme.action.fetch"))).toEqual([
      "acme:write",
      "acme.action.fetch",
    ])
  })
})
