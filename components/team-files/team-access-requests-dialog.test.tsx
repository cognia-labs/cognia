import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"

import enFiles from "@/i18n/messages/en/files.json"
import enTeamFiles from "@/i18n/messages/en/teamFiles.json"
import { forgetTeamWorkspaces } from "@/lib/team-files/session"
import { FakeTeamFilesServer } from "@/lib/team-files/testing/fake-team-files-server"
import type { AccessRequestList } from "@/lib/team-files/access-requests"
import type { TeamFileAccessRequest, TeamFileGrant } from "@/types/team-files"

import { TeamAccessRequestsDialog } from "./team-access-requests-dialog"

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

function open(server: FakeTeamFilesServer | null, initialTab?: AccessRequestList) {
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

  it("names a workspace an older server could not answer for", async () => {
    const server = serverWith([{ id: "wait" }])
    server.older = true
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

  it("reads one list however many workspaces there are, a page at a time (P04)", async () => {
    const server = serverWith([{ id: "a" }, { id: "b" }, { id: "c" }])
    server.requestPageSize = 2
    open(server)
    await screen.findByTestId("team-requests-review-list")
    const asked = () => server.requests.filter((request) => request.includes("access-requests"))
    expect(asked()).toEqual(["GET /v1/orgs/org_req/team-files/access-requests?status=pending"])
    expect(screen.getByTestId("team-requests-tab-review")).toHaveTextContent("3")
    expect(screen.getByText("Showing 2 of 3")).toBeInTheDocument()

    server.failNext(1, 503, /access-requests.*cursor/)
    fireEvent.click(screen.getByTestId("team-requests-review-more"))
    expect(await screen.findByRole("alert")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("team-requests-review-more"))
    expect(await screen.findByTestId("team-requests-review-c")).toBeInTheDocument()
    expect(screen.queryByTestId("team-requests-review-more")).toBeNull()

    // A decision takes its own request off the list and leaves the others.
    fireEvent.click(screen.getByTestId("team-access-deny-a"))
    await waitFor(() => expect(screen.queryByTestId("team-requests-review-a")).toBeNull())
    expect(screen.getByTestId("team-requests-review-c")).toBeInTheDocument()
  })

  it("tells what was given from what was asked for, and what is left of it (F03)", async () => {
    const day = 24 * 60 * 60 * 1000
    const later = Date.now() + 30 * day
    const mine = { requesterUserId: ME, requestedPermission: "write", status: "approved" } as const
    const server = serverWith([
      { ...mine, id: "less", grantedPermission: "read", grantedExpiresAt: later, grantId: "g1" },
      { ...mine, id: "back", grantedPermission: "write", grantId: "g2" },
      { ...mine, id: "over", grantedPermission: "read", grantedExpiresAt: day, grantId: "g3" },
      { ...mine, id: "more", grantedPermission: "read", grantId: "g4" },
      { ...mine, id: "unsaid" },
      { ...mine, id: "closed", status: "closed" },
    ])
    server.seedFolder("ws_a", "Finance")
    const grant = (id: string, over: Partial<TeamFileGrant>) =>
      server.grants.set(id, {
        id,
        workspaceId: "ws_a",
        resourceKind: "folder",
        resourceId: "tfd_1",
        granteeUserId: ME,
        permission: "read",
        grantedByUserId: "usr_ada",
        grantedAt: 1,
        ...over,
      })
    grant("g1", { expiresAt: later })
    grant("g2", { permission: "write", revokedAt: 5 * day })
    grant("g3", { expiresAt: day })
    grant("g4", { permission: "write" })
    open(server, "mine")
    expect(await screen.findByTestId("team-requests-mine-less")).toHaveTextContent(
      /Approved.*Asked for: Write/
    )
    const given = (id: string) => screen.getByTestId(`team-requests-given-${id}`)
    expect(given("less")).toHaveTextContent(/^Given: Read, until /)
    expect(given("less").querySelector("span")).toBeNull()
    expect(given("back")).toHaveTextContent(/^Given: Write, no end date.*Taken back on .*1970/)
    expect(given("over")).toHaveTextContent(/Ended on .*1970/)
    expect(given("more")).toHaveTextContent("Changed since. Now: Write, no end date")
    // A server that did not say what was given is not guessed for.
    expect(screen.queryByTestId("team-requests-given-unsaid")).toBeNull()
    expect(screen.getByTestId("team-requests-mine-closed")).toHaveTextContent(
      "It was deleted for good before anyone decided."
    )
  })
})
