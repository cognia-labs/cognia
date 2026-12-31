import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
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
  const box = screen.getByRole("textbox", { name: "Leave a note" })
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
  const box = screen.getByRole("textbox", { name: "Leave a note" })
  fireEvent.change(box, { target: { value: "Looks right" } })
  fireEvent.submit(box)
  await waitFor(() => expect(box).toBeEnabled())
  expect(send).toHaveBeenCalledTimes(1)
  expect(box).toHaveValue("Looks right")
})

/** Pick what the words are for, by the keyboard: Radix opens its list on a key as on a press. */
async function pick(option: string) {
  const user = userEvent.setup()
  screen.getByRole("combobox", { name: "What to do with it" }).focus()
  await user.keyboard("{Enter}")
  await user.click(await screen.findByRole("option", { name: option }))
}

it("sends a message to the Agent that works on the task now", async () => {
  const running = { ...task, status: "in_progress", activeAttemptId: "attempt-1" } as AgentTask
  const send = jest.fn(async () => ({ ok: true as const }))
  const view = render(<AgentTaskNotes task={running} send={send} />)
  await pick("Send to the Agent now")
  const box = screen.getByRole("textbox", { name: "Send to the Agent now" })
  expect(box).toHaveAccessibleDescription(/reads it while it works/)
  fireEvent.change(box, { target: { value: "Skip the tests" } })
  fireEvent.click(screen.getByRole("button", { name: "Send" }))
  await waitFor(() =>
    expect(send).toHaveBeenCalledWith(running, {
      kind: "comment",
      text: "Skip the tests",
      sendTo: "agent",
    })
  )

  // It ended while the next one is written: never sent as something else.
  await waitFor(() => expect(box).toBeEnabled())
  fireEvent.change(box, { target: { value: "One more" } })
  view.rerender(<AgentTaskNotes task={{ ...task, status: "review" } as AgentTask} send={send} />)
  expect(screen.getByRole("button", { name: "Send" })).toBeDisabled()
  expect(box).toHaveAccessibleDescription(/No Agent is taking messages/)
  fireEvent.submit(box)
  expect(send).toHaveBeenCalledTimes(1)
})

it.each([
  ["no attempt runs", { status: "pending" }],
  [
    "the attempt is being stopped",
    { status: "in_progress", activeAttemptId: "attempt-1", pauseRequestedAt: 5 },
  ],
])("cannot send to the Agent while %s, but keeps words for the next attempt", async (_, over) => {
  const row = { ...task, ...over } as AgentTask
  const send = jest.fn(async () => ({ ok: true as const }))
  render(<AgentTaskNotes task={row} send={send} />)
  const user = userEvent.setup()
  screen.getByRole("combobox").focus()
  await user.keyboard("{Enter}")
  expect(await screen.findByRole("option", { name: "Send to the Agent now" })).toHaveAttribute(
    "aria-disabled",
    "true"
  )
  await user.click(screen.getByRole("option", { name: "Keep for the next attempt" }))
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Use the new API" } })
  fireEvent.click(screen.getByRole("button", { name: "Keep" }))
  await waitFor(() =>
    expect(send).toHaveBeenCalledWith(row, {
      kind: "comment",
      text: "Use the new API",
      sendTo: "next",
    })
  )
})

it("shows what became of each message", () => {
  const comments = [
    { id: "c1", author: "user", text: "A note", createdAt: 1 },
    {
      id: "c0",
      author: "agent",
      text: "Mind the units",
      createdAt: 1,
      sentTo: "agent",
      attemptId: "a0",
    },
    { id: "c2", author: "user", text: "Now", createdAt: 2, sentTo: "agent", attemptId: "a1" },
    { id: "c3", author: "user", text: "Later", createdAt: 3, sentTo: "next" },
    { id: "c4", author: "user", text: "Done", createdAt: 4, sentTo: "next", attemptId: "a2" },
  ] as AgentTask["comments"]
  render(<AgentTaskNotes task={{ ...task, comments }} send={jest.fn()} />)
  expect(screen.getByText("A note")).toHaveTextContent(/^A note$/)
  const [fromAssistant, fromPerson] = screen.getAllByTestId("agent-task-message-agent")
  expect(fromAssistant).toHaveTextContent(/^From the assistant · Sent to the Agent/)
  expect(fromPerson).toHaveTextContent(/^Sent to the Agent/)
  expect(screen.getByTestId("agent-task-message-waiting")).toHaveTextContent("Waits for")
  expect(screen.getByTestId("agent-task-message-taken")).toHaveTextContent("Given to an attempt")
})
