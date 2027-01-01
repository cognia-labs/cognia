jest.mock("./plugin-repository-list", () => ({
  PluginRepositoryList: ({
    onSelect,
    startOpen,
  }: {
    onSelect: (file: unknown) => void
    startOpen: boolean
  }) => (
    <button
      data-testid="list"
      data-start-open={startOpen}
      onClick={() => onSelect({ key: "k", groupId: "g", path: "a.c" })}
    />
  ),
}))
jest.mock("./plugin-diff-pane", () => ({
  PluginDiffPane: ({ selection }: { selection: { path: string } }) => (
    <div data-testid="diff">{selection.path}</div>
  ),
}))

import { fireEvent, render, screen } from "@testing-library/react"
import type { PluginRepositories } from "@/hooks/scm/use-plugin-repositories"
import { PluginRepositoriesView } from "./plugin-repositories-view"

const repositories = (rows: unknown[], failures: unknown[] = []) =>
  ({ rows, failures, refresh: jest.fn() }) as unknown as PluginRepositories

const view = (value: PluginRepositories) => (
  <PluginRepositoriesView repositories={value}>
    <p>No folder is open</p>
  </PluginRepositoriesView>
)

describe("PluginRepositoriesView", () => {
  it("is only what the page says while no plugin has anything", () => {
    render(view(repositories([])))
    expect(screen.getByText("No folder is open")).toBeInTheDocument()
    expect(screen.queryByTestId("list")).not.toBeInTheDocument()
  })

  it("puts a picked file where the page's words were, until its repository goes", () => {
    const { rerender } = render(view(repositories([{ key: "k" }])))
    expect(screen.getByTestId("list")).toHaveAttribute("data-start-open", "true")
    expect(screen.getByText("No folder is open")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("list"))
    expect(screen.getByTestId("diff")).toHaveTextContent("a.c")
    expect(screen.queryByText("No folder is open")).not.toBeInTheDocument()

    rerender(view(repositories([{ key: "other" }])))
    expect(screen.queryByTestId("diff")).not.toBeInTheDocument()
    expect(screen.getByText("No folder is open")).toBeInTheDocument()
  })

  it("shows a provider that failed even with no repository of it", () => {
    render(view(repositories([], [{ error: "x" }])))
    expect(screen.getByTestId("list")).toBeInTheDocument()
  })
})
