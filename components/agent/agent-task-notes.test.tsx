import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { AgentTask } from "@/types/agent/agent-task"
import { AgentTaskNotes } from "./agent-task-notes"

const task = {
  id: "task-1",
  agentId: "agent-1",
  comments: [{ id: "c1", author: "user", text: "Check the totals", createdAt: 1 }],
} as unknown as AgentTask

it("says a note is not an instruction, and adds one", async () => {
  const send = jest.fn(async () => ({ ok: true as const }))
  render(<AgentTaskNotes task={task} send={send} />)
  expect(screen.getByText("Check the totals")).toBeInTheDocument()
  const box = screen.getByRole("textbox", { name: "Note" })
  expect(box).toHaveAccessibleDescription("Kept with the task. It is not sent to the Agent.")
  const add = screen.getByRole("button", { name: "Add note" })
  expect(add).toBeDisabled()

  fireEvent.change(box, { target: { value: " Looks right " } })
  fireEvent.click(add)
  await waitFor(() =>
    expect(send).toHaveBeenCalledWith(task, { kind: "comment", text: "Looks right" })
  )
  await waitFor(() => expect(box).toHaveValue(""))
})

it("keeps the text of a note that was not written", async () => {
  const send = jest.fn(async () => ({ ok: false as const, reason: "offline" as const }))
  render(<AgentTaskNotes task={task} send={send} />)
  const box = screen.getByRole("textbox", { name: "Note" })
  fireEvent.change(box, { target: { value: "Looks right" } })
  fireEvent.submit(box)
  await waitFor(() => expect(box).toBeEnabled())
  expect(send).toHaveBeenCalledTimes(1)
  expect(box).toHaveValue("Looks right")
})
