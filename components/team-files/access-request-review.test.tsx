import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"

import enTeamFiles from "@/i18n/messages/en/teamFiles.json"
import type { TeamFileAccessRequest } from "@/types/team-files"

import { AccessRequestReview } from "./access-request-review"

const REQUEST: TeamFileAccessRequest = {
  id: "r1",
  workspaceId: "ws_1",
  resourceKind: "folder",
  resourceId: "tfd_1",
  resourcePath: "Finance",
  requesterUserId: "usr_bob",
  requestedPermission: "write",
  reason: "Q4 audit",
  status: "pending",
  createdAt: 1,
  updatedAt: 1,
}

function setup(
  props: { requesterName?: string; busy?: boolean; request?: TeamFileAccessRequest } = {}
) {
  const onDecide = jest.fn()
  render(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ teamFiles: enTeamFiles }}>
      <AccessRequestReview request={REQUEST} busy={false} onDecide={onDecide} {...props} />
    </NextIntlClientProvider>
  )
  return onDecide
}

describe("AccessRequestReview (G03)", () => {
  it("grants what was asked for unless the reviewer changes it", () => {
    const onDecide = setup({ requesterName: "Bob" })
    expect(screen.getByText("Bob")).toBeInTheDocument()
    expect(screen.getByText("Q4 audit")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("team-access-approve-r1"))
    expect(onDecide).toHaveBeenCalledWith({ decision: "approve", permission: "write" })
  })

  it("carries a narrower permission, an end date and a note", async () => {
    const user = userEvent.setup()
    const onDecide = setup()
    // No name known yet: the id still says whose request it is.
    expect(screen.getByText("usr_bob")).toBeInTheDocument()
    await user.click(screen.getByTestId("team-access-review-options-r1"))
    await user.click(screen.getByTestId("team-access-review-permission-r1"))
    await user.click(await screen.findByRole("option", { name: "Read" }))
    await user.click(screen.getByTestId("team-access-review-expiry-r1"))
    await user.click(await screen.findByRole("option", { name: "30 days" }))
    await user.type(screen.getByTestId("team-access-review-note-r1"), " Until the audit ends ")
    const before = Date.now()
    await user.click(screen.getByTestId("team-access-approve-r1"))
    const [decision] = onDecide.mock.calls[0]
    expect(decision).toMatchObject({
      decision: "approve",
      permission: "read",
      note: "Until the audit ends",
    })
    expect(decision.expiresAt).toBeGreaterThanOrEqual(before + 30 * 86_400_000)
  })

  it("sends a refusal with its reason and nothing about a grant", () => {
    const onDecide = setup()
    fireEvent.click(screen.getByTestId("team-access-review-options-r1"))
    fireEvent.change(screen.getByTestId("team-access-review-note-r1"), {
      target: { value: "Ask Ada" },
    })
    fireEvent.click(screen.getByTestId("team-access-deny-r1"))
    expect(onDecide).toHaveBeenCalledWith({ decision: "deny", note: "Ask Ada" })
  })

  it("holds both answers while one is on its way", () => {
    setup({ busy: true })
    expect(screen.getByTestId("team-access-approve-r1")).toBeDisabled()
    expect(screen.getByTestId("team-access-deny-r1")).toBeDisabled()
  })

  it("cannot let anybody into what is in the Trash or gone, only deny it (F05)", () => {
    const onDecide = setup({ request: { ...REQUEST, resourceTrashed: true } })
    expect(screen.getByTestId("team-access-approve-r1")).toBeDisabled()
    expect(screen.getByTestId("team-access-unavailable-r1")).toHaveTextContent("in the Trash")
    fireEvent.click(screen.getByTestId("team-access-deny-r1"))
    expect(onDecide).toHaveBeenCalledWith({ decision: "deny" })
  })
})

it("says an asked-for file is no longer there (F05)", () => {
  setup({ request: { ...REQUEST, resourcePath: undefined } })
  expect(screen.getByTestId("team-access-approve-r1")).toBeDisabled()
  expect(screen.getByTestId("team-access-unavailable-r1")).toHaveTextContent("no longer there")
})
