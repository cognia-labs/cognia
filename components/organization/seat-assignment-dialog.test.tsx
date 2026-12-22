/** @jest-environment jsdom */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}(${Object.values(values).join(",")})` : key,
  useFormatter: () => ({ dateTime: (date: Date) => `date(${date.getTime()})` }),
}))

import { CollabError } from "@/lib/collab/client"
import { getNativeSelect } from "@/lib/testing/select-option"
import { SeatAssignmentDialog, type SeatAssignmentDialogProps } from "./seat-assignment-dialog"

const people = new Map([
  ["usr_a", "Ada"],
  ["usr_b", "Bo"],
])

function show(assignWorkspaceSeats: jest.Mock) {
  const onClose = jest.fn()
  const context = {
    orgId: "org_a",
    client: {
      listWorkspaces: async () => [
        { id: "w1", name: "Mercury" },
        { id: "w2", name: "Old", state: "archived" },
      ],
    },
  } as unknown as SeatAssignmentDialogProps["context"]
  render(
    <SeatAssignmentDialog
      admin={{ busy: false, assignWorkspaceSeats }}
      context={context}
      people={people}
      onClose={onClose}
    />
  )
  return onClose
}

it("keeps the lasting member seat as the default", async () => {
  const assign = jest.fn(async () => [])
  show(assign)
  fireEvent.click(await screen.findByRole("checkbox", { name: "Mercury" }))
  expect(screen.queryByRole("checkbox", { name: "Old" })).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "assignConfirm" }))
  await waitFor(() =>
    expect(assign).toHaveBeenCalledWith({
      userIds: ["usr_a", "usr_b"],
      workspaceIds: ["w1"],
      role: "member",
      reason: "reason.assigned",
    })
  )
})

it("gives new seats one role and end, and sorts what came of it (G04)", async () => {
  const now = Date.now()
  const assign = jest.fn(async () => [
    { userId: "usr_a", workspaceId: "w1", status: "existing", role: "maintainer" },
    { userId: "usr_b", workspaceId: "w1", status: "assigned", role: "viewer", expiresAt: 9 },
    {
      userId: "usr_a",
      workspaceId: "w9",
      status: "failed",
      cause: new CollabError(409, "member_paused", "member_paused"),
    },
  ])
  const onClose = show(assign)
  fireEvent.click(await screen.findByRole("checkbox", { name: "Mercury" }))
  fireEvent.change(getNativeSelect(screen.getByLabelText("assignRole")), {
    target: { value: "viewer" },
  })
  await userEvent.click(screen.getByLabelText("assignTerm"))
  await userEvent.click(await screen.findByRole("option", { name: "termDays(90)" }))
  fireEvent.click(screen.getByRole("button", { name: "assignConfirm" }))
  expect(await screen.findByTestId("assign-assigned")).toHaveTextContent(
    "assignSeat(Bo,Mercury,role.viewer,seatEnds(date(9)))"
  )
  const [[sent]] = assign.mock.calls as unknown as [[{ role: string; expiresAt: number }]]
  expect(sent.role).toBe("viewer")
  expect(sent.expiresAt).toBeGreaterThanOrEqual(now + 90 * 86_400_000)
  expect(screen.getByTestId("assign-existing")).toHaveTextContent(
    "assignSeat(Ada,Mercury,role.maintainer,inviteDialog.seatTermNone)"
  )
  expect(screen.getByTestId("assign-failed")).toHaveTextContent(
    "assignFailure(Ada,w9,errors.memberPaused)"
  )
  fireEvent.click(screen.getByRole("button", { name: "inviteDialog.done" }))
  expect(onClose).toHaveBeenCalledWith(true)
})
