/** @jest-environment jsdom */

import { useState } from "react"
import { act, fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { EMPTY_ISSUE_FILTER } from "@/lib/issues/board-model"
import { useIssueViewStore } from "@/stores/issues/issue-view-store"
import type { TaskRunCondition } from "@/types/scheduler"

import { conditionsForWorkspace, RunConditionsField } from "./run-conditions-field"

function mount(initial: TaskRunCondition[] = [], workspaceId: string | undefined = "ws") {
  const onChange = jest.fn()
  function Harness() {
    const [value, setValue] = useState(initial)
    return (
      <RunConditionsField
        value={value}
        workspaceId={workspaceId}
        onChange={(next) => {
          onChange(next)
          setValue(next)
        }}
      />
    )
  }
  render(<Harness />)
  return onChange
}
const commits = () => screen.getByRole("switch", { name: "The workspace has new commits" })
const issues = () => screen.getByRole("switch", { name: "An issue is in a view" })

beforeEach(() => useIssueViewStore.getState().reset())

describe("conditionsForWorkspace (W06)", () => {
  it("copies a view's filter again, and keeps nothing for a task in no workspace", () => {
    const { setFilter } = useIssueViewStore.getState()
    setFilter("all", "there", { ...EMPTY_ISSUE_FILTER, issueProjectIds: ["there"] })
    const conditions: TaskRunCondition[] = [
      { kind: "new-commits" },
      { kind: "matching-issues", viewId: "all", filter: { issueProjectIds: ["here"] } },
    ]
    expect(conditionsForWorkspace(conditions, "there")).toEqual([
      { kind: "new-commits" },
      { kind: "matching-issues", viewId: "all", filter: { issueProjectIds: ["there"] } },
    ])
    expect(conditionsForWorkspace(conditions, undefined)).toEqual([])
  })
})

describe("RunConditionsField", () => {
  it("adds and removes each condition by itself", () => {
    const onChange = mount()
    expect(screen.getByRole("group", { name: "Run only when" })).toBeInTheDocument()
    fireEvent.click(commits())
    expect(onChange).toHaveBeenLastCalledWith([{ kind: "new-commits" }])
    fireEvent.click(issues())
    expect(onChange).toHaveBeenLastCalledWith([
      { kind: "new-commits" },
      { kind: "matching-issues", viewId: "all" },
    ])
    fireEvent.click(commits())
    expect(onChange).toHaveBeenLastCalledWith([{ kind: "matching-issues", viewId: "all" }])
  })

  it("explains each condition to a screen reader", () => {
    mount()
    expect(commits()).toHaveAccessibleDescription(/Commits made during a run count as new/)
    expect(issues()).toHaveAccessibleDescription(/Counts open issues/)
  })

  it("copies the filter the chosen view has in this workspace", async () => {
    const { setFilter } = useIssueViewStore.getState()
    setFilter("assigned", "ws", {
      ...EMPTY_ISSUE_FILTER,
      priorities: ["urgent"],
      issueProjectIds: ["here"],
    })
    setFilter("assigned", "elsewhere", {
      ...EMPTY_ISSUE_FILTER,
      priorities: ["urgent"],
      issueProjectIds: ["there"],
    })
    const onChange = mount([{ kind: "matching-issues", viewId: "all" }])
    expect(screen.getByText("No filter")).toBeInTheDocument()
    await userEvent.click(screen.getByRole("combobox", { name: "Issue view" }))
    await userEvent.click(screen.getByRole("option", { name: "Assigned" }))
    expect(onChange).toHaveBeenLastCalledWith([
      {
        kind: "matching-issues",
        viewId: "assigned",
        filter: { priorities: ["urgent"], issueProjectIds: ["here"] },
      },
    ])
    expect(screen.getByText("2 filters")).toBeInTheDocument()
  })

  it("keeps the copy when the board changes, and offers the new filter", () => {
    const kept: TaskRunCondition = {
      kind: "matching-issues",
      viewId: "all",
      filter: { priorities: ["urgent"] },
    }
    const { setFilter } = useIssueViewStore.getState()
    setFilter("all", "ws", { ...EMPTY_ISSUE_FILTER, priorities: ["urgent"] })
    const onChange = mount([kept])
    expect(screen.queryByTestId("scheduler-condition-use-filter")).not.toBeInTheDocument()
    act(() => setFilter("all", "ws", { ...EMPTY_ISSUE_FILTER, priorities: ["low"] }))
    expect(onChange).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "Use the view's current filter" }))
    expect(onChange).toHaveBeenLastCalledWith([{ ...kept, filter: { priorities: ["low"] } }])
  })

  it("offers nothing to a task without a workspace, but lets it drop what it has", () => {
    render(<RunConditionsField value={[{ kind: "new-commits" }]} onChange={jest.fn()} />)
    expect(screen.getByRole("note")).toHaveTextContent("this task has none")
    expect(issues()).toBeDisabled()
    expect(commits()).toBeEnabled()
  })
})
