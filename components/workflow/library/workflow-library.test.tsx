/**
 * @jest-environment jsdom
 */

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import {
  act,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { toast } from "sonner"
import { TooltipProvider } from "@/components/ui/tooltip"
import { WorkflowLibrary } from "./workflow-library"
import { createFolder } from "@/lib/db/workflow-folders"
import { createWorkflow, listWorkflows } from "@/lib/db/workflows"
import { getDb } from "@/lib/db/schema"
import { ROOT_FOLDER_ID } from "@/types/workflow/folder"
import { DEFAULT_WORKFLOW_FILTERS, useWorkflowLibraryStore } from "@/stores/workflow"
import { useSettingsStore } from "@/stores/settings/settings-store"
import { __resetTopicsForTesting, publishTopic } from "@/lib/runtime/topics"

// The header's icon buttons carry tooltips, which need the app's provider.
const render = (ui: React.ReactElement) => rtlRender(<TooltipProvider>{ui}</TooltipProvider>)

const restoreDb = setupDbTestFixture()
beforeEach(async () => {
  await restoreDb()
  await getDb().workflows.clear()
  await getDb().workflowFolders.clear()
  useSettingsStore.setState({ settings: { pinnedWorkflowIds: [] } as never })
  useWorkflowLibraryStore.setState({
    viewMode: "grid",
    sort: "updated",
    filters: { ...DEFAULT_WORKFLOW_FILTERS },
    query: "",
    searchResetKey: 0,
    currentFolderId: ROOT_FOLDER_ID,
    selection: new Set<string>(),
    selectionMode: false,
    moveDialogTarget: null,
    deleteDialogTarget: null,
    tagDialogTarget: null,
    createFolderParentId: null,
    renameFolderTarget: null,
  })
})

describe("WorkflowLibrary", () => {
  it("groups the library identity, search, and actions without a redundant root breadcrumb", async () => {
    const folder = await createFolder({ name: "Reports" })
    const wf = await createWorkflow({ name: "Daily digest" })
    render(<WorkflowLibrary />)

    const header = screen.getByRole("banner")
    expect(within(header).getByRole("heading", { name: "Workflows" })).toBeInTheDocument()
    expect(within(header).queryByTestId("workflow-breadcrumb-root")).not.toBeInTheDocument()
    expect(within(header).getByRole("searchbox", { name: "Search workflows…" })).toHaveAttribute(
      "data-testid",
      "workflow-library-search"
    )
    expect(within(header).getByTestId("workflow-new")).toBeInTheDocument()
    expect(within(header).getByTestId("workflow-import")).toBeInTheDocument()
    expect(within(header).getByTestId("workflow-new-folder")).toBeInTheDocument()
    expect(within(header).getByTestId("workflow-filter-trigger")).toBeInTheDocument()
    expect(within(header).getByTestId("workflow-sort-trigger")).toBeInTheDocument()
    expect(within(header).getByTestId("workflow-library-view-toggle")).toBeInTheDocument()
    expect(await screen.findByTestId(`workflow-folder-card-${folder.id}`)).toBeInTheDocument()
    expect(await screen.findByTestId(`workflow-card-${wf.id}`)).toBeInTheDocument()
  })

  it("shows the empty root state when the library is empty", async () => {
    render(<WorkflowLibrary />)
    expect(await screen.findByTestId("workflow-empty-root")).toBeInTheDocument()
  })

  it("renders the list layout when the view mode is list", async () => {
    useWorkflowLibraryStore.setState({ viewMode: "list" })
    await createWorkflow({ name: "WF" })
    render(<WorkflowLibrary />)
    expect(await screen.findByTestId("workflow-library-list")).toBeInTheDocument()
  })

  it("shows the filtered empty state when a search matches nothing", async () => {
    await createWorkflow({ name: "Alpha" })
    useWorkflowLibraryStore.setState({ query: "zzzznomatch" })
    render(<WorkflowLibrary />)
    expect(await screen.findByTestId("workflow-empty-filtered")).toBeInTheDocument()
  })

  it("says the search is hiding rows, and its clear action resets the search box too", async () => {
    const wf = await createWorkflow({ name: "Alpha" })
    useWorkflowLibraryStore.setState({
      query: "zzzznomatch",
      filters: { ...DEFAULT_WORKFLOW_FILTERS, hasTrigger: true },
    })
    render(<WorkflowLibrary />)
    const empty = await screen.findByTestId("workflow-empty-filtered")
    expect(empty).toHaveAttribute("data-search-active", "true")
    expect(within(empty).getByText("No workflows match “zzzznomatch”")).toBeInTheDocument()
    expect(screen.getByTestId<HTMLInputElement>("workflow-library-search").value).toBe(
      "zzzznomatch"
    )

    fireEvent.click(within(empty).getByRole("button", { name: "Clear search and filters" }))

    // The workflow the stale query was hiding is back, and nothing is left
    // behind to hide it again: box, store query and facets are all reset.
    expect(await screen.findByTestId(`workflow-card-${wf.id}`)).toBeInTheDocument()
    expect(screen.getByTestId<HTMLInputElement>("workflow-library-search").value).toBe("")
    expect(useWorkflowLibraryStore.getState().query).toBe("")
    expect(useWorkflowLibraryStore.getState().filters).toEqual(DEFAULT_WORKFLOW_FILTERS)
  })

  it("keeps the facet-only copy when no search text is set", async () => {
    await createWorkflow({ name: "Alpha" })
    useWorkflowLibraryStore.setState({
      filters: { ...DEFAULT_WORKFLOW_FILTERS, type: "builtin" },
    })
    render(<WorkflowLibrary />)
    const empty = await screen.findByTestId("workflow-empty-filtered")
    expect(empty).not.toHaveAttribute("data-search-active")
    expect(within(empty).getByRole("button", { name: "Clear filters" })).toBeInTheDocument()
  })

  it("shows the empty-folder state inside an empty folder", async () => {
    const folder = await createFolder({ name: "Empty" })
    useWorkflowLibraryStore.setState({ currentFolderId: folder.id })
    render(<WorkflowLibrary />)
    expect(await screen.findByTestId("workflow-empty-folder")).toBeInTheDocument()
    const header = screen.getByRole("banner")
    expect(within(header).getByTestId("workflow-breadcrumb-root")).toBeInTheDocument()
    expect(within(header).getByTestId(`workflow-breadcrumb-${folder.id}`)).toBeInTheDocument()
  })

  it("applies the recently-failed filter and runCount sort without error", async () => {
    await createWorkflow({ name: "WF" })
    useWorkflowLibraryStore.setState({
      sort: "runCount",
      filters: { type: "all", hasTrigger: false, recentlyFailed: true },
    })
    render(<WorkflowLibrary />)
    // With the filter on and no failed runs, the filtered empty state shows.
    expect(await screen.findByTestId("workflow-empty-filtered")).toBeInTheDocument()
  })

  it("imports workflows from a picked JSON file into the current folder", async () => {
    render(<WorkflowLibrary />)
    await screen.findByTestId("workflow-empty-root")
    const json = JSON.stringify({
      name: "Imported WF",
      nodes: [],
      edges: [],
      complexity: "advanced",
      variables: { REGION: "eu" },
      pinData: { preview: { value: 1 } },
      staticData: { cursor: 4 },
      interface: { inputSchema: { type: "object" } },
      published: { at: 1, toolName: "source_tool" },
    })
    const file = new File([json], "imported.json", { type: "application/json" })
    fireEvent.change(screen.getByTestId("workflow-import-input"), { target: { files: [file] } })
    await waitFor(async () => {
      const all = await listWorkflows()
      const imported = all.find((w) => w.name === "Imported WF")
      expect(imported).toMatchObject({
        complexity: "advanced",
        variables: { REGION: "eu" },
        pinData: { preview: { value: 1 } },
        staticData: { cursor: 4 },
        interface: { inputSchema: { type: "object" } },
      })
      expect(imported?.published).toBeUndefined()
    })
  })

  // The parent used to be saved with a reference to a child that was not.
  it("imports workflows that call each other together or not at all, and names what failed", async () => {
    const error = jest.spyOn(toast, "error")
    const step = (workflowId: string) => ({
      id: "call",
      type: "flow.subworkflow",
      typeVersion: 1,
      position: { x: 0, y: 0 },
      data: { label: "Call", params: { workflowId } },
    })
    const bundle = JSON.stringify({
      version: 1,
      workflows: [
        { id: "wf_parent", name: "Parent", nodes: [step("wf_child")], edges: [] },
        { id: "wf_child", name: "Child", nodes: [], edges: [] },
        { id: "wf_other", name: "Unrelated", nodes: [], edges: [] },
      ],
    })
    const refuse = (_key: unknown, row: { name: string }) => {
      if (row.name === "Child") throw new Error("disk is full")
    }
    getDb().workflows.hook("creating", refuse)
    try {
      render(<WorkflowLibrary />)
      await screen.findByTestId("workflow-empty-root")
      fireEvent.change(screen.getByTestId("workflow-import-input"), {
        target: { files: [new File([bundle], "bundle.json"), new File(["{"], "broken.json")] },
      })
      await waitFor(() =>
        expect(error).toHaveBeenCalledWith("Couldn’t import 3 items", {
          description: "broken.json, Parent, Child",
        })
      )
      expect((await listWorkflows()).map((workflow) => workflow.name)).toEqual(["Unrelated"])
    } finally {
      getDb().workflows.hook("creating").unsubscribe(refuse)
      error.mockRestore()
    }
  })

  it("names the steps pinned to a version that the file does not hold (W35)", async () => {
    const warning = jest.spyOn(toast, "warning")
    const bundle = JSON.stringify({
      version: 1,
      workflows: [
        {
          id: "wf_evals",
          name: "Evals",
          nodes: [
            {
              id: "eval",
              type: "eval.run",
              typeVersion: 1,
              position: { x: 0, y: 0 },
              data: {
                label: "Score it",
                params: {
                  datasetId: "ds",
                  targetKind: "workflow",
                  workflowId: "wf_target",
                  versionId: "v1",
                },
              },
            },
          ],
          edges: [],
        },
        { id: "wf_target", name: "Target", nodes: [], edges: [] },
      ],
    })
    render(<WorkflowLibrary />)
    await screen.findByTestId("workflow-empty-root")
    fireEvent.change(screen.getByTestId("workflow-import-input"), {
      target: { files: [new File([bundle], "bundle.json")] },
    })
    await waitFor(() => expect(warning).toHaveBeenCalledTimes(1))
    expect(warning.mock.calls[0][0]).toContain("Score it")
    const rows = await listWorkflows()
    const target = rows.find((row) => row.name === "Target")!
    expect(rows.find((row) => row.name === "Evals")!.nodes[0].data.params).toMatchObject({
      workflowId: target.id,
    })
    warning.mockRestore()
  })

  it("shows what a Dify file becomes before importing it, one file after the other", async () => {
    const folder = await createFolder({ name: "Reports" })
    useWorkflowLibraryStore.setState({ currentFolderId: folder.id })
    render(<WorkflowLibrary />)
    await screen.findByTestId("workflow-empty-folder")
    const dify = (name: string) =>
      new File(
        [
          `version: 0.7.0
kind: app
app: { name: ${name}, mode: workflow }
workflow:
  graph:
    nodes:
      - { id: start, position: { x: 0, y: 0 }, data: { type: start, title: Start } }
    edges: []
`,
        ],
        `${name}.yml`
      )
    const json = new File([JSON.stringify({ name: "Plain", nodes: [], edges: [] })], "plain.json")
    fireEvent.change(screen.getByTestId("workflow-import-input"), {
      target: { files: [dify("First"), json, dify("Second")] },
    })

    await waitFor(async () => {
      expect((await listWorkflows()).map((workflow) => workflow.name)).toEqual(["Plain"])
    })
    const first = await screen.findByTestId("dify-import-dialog", undefined, { timeout: 20_000 })
    expect(first).toHaveTextContent("First.yml")
    fireEvent.click(within(first).getByRole("button", { name: "Skip this file" }))

    await waitFor(() =>
      expect(screen.getByTestId("dify-import-dialog")).toHaveTextContent("Second.yml")
    )
    await waitFor(() => expect(screen.getByTestId("dify-import-confirm")).toBeEnabled())
    fireEvent.click(screen.getByTestId("dify-import-confirm"))
    await waitFor(() => expect(screen.queryByTestId("dify-import-dialog")).not.toBeInTheDocument())
    const imported = (await listWorkflows()).find((workflow) => workflow.name === "Second")
    expect(imported?.folderId).toBe(folder.id)
    expect(await listWorkflows()).toHaveLength(2)
  }, 30_000)

  it("narrows the library from the header search after the debounce", async () => {
    const alpha = await createWorkflow({ name: "Alpha" })
    const beta = await createWorkflow({ name: "Beta" })
    render(<WorkflowLibrary />)
    expect(await screen.findByTestId(`workflow-card-${beta.id}`)).toBeInTheDocument()
    fireEvent.change(screen.getByRole("searchbox", { name: "Search workflows…" }), {
      target: { value: "alp" },
    })
    await waitFor(() => expect(useWorkflowLibraryStore.getState().query).toBe("alp"))
    await waitFor(() =>
      expect(screen.queryByTestId(`workflow-card-${beta.id}`)).not.toBeInTheDocument()
    )
    expect(screen.getByTestId(`workflow-card-${alpha.id}`)).toBeInTheDocument()
  })

  it("opens the create-folder dialog under the current folder from the header", async () => {
    const folder = await createFolder({ name: "Reports" })
    const inside = await createWorkflow({ name: "Inside", folderId: folder.id })
    useWorkflowLibraryStore.setState({ currentFolderId: folder.id })
    render(<WorkflowLibrary />)
    expect(await screen.findByTestId(`workflow-card-${inside.id}`)).toBeInTheDocument()
    fireEvent.click(within(screen.getByRole("banner")).getByTestId("workflow-new-folder"))
    expect(useWorkflowLibraryStore.getState().createFolderParentId).toBe(folder.id)
  })

  it("opens the file picker from the header's Import button", async () => {
    render(<WorkflowLibrary />)
    await screen.findByTestId("workflow-empty-root")
    const input = screen.getByTestId<HTMLInputElement>("workflow-import-input")
    const click = jest.spyOn(input, "click")
    act(() => {
      fireEvent.click(within(screen.getByRole("banner")).getByTestId("workflow-import"))
    })
    expect(click).toHaveBeenCalledTimes(1)
  })

  it("returns to root when the current folder no longer exists", async () => {
    useWorkflowLibraryStore.setState({ currentFolderId: "wff_ghost" })
    render(<WorkflowLibrary />)
    await waitFor(() => {
      expect(useWorkflowLibraryStore.getState().currentFolderId).toBe(ROOT_FOLDER_ID)
    })
  })
})

describe("boot replay gate (ADR-0260 §4)", () => {
  afterEach(() => __resetTopicsForTesting())

  it("shows the work this start holds back", async () => {
    publishTopic("recovery.boot", { allowed: false, reason: "safeBoot" })
    publishTopic("recovery.bootReplayHolds", { "workflow-resume": 2 })
    render(<WorkflowLibrary />)
    expect(await screen.findByTestId("boot-replay-paused")).toBeInTheDocument()
  })
})
