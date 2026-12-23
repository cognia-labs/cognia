/**
 * @jest-environment jsdom
 */

import { fireEvent, render as rtlRender, screen, waitFor, within } from "@testing-library/react"
import { TooltipProvider } from "@/components/ui/tooltip"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { listWorkflows } from "@/lib/db/workflows"
import { DifyImportDialog } from "./dify-import-dialog"

jest.mock("@/components/shared/model-select", () => ({
  ModelSelect: ({
    model,
    onSelect,
    adaptProviderGroup = (group) => group,
  }: {
    model: string
    onSelect: (choice: { providerId: string; modelId: string }) => void
    adaptProviderGroup?: (group: { availability?: object }) => { availability?: object }
  }) => (
    <button
      type="button"
      data-testid="pick-model"
      // The picker locks the models of a provider that is not set up.
      disabled={Boolean(
        adaptProviderGroup({ availability: { status: "needs_setup" } }).availability
      )}
      onClick={() => onSelect({ providerId: "anthropic", modelId: "own-model" })}
    >
      {model || "none"}
    </button>
  ),
}))
jest.mock("@/components/workflow/editor/inspector/forms/shared/entity-picker", () => ({
  McpToolPicker: ({ onChange }: { onChange: (value: string) => void }) => (
    <button type="button" data-testid="pick-mcp-tool" onClick={() => onChange("search")} />
  ),
}))

const render = (ui: React.ReactElement) => rtlRender(<TooltipProvider>{ui}</TooltipProvider>)

const restoreDb = setupDbTestFixture()
beforeEach(async () => {
  await restoreDb()
  await getDb().workflows.clear()
})

interface Step {
  id: string
  type: string
  [setting: string]: unknown
}

/** A file as Dify writes it (JSON is YAML too): start, then `steps` in order. */
function difyFile(steps: Step[], overrides: object = {}): File {
  const all: Step[] = [
    {
      id: "start",
      type: "start",
      title: "Start",
      variables: [{ variable: "q", type: "text-input" }],
    },
    ...steps,
  ]
  const source = {
    version: "0.7.0",
    kind: "app",
    app: { name: "Refund helper", mode: "workflow" },
    workflow: {
      graph: {
        nodes: all.map(({ id, ...data }) => ({ id, position: { x: 0, y: 0 }, data })),
        edges: all.slice(1).map((step, index) => ({
          id: `e${index}`,
          source: all[index].id,
          sourceHandle: "source",
          target: step.id,
        })),
      },
    },
    ...overrides,
  }
  return new File([JSON.stringify(source)], "refund.yml", { type: "application/yaml" })
}

const draft = (model: string): Step => ({
  id: "llm",
  type: "llm",
  title: "Draft reply",
  model: { provider: "langgenius/openai/openai", name: model, mode: "chat" },
  prompt_template: [{ role: "user", text: "{{#start.q#}}" }],
})
const OPENAI_PLUGIN = [
  {
    type: "marketplace",
    value: { marketplace_plugin_unique_identifier: "langgenius/openai:0.2.7@digest" },
  },
]

function open(file: File, props: { remaining?: number } = {}) {
  const onClose = jest.fn()
  render(
    <DifyImportDialog file={file} remaining={0} folderId="wff_team" onClose={onClose} {...props} />
  )
  return onClose
}
const confirm = () => screen.getByTestId<HTMLButtonElement>("dify-import-confirm")
const status = () => screen.getByTestId("dify-status")

it("matches a model Dify names by its plugin, and imports into the folder", async () => {
  const onClose = open(difyFile([draft("gpt-4o")], { dependencies: OPENAI_PLUGIN }))
  await waitFor(() => expect(status()).toHaveTextContent("Ready to import."))
  expect(screen.getByText("Refund helper")).toBeInTheDocument()
  expect(screen.getByText(/imported without an API key/)).toBeInTheDocument()
  expect(await listWorkflows()).toEqual([])

  fireEvent.click(confirm())
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
  const [workflow] = await listWorkflows()
  expect(workflow).toMatchObject({ name: "Refund helper", folderId: "wff_team" })
  expect(workflow.nodes.find((node) => node.id === "llm")?.data.params).toMatchObject({
    provider: "openai",
    model: "gpt-4o",
  })
})

it("asks for a replacement and checks the file again with it", async () => {
  open(difyFile([draft("private-model")], { dependencies: OPENAI_PLUGIN }))
  await waitFor(() => expect(status()).toHaveTextContent(/^Choose 1 replacement/))
  const row = screen.getByRole("group", { name: "Model private-model" })
  expect(within(row).getByText("Choose one")).toBeInTheDocument()
  expect(within(row).getByText("Used by: Draft reply")).toBeInTheDocument()
  // The missing model is asked for here, not listed as a problem to fix in Dify.
  expect(screen.queryByTestId("dify-blockers")).not.toBeInTheDocument()
  expect(confirm()).toBeDisabled()

  fireEvent.click(within(row).getByTestId("pick-model"))
  await waitFor(() => expect(confirm()).toBeEnabled())
  expect(within(row).queryByText("Choose one")).not.toBeInTheDocument()

  fireEvent.click(confirm())
  await waitFor(async () => expect(await listWorkflows()).toHaveLength(1))
  const [workflow] = await listWorkflows()
  expect(workflow.nodes.find((node) => node.id === "llm")?.data.params).toMatchObject({
    provider: "anthropic",
    model: "own-model",
  })
})

it("lists what blocks the import and what will differ, with the steps, and writes nothing", async () => {
  const request = {
    type: "http-request",
    method: "get",
    url: "https://a.example",
    ssl_verify: false,
    retry_config: { retry_enabled: true, max_retries: 3, retry_interval: 100 },
  }
  const onClose = open(
    difyFile([
      { ...request, id: "a", title: "Fetch A" },
      { ...request, id: "b", title: "Fetch B" },
      { id: "code", type: "code", title: "Clean up" },
    ])
  )
  const blockers = await screen.findByTestId("dify-blockers")
  expect(blockers).toHaveTextContent("Dify node type code has no counterpart in Cognia")
  expect(blockers).toHaveTextContent("Used by: Clean up")
  // One line for the two steps that share the difference.
  const warnings = within(screen.getByTestId("dify-warnings")).getAllByRole("listitem")
  expect(warnings).toHaveLength(1)
  expect(warnings[0]).toHaveTextContent("Used by: Fetch A, Fetch B")
  expect(status()).toHaveTextContent(/^1 problem/)
  expect(confirm()).toBeDisabled()

  fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
  expect(onClose).toHaveBeenCalledTimes(1)
  expect(await listWorkflows()).toEqual([])
})

it("says so when the file is not a Dify workflow, and offers the next one", async () => {
  open(new File(["name: something else"], "other.yml"), { remaining: 2 })
  expect(await screen.findByTestId("dify-blockers")).toHaveTextContent(
    "not a Dify workflow or chatflow export"
  )
  expect(screen.getByText(/2 more files follow/)).toBeInTheDocument()
  expect(screen.getByRole("button", { name: "Skip this file" })).toBeInTheDocument()
})

describe("tools and knowledge bases", () => {
  const STEPS: Step[] = [
    {
      id: "kb",
      type: "knowledge-retrieval",
      title: "Search docs",
      query_variable_selector: ["start", "q"],
      dataset_ids: ["b64-id"],
      retrieval_mode: "multiple",
    },
    {
      id: "tool",
      type: "tool",
      title: "Look up",
      provider_id: "acme/search/search",
      tool_name: "find",
      tool_parameters: {},
    },
  ]

  it("says what is missing when there is nothing to choose from", async () => {
    await getDb().plugins.clear()
    await getDb().mcpServers.clear()
    await getDb().knowledgeBases.clear()
    open(difyFile(STEPS))
    expect(await screen.findByText(/There are no knowledge bases yet/)).toBeInTheDocument()
    expect(await screen.findByText(/No tools are available/)).toBeInTheDocument()
    expect(status()).toHaveTextContent(/^Choose 2 replacement/)
  })

  it("binds a knowledge base and a tool of an MCP server", async () => {
    await getDb().plugins.clear()
    await getDb().mcpServers.clear()
    await getDb().mcpServers.put({
      id: "srv",
      name: "Search server",
      transport: "stdio",
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
    } as never)
    await getDb().knowledgeBases.put({
      id: "kb_own",
      name: "Own docs",
      createdAt: 1,
      updatedAt: 1,
    } as never)
    open(difyFile(STEPS))

    const choose = async (trigger: string, option: string) => {
      fireEvent.keyDown(await screen.findByRole("combobox", { name: trigger }), { key: "Enter" })
      fireEvent.click(await screen.findByRole("option", { name: option }))
    }
    await choose("Choose a knowledge base", "Own docs")
    await waitFor(() => expect(status()).toHaveTextContent(/^Choose 1 replacement/))
    await choose("Choose a tool", "Search server")
    // A server alone is not a tool yet.
    expect(confirm()).toBeDisabled()
    fireEvent.click(await screen.findByTestId("pick-mcp-tool"))
    await waitFor(() => expect(confirm()).toBeEnabled())

    fireEvent.click(confirm())
    await waitFor(async () => expect(await listWorkflows()).toHaveLength(1))
    const [workflow] = await listWorkflows()
    const params = (id: string) => workflow.nodes.find((node) => node.id === id)?.data.params
    expect(params("kb")).toMatchObject({ knowledgeBaseIds: ["kb_own"] })
    expect(params("tool")).toMatchObject({ serverId: "srv", toolName: "search" })
  })

  it("binds a tool of an installed plugin", async () => {
    await getDb().mcpServers.clear()
    await getDb().plugins.clear()
    await getDb().plugins.put({
      id: "own.search",
      name: "Own search",
      version: "1.0.0",
      status: "enabled",
      enabled: true,
      manifest: { id: "own.search", tools: [{ name: "lookup" }] },
      installedAt: 1,
      updatedAt: 1,
    } as never)
    open(difyFile([STEPS[1]]))

    fireEvent.keyDown(await screen.findByRole("combobox", { name: "Choose a tool" }), {
      key: "Enter",
    })
    fireEvent.click(await screen.findByRole("option", { name: "Own search · lookup" }))
    await waitFor(() => expect(confirm()).toBeEnabled())

    fireEvent.click(confirm())
    await waitFor(async () => expect(await listWorkflows()).toHaveLength(1))
    const [workflow] = await listWorkflows()
    expect(workflow.nodes.find((node) => node.id === "tool")?.data.params).toMatchObject({
      pluginId: "own.search",
      toolName: "lookup",
    })
  })
})
