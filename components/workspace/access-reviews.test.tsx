/** @jest-environment jsdom */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { toast } from "sonner"

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock("next-intl", () => ({
  useTranslations: (scope: string) => (key: string, values?: Record<string, unknown>) => {
    const full = scope.endsWith(".accessReviews") ? `accessReviews.${key}` : key
    return values ? `${full}(${Object.values(values).join(",")})` : full
  },
  useFormatter: () => ({ dateTime: (date: Date) => `date(${date.getTime()})` }),
}))
const changeOrgRole = jest.fn(async (..._a: unknown[]) => undefined)
const removeFromWorkspace = jest.fn(async (..._a: unknown[]) => undefined)
const renewWorkspaceSeat = jest.fn(async (..._a: unknown[]) => undefined)
jest.mock("@/lib/collab/membership-admin", () => ({
  changeOrgRole: (...a: unknown[]) => changeOrgRole(...a),
  removeFromWorkspace: (...a: unknown[]) => removeFromWorkspace(...a),
  renewWorkspaceSeat: (...a: unknown[]) => renewWorkspaceSeat(...a),
}))

import { CollabError, type CollabReviewItem } from "@/lib/collab/client"
import { getNativeSelect } from "@/lib/testing/select-option"
import { AccessReviews } from "./access-reviews"

const guest: CollabReviewItem = {
  workspaceId: "w1",
  workspaceName: "Mercury",
  workspaceState: "active",
  userId: "usr_gus",
  displayName: "Gus",
  role: "viewer",
  guest: true,
  grantedAt: 1,
}
const admin: CollabReviewItem = {
  userId: "usr_ada",
  displayName: "Ada",
  role: "admin",
  guest: false,
  grantedAt: 1,
  decidedAt: 7,
  reviewedByUserId: "usr_o",
  reviewedByName: "Olive",
}
const answer = (items: CollabReviewItem[], over: object = {}) => ({
  periodDays: 180,
  items,
  total: items.length,
  nextCursor: null,
  elsewhere: [],
  ...over,
})

function setup(
  client: Record<string, jest.Mock>,
  over: object = {},
  props: Partial<React.ComponentProps<typeof AccessReviews>> = {}
) {
  const context = {
    orgId: "org_a",
    userId: "usr_me",
    client: { baseUrl: "b", ...client },
  }
  const state = {
    status: "ready",
    workspaceId: "w1",
    canManageWorkspace: true,
    canManageOrg: false,
    context,
    ...over,
  } as unknown as React.ComponentProps<typeof AccessReviews>["admin"]
  return { context, ...render(<AccessReviews admin={state} {...props} />) }
}
const ORG_PAGE = { workspaceId: null, canManageWorkspace: false, canManageOrg: true }
const type = (row: HTMLElement, reason: string) =>
  fireEvent.change(within(row).getByRole("textbox"), { target: { value: reason } })
const press = (row: HTMLElement, name: string) =>
  fireEvent.click(within(row).getByRole("button", { name }))

beforeEach(() => jest.clearAllMocks())

it("asks nothing for somebody who manages nobody, and is silent when nothing waits", async () => {
  const listAccessReviews = jest.fn(async () => answer([]))
  setup({ listAccessReviews }, { canManageWorkspace: false })
  expect(listAccessReviews).not.toHaveBeenCalled()
  setup({ listAccessReviews })
  await waitFor(() => expect(listAccessReviews).toHaveBeenCalled())
  expect(screen.queryByTestId("access-reviews")).toBeNull()
})

it("keeps an access only with a reason, as the role shown, then reads again", async () => {
  const listAccessReviews = jest
    .fn()
    .mockResolvedValueOnce(answer([guest]))
    .mockResolvedValue(answer([]))
  const confirmAccessReview = jest.fn(async () => undefined)
  const onChanged = jest.fn()
  setup({ listAccessReviews, confirmAccessReview }, {}, { onChanged })
  const row = await screen.findByTestId("access-review-w1-usr_gus")
  expect(row).toHaveTextContent("Gus accessReviews.seatHere(role.viewer) · accessReviews.guest")
  type(row, "  ")
  for (const name of ["keep", "limit", "remove"]) {
    expect(within(row).getByRole("button", { name: `accessReviews.${name}` })).toBeDisabled()
  }
  type(row, " still on the project ")
  press(row, "accessReviews.keep")
  await waitFor(() =>
    expect(confirmAccessReview).toHaveBeenCalledWith("org_a", {
      workspaceId: "w1",
      userId: "usr_gus",
      role: "viewer",
      reason: "still on the project",
    })
  )
  await waitFor(() => expect(screen.queryByTestId("access-reviews")).toBeNull())
  // Nobody's seat changed, so the page around it has nothing to re-read.
  expect(onChanged).not.toHaveBeenCalled()
})

it("gives a seat an end against the one that was shown, and removes one only after a confirm", async () => {
  const listAccessReviews = jest.fn(async () => answer([guest]))
  const onChanged = jest.fn()
  const { context } = setup({ listAccessReviews }, {}, { onChanged })
  const row = await screen.findByTestId("access-review-w1-usr_gus")
  type(row, "done soon")
  press(row, "accessReviews.limit")
  // "Set an end" never submits a seat without one (A02).
  fireEvent.click(await screen.findByTestId("workspace-renew-seat-term"))
  expect(await screen.findByRole("option", { name: "termDays(30)" })).toBeInTheDocument()
  expect(screen.queryByRole("option", { name: "termNone" })).toBeNull()
  fireEvent.click(screen.getByRole("option", { name: "termDays(90)" }))
  fireEvent.click(await screen.findByTestId("workspace-renew-seat-confirm"))
  await waitFor(() =>
    expect(renewWorkspaceSeat).toHaveBeenCalledWith(context, {
      workspaceId: "w1",
      userId: "usr_gus",
      expiresAt: expect.any(Number),
      expectedExpiresAt: null,
      reason: "done soon",
    })
  )
  await waitFor(() => expect(screen.queryByTestId("workspace-renew-seat")).toBeNull())
  press(row, "accessReviews.remove")
  expect(removeFromWorkspace).not.toHaveBeenCalled()
  fireEvent.click(await screen.findByTestId("access-review-end-confirm"))
  await waitFor(() =>
    expect(removeFromWorkspace).toHaveBeenCalledWith(context, {
      workspaceId: "w1",
      userId: "usr_gus",
      reason: "done soon",
    })
  )
  await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(2))
})

it("offers an organization role one step down, and says who kept it last", async () => {
  const owner: CollabReviewItem = {
    ...guest,
    workspaceId: undefined,
    userId: "usr_o",
    displayName: "",
    role: "owner",
    guest: false,
  }
  const archived: CollabReviewItem = {
    ...guest,
    workspaceId: "w1",
    workspaceState: "archived",
    role: "viewer",
  }
  const onExplain = jest.fn()
  const { context } = setup(
    { listAccessReviews: jest.fn(async () => answer([admin, owner, archived])) },
    ORG_PAGE,
    { onExplain }
  )
  const row = await screen.findByTestId("access-review-org-usr_ada")
  expect(row).toHaveTextContent("Ada orgRole.admin")
  expect(row).toHaveTextContent("accessReviews.kept(Olive,date(7))")
  expect(within(row).queryByRole("button", { name: "accessReviews.limit" })).toBeNull()
  press(row, "accessReviews.explain(Ada)")
  expect(onExplain).toHaveBeenCalledWith({ userId: "usr_ada", name: "Ada" })
  type(row, "moved teams")
  press(row, "accessReviews.demoteAdmin")
  fireEvent.click(await screen.findByTestId("access-review-end-confirm"))
  await waitFor(() =>
    expect(changeOrgRole).toHaveBeenCalledWith(context, {
      userId: "usr_ada",
      role: "member",
      reason: "moved teams",
    })
  )
  const own = screen.getByTestId("access-review-org-usr_o")
  expect(own).toHaveTextContent("usr_o orgRole.owner")
  expect(within(own).getByRole("button", { name: "accessReviews.demoteOwner" })).toBeInTheDocument()
  // An archived workspace takes no new end; its seats can still go.
  const closed = screen.getByTestId("access-review-w1-usr_gus")
  expect(closed).toHaveTextContent("accessReviews.seat(role.viewer,Mercury)")
  type(closed, "r")
  expect(within(closed).getByRole("button", { name: "accessReviews.limit" })).toBeDisabled()
  expect(within(closed).getByRole("button", { name: "accessReviews.remove" })).toBeEnabled()
})

it("lets an organization manager switch the review on and off, with nothing waiting", async () => {
  const listAccessReviews = jest.fn(async () => answer([], { periodDays: null }))
  const setAccessReviewPolicy = jest.fn(async () => undefined)
  setup({ listAccessReviews, setAccessReviewPolicy }, ORG_PAGE)
  const select = getNativeSelect(
    await screen.findByRole("combobox", { name: "accessReviews.period" })
  )
  expect(select).toHaveValue("off")
  fireEvent.change(select, { target: { value: "90" } })
  await waitFor(() =>
    expect(setAccessReviewPolicy).toHaveBeenCalledWith("org_a", {
      periodDays: 90,
      reason: "accessReviews.periodReason",
    })
  )
  await waitFor(() => expect(listAccessReviews).toHaveBeenCalledTimes(2))
})

it("shows the access as it is now when it moved, and keeps the reason typed", async () => {
  const listAccessReviews = jest
    .fn()
    .mockResolvedValueOnce(answer([guest]))
    .mockResolvedValue(answer([{ ...guest, role: "member" }]))
  const confirmAccessReview = jest.fn(async () => {
    throw new CollabError(409, "review_subject_changed", "review_subject_changed")
  })
  setup({ listAccessReviews, confirmAccessReview })
  const row = await screen.findByTestId("access-review-w1-usr_gus")
  type(row, "ok")
  press(row, "accessReviews.keep")
  await waitFor(() =>
    expect(toast.error).toHaveBeenCalledWith("toast.failed", {
      description: "errors.reviewSubjectChanged",
    })
  )
  await waitFor(() => expect(row).toHaveTextContent("accessReviews.seatHere(role.member)"))
  expect(within(row).getByRole("textbox")).toHaveValue("ok")
})

it("says when the list is from before a failed read, and nothing on a server without reviews", async () => {
  const listAccessReviews = jest
    .fn()
    .mockResolvedValueOnce(answer([guest]))
    .mockRejectedValue(new CollabError(500, "down"))
  setup({ listAccessReviews, confirmAccessReview: jest.fn(async () => undefined) })
  const row = await screen.findByTestId("access-review-w1-usr_gus")
  type(row, "ok")
  press(row, "accessReviews.keep")
  expect(await screen.findByTestId("access-reviews-stale")).toHaveTextContent("errors.server(down)")
  expect(screen.getByTestId("access-review-w1-usr_gus")).toBeInTheDocument()

  const missing = jest.fn(async () => {
    throw new CollabError(404, "not found")
  })
  const { container } = setup({ listAccessReviews: missing }, ORG_PAGE)
  await waitFor(() => expect(missing).toHaveBeenCalled())
  await waitFor(() => expect(container).toBeEmptyDOMElement())
  setup({
    listAccessReviews: jest.fn(async () => {
      throw new CollabError(503, "busy")
    }),
  })
  expect(await screen.findByTestId("access-reviews-error")).toHaveTextContent("errors.server(busy)")
})

it("counts everything that waits, and reaches the rest (A09)", async () => {
  const listAccessReviews = jest.fn(async (_org: string, { cursor }: { cursor?: string }) =>
    cursor
      ? answer([{ ...guest, userId: "usr_z", displayName: "Zoe" }], { total: 201 })
      : answer([guest], { total: 201, nextCursor: "p2" })
  )
  setup({ listAccessReviews })
  expect(await screen.findByText("accessReviews.title(201)")).toBeInTheDocument()
  expect(screen.getByText("accessReviews.more(1,201)")).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "serverList.loadMore" }))
  expect(await screen.findByTestId("access-review-w1-usr_z")).toBeInTheDocument()
  expect(screen.getByTestId("access-review-w1-usr_gus")).toBeInTheDocument()
})

it("points at the other workspaces that wait for the same maintainer (A13)", async () => {
  setup({
    listAccessReviews: jest.fn(async () =>
      answer([], {
        elsewhere: [
          { workspaceId: "w2", workspaceName: "Venus", count: 3 },
          { workspaceId: "w3", workspaceName: "", count: 1 },
        ],
      })
    ),
  })
  expect(
    await screen.findByRole("link", { name: "accessReviews.elsewhereLink(Venus,3)" })
  ).toHaveAttribute("href", expect.stringMatching(/id=w2&review=access#access-reviews$/))
  expect(
    screen.getByRole("link", { name: "accessReviews.elsewhereLink(w3,1)" })
  ).toBeInTheDocument()
})
