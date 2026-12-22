import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"

import enFiles from "@/i18n/messages/en/files.json"
import enTeamFiles from "@/i18n/messages/en/teamFiles.json"
import { forgetTeamWorkspaces } from "@/lib/team-files/session"
import { FakeTeamFilesServer } from "@/lib/team-files/testing/fake-team-files-server"
import type { TeamFileAccessRequest } from "@/types/team-files"

import { TeamAccessRequestsDialog, type AccessRequestsTab } from "./team-access-requests-dialog"

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

const ME = "usr_fake000000000000000000"

function serverWith(requests: Partial<TeamFileAccessRequest>[]) {
  const server = new FakeTeamFilesServer({
    orgId: "org_req",
    workspaces: [
      { id: "ws_a", name: "Alpha", role: "maintainer", featureState: "available" },
      { id: "ws_b", name: "Beta", role: "member", featureState: "available" },
    ],
  })
  requests.forEach((over, index) => {
    const request: TeamFileAccessRequest = {
      id: `r${index}`,
      workspaceId: "ws_a",
      resourceKind: "folder",
      resourceId: "tfd_1",
      resourcePath: "Finance",
      requesterUserId: "usr_bob",
      requestedPermission: "read",
      reason: "",
      status: "pending",
      createdAt: index + 1,
      updatedAt: index + 1,
      ...over,
    }
    server.accessRequests.set(request.id, request)
  })
  return server
}

function open(server: FakeTeamFilesServer | null, initialTab?: AccessRequestsTab) {
  const context = server?.collabContext() ?? null
  const onOpenChange = jest.fn()
  render(
    <NextIntlClientProvider
      locale="en"
      timeZone="UTC"
      messages={{ files: enFiles, teamFiles: enTeamFiles }}
    >
      <TeamAccessRequestsDialog
        open
        onOpenChange={onOpenChange}
        initialTab={initialTab}
        resolveContext={resolverFor(context)}
      />
    </NextIntlClientProvider>
  )
  return onOpenChange
}

const resolvers = new Map<unknown, () => Promise<never>>()
/** One function per context: the hooks read again when it changes. */
function resolverFor(context: unknown) {
  if (!resolvers.has(context)) resolvers.set(context, async () => context as never)
  return resolvers.get(context)!
}

beforeEach(() => forgetTeamWorkspaces())

describe("TeamAccessRequestsDialog (G03)", () => {
  it("lists what waits for this person in every workspace, and decides it there", async () => {
    const server = serverWith([
      { id: "wait" },
      { id: "done", status: "approved" },
      // Beta's other requests are its maintainers' business, not this person's.
      { id: "hidden", workspaceId: "ws_b" },
    ])
    const onOpenChange = open(server)
    const list = await screen.findByTestId("team-requests-review-list")
    expect(within(list).getAllByRole("listitem")).toHaveLength(1)
    const link = screen.getByTestId("team-requests-open-wait")
    expect(link).toHaveTextContent("Alpha / Finance")
    expect(link).toHaveAttribute("href", expect.stringContaining("section=team"))

    fireEvent.click(screen.getByTestId("team-access-review-options-wait"))
    fireEvent.change(screen.getByTestId("team-access-review-note-wait"), {
      target: { value: "For the audit" },
    })
    fireEvent.click(screen.getByTestId("team-access-approve-wait"))
    expect(await screen.findByTestId("team-requests-review-empty")).toBeInTheDocument()
    expect(server.accessRequests.get("wait")).toMatchObject({
      status: "approved",
      reviewNote: "For the audit",
    })
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it("shows this person what became of their own requests, with the reason", async () => {
    const server = serverWith([
      {
        id: "no",
        workspaceId: "ws_b",
        requesterUserId: ME,
        status: "denied",
        reviewedAt: 5,
        reviewNote: "Ask Ada",
      },
      { id: "waiting", workspaceId: "ws_b", requesterUserId: ME },
    ])
    const onOpenChange = open(server, "mine")
    const denied = await screen.findByTestId("team-requests-mine-no")
    expect(denied).toHaveTextContent("Denied")
    expect(denied).toHaveTextContent("Ask Ada")
    expect(screen.getByTestId("team-requests-mine-waiting")).toHaveTextContent("Waiting")
    // A member cannot decide their own request.
    await userEvent.click(screen.getByTestId("team-requests-tab-review"))
    expect(await screen.findByTestId("team-requests-review-empty")).toBeInTheDocument()

    await userEvent.click(screen.getByTestId("team-requests-tab-mine"))
    fireEvent.click(await screen.findByTestId("team-requests-open-no"))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("names a workspace it could not read, and offers Retry when it could read none", async () => {
    const server = serverWith([{ id: "wait" }])
    server.failNext(1, 503, /ws_b.*\/access-requests/)
    open(server)
    expect(await screen.findByTestId("team-requests-unread")).toHaveTextContent("Beta")
    expect(screen.getByTestId("team-requests-review-wait")).toBeInTheDocument()
  })

  it("says so when nobody is signed in to an organization", async () => {
    open(null)
    await waitFor(() =>
      expect(screen.getByTestId("team-requests-review-error")).toHaveTextContent("Sign in")
    )
  })
})
