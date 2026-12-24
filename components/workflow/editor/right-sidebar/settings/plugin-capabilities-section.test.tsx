/**
 * @jest-environment jsdom
 */
import { act, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"

const mockCreate = jest.fn()
jest.mock("@/hooks/workflow/use-create-from-template", () => ({
  useCreateFromTemplate: () => ({ create: mockCreate, creating: undefined }),
}))

import { PluginCapabilitiesSection } from "./plugin-capabilities-section"
import {
  registerWorkflowTemplate,
  __resetWorkflowTemplatesForTesting,
} from "@/lib/plugin/registries/workflow-template-registry"
import { registerSkill, __resetSkillsForTesting } from "@/lib/plugin/registries/skill-registry"
import { registerLegacyPluginTemplateCompatibility } from "@/lib/plugin/api/templates-api"
import { templateCatalog } from "@/lib/templates/catalog"
import { createTemplateDefinition } from "@cognia/plugin-contract/lib/templates/contracts"
import { addPluginCatalogEntry, removePluginCatalogEntry } from "@/lib/workflow/nodes/catalog"
import type { PluginWorkflowTemplateDef } from "@cognia/plugin-contract/types/plugin/plugin-workflow-template"

const addKind = (kind: string, label: string, pluginId = "myplugin") =>
  addPluginCatalogEntry({
    kind: kind as never,
    typeVersion: 1,
    category: "plugin",
    label,
    description: "",
    iconName: "Box",
    keywords: [],
    pluginId,
  })

/** Contribute a manifest template the way the plugin manager does. */
async function contribute(template: PluginWorkflowTemplateDef, pluginId = "myplugin") {
  registerWorkflowTemplate(template.id, template, { pluginId })
  await registerLegacyPluginTemplateCompatibility({
    pluginId,
    workflows: [template],
    catalog: templateCatalog,
  })
}

const messages = {
  workflowEditor: {
    settings: {
      plugins: {
        empty: "No plugin-contributed workflow capabilities installed.",
        sections: { nodes: "Nodes", triggers: "Triggers", templates: "Templates" },
        contributedBy: "Provided by {plugin}",
        useTemplate: "Use",
        missingDep: "Missing: {id}",
      },
    },
  },
}

function wrap(ui: React.ReactNode) {
  return render(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
      {ui}
    </NextIntlClientProvider>
  )
}

const TEMPLATE: PluginWorkflowTemplateDef = {
  id: "demo-template",
  name: "Demo pipeline",
  description: "A plugin-contributed blueprint",
  category: "automation",
  icon: "Newspaper",
  complexity: "intermediate",
  nodes: [
    {
      id: "trigger",
      type: "trigger.cron",
      typeVersion: 1,
      position: { x: 0, y: 0 },
      data: { label: "Daily", params: { cron: "0 9 * * *" } },
    },
    {
      id: "save",
      type: "myplugin.save",
      typeVersion: 1,
      position: { x: 240, y: 0 },
      data: { label: "Save", params: { candidates: "{{ $node['trigger'].ts }}" } },
    },
  ],
  edges: [{ id: "e1", source: "trigger", target: "save" }],
  requires: { pluginNodeKinds: ["myplugin.save"] },
}

describe("PluginCapabilitiesSection", () => {
  afterEach(() => {
    removePluginCatalogEntry("myplugin.save", 1)
    removePluginCatalogEntry("trigger.myplugin.poll", 1)
    for (const pluginId of ["myplugin", "other"]) templateCatalog.removeSource(`plugin:${pluginId}`)
    __resetWorkflowTemplatesForTesting()
    __resetSkillsForTesting()
    jest.clearAllMocks()
  })

  it("renders the empty state when no plugin capabilities are installed", () => {
    wrap(<PluginCapabilitiesSection />)
    expect(
      screen.getByText("No plugin-contributed workflow capabilities installed.")
    ).toBeInTheDocument()
  })

  it("groups plugin-contributed nodes and triggers", () => {
    addKind("myplugin.save", "Fetch page")
    addKind("trigger.myplugin.poll", "Poll")
    wrap(<PluginCapabilitiesSection />)
    expect(screen.getByText("Nodes")).toBeInTheDocument()
    expect(screen.getByText("Triggers")).toBeInTheDocument()
    expect(screen.getByText("Fetch page")).toBeInTheDocument()
    expect(screen.getAllByText("Provided by myplugin")).toHaveLength(2)
  })

  it("lists a manifest template and clears its warning when the node arrives", async () => {
    await contribute(TEMPLATE)
    wrap(<PluginCapabilitiesSection />)
    expect(screen.getByText("Templates")).toBeInTheDocument()
    expect(screen.getByText("Demo pipeline")).toBeInTheDocument()
    expect(screen.getByText("Missing: myplugin.save")).toBeInTheDocument()

    act(() => addKind("myplugin.save", "Save"))
    expect(screen.queryByText(/^Missing:/)).not.toBeInTheDocument()
    act(() => removePluginCatalogEntry("myplugin.save", 1))
    expect(screen.getByText("Missing: myplugin.save")).toBeInTheDocument()
  })

  it("shows a template that arrives, changes and leaves while the section is open", async () => {
    wrap(<PluginCapabilitiesSection />)
    await act(() =>
      contribute({ ...TEMPLATE, nodes: [], edges: [], requires: { skillIds: ["w"] } })
    )
    expect(screen.getByText("Missing: w")).toBeInTheDocument()
    // Skills refresh the registry's warnings; the list follows without a remount.
    const { refreshAllWorkflowTemplateWarnings } =
      await import("@/lib/plugin/registries/workflow-template-registry")
    act(() => {
      registerSkill("w", { id: "w" } as never, { pluginId: "myplugin" })
      refreshAllWorkflowTemplateWarnings()
    })
    expect(screen.queryByText("Missing: w")).not.toBeInTheDocument()
    act(() => void templateCatalog.removeSource("plugin:myplugin"))
    expect(screen.queryByText("Demo pipeline")).not.toBeInTheDocument()
  })

  it("keeps the warnings of two plugins' templates with the same id apart", async () => {
    const plain = { ...TEMPLATE, nodes: [], edges: [] }
    await contribute({ ...plain, name: "First", requires: { skillIds: ["first-skill"] } })
    await contribute(
      { ...plain, name: "Second", requires: { skillIds: ["second-skill"] } },
      "other"
    )
    wrap(<PluginCapabilitiesSection />)
    expect(screen.getByTestId("plugin-template-myplugin:demo-template")).toHaveTextContent(
      "Missing: first-skill"
    )
    expect(screen.getByTestId("plugin-template-other:demo-template")).toHaveTextContent(
      "Missing: second-skill"
    )
  })

  it("lists a packaged template once, with its missing nodes, and creates from it", async () => {
    const packaged = await createTemplateDefinition({
      id: "myplugin:packaged",
      domain: "workflow",
      status: "published",
      revision: 1,
      version: "1.0.0",
      metadata: { name: "Packaged flow" },
      payload: { nodes: [{ id: "n", type: "myplugin.save" }], edges: [] },
      inputs: [],
      dependencies: [],
      capabilities: [],
      compatibility: { platforms: ["desktop", "web", "mobile"] },
      provenance: { source: "plugin", pluginId: "myplugin", trust: "unsigned" },
    })
    templateCatalog.replaceSource("plugin:myplugin", [packaged])
    wrap(<PluginCapabilitiesSection />)
    expect(screen.getAllByText("Packaged flow")).toHaveLength(1)
    expect(screen.getByText("Missing: myplugin.save")).toBeInTheDocument()

    await userEvent.click(screen.getByTestId("plugin-template-use-myplugin:packaged"))
    expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ id: "myplugin:packaged" }))
  })
})
