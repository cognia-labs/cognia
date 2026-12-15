import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { GrantedWorkspaceHistory } from "./granted-workspace-history"

it("keeps both page cursors scoped and renders message text without a chat runtime", async () => {
  const read = jest
    .fn()
    .mockResolvedValueOnce({ items: [{ id: "s1", at: 1, text: "First" }], nextPageToken: "list2" })
    .mockResolvedValueOnce({ items: [{ id: "s2", at: 2, text: "" }] })
    .mockResolvedValueOnce({
      items: [{ id: "m1", at: 3, role: "user", text: "Hello" }],
      nextPageToken: "messages2",
    })
    .mockResolvedValueOnce({
      items: [{ id: "m2", at: 4, role: "assistant", text: "<b>World</b>" }],
    })
    .mockResolvedValueOnce({ items: [] })
  render(<GrantedWorkspaceHistory workspaceId="root" read={read} />)
  await userEvent.click(await screen.findByRole("button", { name: "Load more" }))
  await userEvent.click(await screen.findByRole("button", { name: /Conversation s2/ }))
  expect(await screen.findByText("Hello")).toBeVisible()
  await userEvent.click(await screen.findByRole("button", { name: "Load more" }))
  expect(await screen.findByText("<b>World</b>")).toBeVisible()
  expect(read.mock.calls).toEqual([
    ["root", null, undefined],
    ["root", null, "list2"],
    ["root", "s2", undefined],
    ["root", "s2", "messages2"],
  ])
  await userEvent.click(screen.getByRole("button", { name: "Conversations" }))
  expect(await screen.findByText("No conversations are available in this folder.")).toBeVisible()
})

it("drops a previous page on a failed continuation and retries from the first page", async () => {
  const read = jest
    .fn()
    .mockResolvedValueOnce({ items: [{ id: "s", at: 1, text: "Old title" }], nextPageToken: "p2" })
    .mockRejectedValueOnce(new Error("forbidden"))
    .mockResolvedValueOnce({ items: [{ id: "new", at: 2, text: "New title" }] })
  render(<GrantedWorkspaceHistory workspaceId="root" read={read} />)
  await userEvent.click(await screen.findByRole("button", { name: "Load more" }))
  expect(await screen.findByRole("alert")).toBeVisible()
  expect(screen.queryByText("Old title")).toBeNull()
  await userEvent.click(screen.getByRole("button", { name: "Try again" }))
  expect(await screen.findByText("New title")).toBeVisible()
  expect(read).toHaveBeenLastCalledWith("root", null, undefined)
})
