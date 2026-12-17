/**
 * @jest-environment jsdom
 */
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react"

import { WorkflowListToolbar } from "./workflow-list-toolbar"
import { ROOT_FOLDER_ID } from "@/types/workflow/folder"
import { DEFAULT_WORKFLOW_FILTERS, useWorkflowLibraryStore } from "@/stores/workflow"
import { useSettingsStore } from "@/stores/settings/settings-store"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

const saveMock = jest.fn(async () => {})

beforeEach(() => {
  saveMock.mockClear()
  useWorkflowLibraryStore.setState({
    currentFolderId: ROOT_FOLDER_ID,
    query: "",
    sort: "updated",
    filters: DEFAULT_WORKFLOW_FILTERS,
    createFolderParentId: null,
  })
  useSettingsStore.setState({
    settings: { mobileWorkflowView: "comfortable" } as never,
    save: saveMock as never,
  })
})

describe("WorkflowListToolbar", () => {
  it("renders search, sort, filter, density and create controls", () => {
    render(<WorkflowListToolbar onNewWorkflow={jest.fn()} />)
    expect(screen.getByTestId("mobile-workflow-search")).toBeInTheDocument()
    expect(screen.getByTestId("workflow-sort-trigger")).toBeInTheDocument()
    expect(screen.getByTestId("workflow-filter-trigger")).toBeInTheDocument()
    expect(screen.getByTestId("mobile-workflow-density")).toBeInTheDocument()
    expect(screen.getByTestId("mobile-workflow-new-folder")).toBeInTheDocument()
    expect(screen.getByTestId("mobile-workflow-new")).toBeInTheDocument()
    // Icon-only controls must still carry a name.
    expect(screen.getByRole("button", { name: "newFolder" })).toBe(
      screen.getByTestId("mobile-workflow-new-folder")
    )
    expect(screen.getByRole("button", { name: "new" })).toBe(
      screen.getByTestId("mobile-workflow-new")
    )
  })

  it("debounces the search into the store query", async () => {
    render(<WorkflowListToolbar onNewWorkflow={jest.fn()} />)
    fireEvent.change(screen.getByTestId("mobile-workflow-search"), { target: { value: "digest" } })
    await waitFor(() => expect(useWorkflowLibraryStore.getState().query).toBe("digest"))
  })

  it("clears the search input and drops stale debounced writes when clearSearchAndFilters runs", async () => {
    render(<WorkflowListToolbar onNewWorkflow={jest.fn()} />)
    const input = screen.getByTestId("mobile-workflow-search") as HTMLInputElement
    fireEvent.change(input, { target: { value: "zzz" } })
    expect(input.value).toBe("zzz")

    // Clear immediately while the 200ms debounce is still pending.
    act(() => {
      useWorkflowLibraryStore.getState().clearSearchAndFilters()
    })
    expect(input.value).toBe("")
    expect(useWorkflowLibraryStore.getState().query).toBe("")

    // Stale debounced keystroke must not re-apply after clear.
    await new Promise((resolve) => setTimeout(resolve, 260))
    expect(useWorkflowLibraryStore.getState().query).toBe("")
    expect(input.value).toBe("")
  })

  it("toggles density via the settings store", () => {
    render(<WorkflowListToolbar onNewWorkflow={jest.fn()} />)
    fireEvent.click(screen.getByTestId("mobile-workflow-density"))
    expect(saveMock).toHaveBeenCalledWith({ mobileWorkflowView: "compact" })
  })

  it("opens create-folder for the current folder", () => {
    useWorkflowLibraryStore.setState({ currentFolderId: "f1" })
    render(<WorkflowListToolbar onNewWorkflow={jest.fn()} />)
    fireEvent.click(screen.getByTestId("mobile-workflow-new-folder"))
    expect(useWorkflowLibraryStore.getState().createFolderParentId).toBe("f1")
  })

  it("fires onNewWorkflow", () => {
    const onNew = jest.fn()
    render(<WorkflowListToolbar onNewWorkflow={onNew} />)
    fireEvent.click(screen.getByTestId("mobile-workflow-new"))
    expect(onNew).toHaveBeenCalled()
  })
})
