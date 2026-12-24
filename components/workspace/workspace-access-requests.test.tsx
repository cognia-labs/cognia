/** @jest-environment jsdom */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { toast } from "sonner"

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}(${Object.values(values).join(",")})` : key,
  useFormatter: () => ({ dateTime: (date: Date) => `date(${date.getTime()})` }),
}))

import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { CollabError, type CollabAccessRequest } from "@/lib/collab/client"
import { publishCollabAccessSignal } from "@/lib/collab/feed"
import { getNativeSelect } from "@/lib/testing/select-option"
import { WorkspaceAccessRequests } from "./workspace-access-requests"

const request = (over: Partial<CollabAccessRequest> = {}): CollabAccessRequest => ({
  id: "war_1",
  orgId: "org_a",
  workspaceId: "w1",
  requesterUserId: "usr_pat",
  requesterName: "Pat",
  requestedRole: "member",
  note: "joining the launch",
  status: "pending",
  decidedByUserId: null,
  decisionReason: null,
  grantedRole: null,
  grantedExpiresAt: null,
  createdAt: 1,
  updatedAt: 1,
  ...over,
})

const page = (requests: CollabAccessRequest[], over: object = {}) => ({
  requests,
  total: requests.length,
  nextCursor: null,
  ...over,
})

function admin(client: Record<string, jest.Mock>, over: object = {}) {
  return {
    status: "ready",
    workspaceId: "w1",
    canManageWorkspace: true,
    canManageOrg: false,
    authority: { actions: new Set(["workspace.members.manage"]), via: "membership" },
    context: { orgId: "org_a", userId: "usr_ada", client: { baseUrl: "b", ...client } },
    ...over,
  } as unknown as React.ComponentProps<typeof WorkspaceAccessRequests>["admin"]
}

beforeEach(() => jest.clearAllMocks())

it("reads nothing for somebody who cannot decide, and stays silent when nobody waits", async () => {
  const listAccessRequests = jest.fn(async () => page([]))
  const { rerender } = render(
    <WorkspaceAccessRequests admin={admin({ listAccessRequests }, { canManageWorkspace: false })} />
  )
  expect(listAccessRequests).not.toHaveBeenCalled()
  rerender(<WorkspaceAccessRequests admin={admin({ listAccessRequests })} />)
  await waitFor(() => expect(listAccessRequests).toHaveBeenCalled())
  expect(screen.queryByTestId("workspace-access-requests")).toBeNull()
})

it("approves with the role and end chosen here, then reads the list again", async () => {
  const listAccessRequests = jest
    .fn()
    .mockResolvedValueOnce(page([request()]))
    .mockResolvedValue(page([]))
  const reviewAccessRequest = jest.fn(async () => request({ status: "approved" }))
  const onReviewed = jest.fn()
  jest.spyOn(Date, "now").mockReturnValue(1_000)
  try {
    render(
      <WorkspaceAccessRequests
        admin={admin({ listAccessRequests, reviewAccessRequest })}
        onReviewed={onReviewed}
      />
    )
    const row = await screen.findByTestId("access-request-war_1")
    expect(row).toHaveTextContent("Pat accessRequests.asks(role.member)")
    expect(row).toHaveTextContent("joining the launch")
    const role = screen.getByRole("combobox", { name: "accessRequests.roleAria(Pat)" })
    expect(getNativeSelect(role)).toHaveValue("member")
    // A maintainer seats below maintainer only.
    expect([...getNativeSelect(role).options].map((option) => option.value)).toEqual([
      "member",
      "viewer",
    ])
    fireEvent.change(getNativeSelect(role), { target: { value: "viewer" } })
    await userEvent.click(screen.getByRole("combobox", { name: "accessRequests.termAria(Pat)" }))
    await userEvent.click(await screen.findByRole("option", { name: "termDays(30)" }))
    fireEvent.click(screen.getByRole("button", { name: "accessRequests.approve" }))
    await waitFor(() =>
      expect(reviewAccessRequest).toHaveBeenCalledWith("org_a", "war_1", {
        decision: "approve",
        role: "viewer",
        expiresAt: 1_000 + 30 * 86_400_000,
        reason: "accessRequests.reasonApproved",
      })
    )
    await waitFor(() => expect(screen.queryByTestId("workspace-access-requests")).toBeNull())
    expect(onReviewed).toHaveBeenCalledTimes(1)
  } finally {
    jest.restoreAllMocks()
  }
})

it("denies with the reason typed, and explains a request somebody else settled", async () => {
  const listAccessRequests = jest.fn(async () => page([request({ requesterName: "" })]))
  const reviewAccessRequest = jest.fn(async () => {
    throw new CollabError(409, "request_already_resolved", "request_already_resolved")
  })
  render(
    <WorkspaceAccessRequests
      admin={admin(
        { listAccessRequests, reviewAccessRequest },
        { workspaceId: null, canManageOrg: true, authority: { actions: new Set(), via: null } }
      )}
      workspaceName={(id) => `name-of-${id}`}
    />
  )
  // An organization's list says which workspace, and falls back to the id.
  expect(await screen.findByTestId("access-request-war_1")).toHaveTextContent(
    "usr_pat accessRequests.asksIn(role.member,name-of-w1)"
  )
  const role = screen.getByRole("combobox", { name: "accessRequests.roleAria(usr_pat)" })
  expect(getNativeSelect(role).options).toHaveLength(3)
  fireEvent.change(screen.getByRole("textbox"), { target: { value: " not now " } })
  fireEvent.click(screen.getByRole("button", { name: "accessRequests.deny" }))
  await waitFor(() =>
    expect(reviewAccessRequest).toHaveBeenCalledWith("org_a", "war_1", {
      decision: "deny",
      reason: "not now",
    })
  )
  await waitFor(() =>
    expect(toast.error).toHaveBeenCalledWith("toast.failed", {
      description: "errors.requestResolved",
    })
  )
  expect(listAccessRequests).toHaveBeenCalledTimes(2)
})

it("says when the list cannot be read", async () => {
  const listAccessRequests = jest.fn(async () => {
    throw new CollabError(500, "down")
  })
  render(<WorkspaceAccessRequests admin={admin({ listAccessRequests })} />)
  expect(await screen.findByTestId("access-requests-error")).toHaveTextContent(
    "accessRequests.failed(errors.server(down))"
  )
})

it("counts everybody who waits, and reaches the rest (A05)", async () => {
  const listAccessRequests = jest.fn(async (_org: string, { cursor }: { cursor?: string }) =>
    cursor
      ? page([request({ id: "war_z" })], { total: 201 })
      : page([request()], { total: 201, nextCursor: "p2" })
  )
  render(<WorkspaceAccessRequests admin={admin({ listAccessRequests })} />)
  expect(await screen.findByText("accessRequests.title(201)")).toBeInTheDocument()
  expect(screen.getByText("accessRequests.more(1,201)")).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "serverList.loadMore" }))
  expect(await screen.findByTestId("access-request-war_z")).toBeInTheDocument()
})

it("says when its rows are from before a failed read, and when nobody was waiting (A06)", async () => {
  const failing = (first: CollabAccessRequest[]) =>
    jest.fn().mockResolvedValueOnce(page(first)).mockRejectedValue(new CollabError(500, "down"))
  const reviewAccessRequest = jest.fn(async () => request())
  const { unmount } = render(
    <WorkspaceAccessRequests
      admin={admin({ listAccessRequests: failing([request()]), reviewAccessRequest })}
    />
  )
  fireEvent.click(await screen.findByRole("button", { name: "accessRequests.deny" }))
  expect(await screen.findByTestId("access-requests-stale")).toHaveTextContent(
    "errors.server(down)"
  )
  expect(screen.getByTestId("access-request-war_1")).toBeInTheDocument()
  unmount()

  const listAccessRequests = failing([])
  render(<WorkspaceAccessRequests admin={admin({ listAccessRequests })} />)
  await waitFor(() => expect(listAccessRequests).toHaveBeenCalled())
  act(() =>
    publishCollabAccessSignal(getActiveAccountId(), {
      reason: "changed",
      entity: "access_request",
    })
  )
  // An empty list that could not be read again no longer means nobody waits.
  expect(await screen.findByTestId("access-requests-error")).toBeInTheDocument()
})
