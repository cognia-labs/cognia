/** @jest-environment jsdom */

import { act, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { useProjectStore } from "@/stores/project/project-store"
import { TaskWorkspaceSelect } from "./task-workspace-select"

beforeEach(() =>
  act(() =>
    useProjectStore.setState({
      projects: [
        { id: "ws_a", name: "Backend" },
        { id: "ws_b", name: "Docs" },
        { id: "ws_old", name: "Archived", isArchived: true },
      ] as never,
    })
  )
)

describe("TaskWorkspaceSelect", () => {
  it("offers every workspace that takes schedules, and none at all", async () => {
    const onChange = jest.fn()
    render(<TaskWorkspaceSelect value="ws_a" onChange={onChange} />)
    const trigger = screen.getByRole("combobox", { name: "Workspace" })
    expect(trigger).toHaveTextContent("Backend")
    await userEvent.click(trigger)
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "Every workspace",
      "Backend",
      "Docs",
    ])
    await userEvent.click(screen.getByRole("option", { name: "Docs" }))
    expect(onChange).toHaveBeenLastCalledWith("ws_b")
    await userEvent.click(trigger)
    await userEvent.click(screen.getByRole("option", { name: "Every workspace" }))
    expect(onChange).toHaveBeenLastCalledWith(null)
  })

  it("names a workspace that is gone instead of showing nothing", () => {
    render(<TaskWorkspaceSelect value="ws_old" onChange={jest.fn()} disabled title="why" />)
    const trigger = screen.getByRole("combobox", { name: "Workspace" })
    expect(trigger).toHaveTextContent("ws_old")
    expect(trigger).toBeDisabled()
    expect(trigger).toHaveAttribute("title", "why")
  })
})
