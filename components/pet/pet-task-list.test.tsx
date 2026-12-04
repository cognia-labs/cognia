/** @jest-environment jsdom */
import { fireEvent, render, screen, within } from "@testing-library/react"
import { PetTaskListView } from "./pet-task-list"
import type { PetTaskList } from "@/lib/pet/tasks/task-list"

const LIST: PetTaskList = {
  rows: [
    {
      id: "chat:s1",
      state: "waiting",
      title: "Deploy",
      detail: "Bash",
      at: 3,
      target: { source: "chat", sessionId: "s1" },
    },
    {
      id: "chat:s2",
      state: "failed",
      title: "Migrate",
      at: 2,
      target: { source: "chat", sessionId: "s2" },
    },
    {
      id: "attention:run:r1",
      state: "running",
      title: "Nightly",
      at: 1,
      target: { source: "run", runId: "r1" },
    },
  ],
  total: 5,
}

describe("PetTaskListView", () => {
  it("draws nothing without a published list", () => {
    const { container } = render(<PetTaskListView list={null} onOpen={jest.fn()} />)
    expect(container).toBeEmptyDOMElement()
  })

  it("says when nothing is going on", () => {
    render(<PetTaskListView list={{ rows: [], total: 0 }} onOpen={jest.fn()} />)
    expect(screen.getByTestId("pet-task-list")).toHaveTextContent("Nothing going on right now.")
  })

  it("lists each row with its state and counts the rest", () => {
    render(<PetTaskListView list={LIST} onOpen={jest.fn()} />)
    const list = screen.getByRole("region", { name: "Tasks" })
    const rows = within(list).getAllByRole("button")
    expect(rows.map((row) => row.getAttribute("data-task-state"))).toEqual([
      "waiting",
      "failed",
      "running",
    ])
    expect(rows[0]).toHaveTextContent("Deploy · BashNeeds you")
    expect(rows[0]).toHaveAccessibleName("Open Deploy (Needs you)")
    expect(list).toHaveTextContent("2 more")
  })

  it("opens a row's own place", () => {
    const onOpen = jest.fn()
    render(<PetTaskListView list={LIST} onOpen={onOpen} />)
    fireEvent.click(screen.getByRole("button", { name: "Open Nightly (Running)" }))
    expect(onOpen).toHaveBeenCalledWith({ source: "run", runId: "r1" })
  })
})
