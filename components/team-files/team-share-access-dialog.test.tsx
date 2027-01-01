import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { toast } from "sonner"

import enFiles from "@/i18n/messages/en/files.json"
import enTeamFiles from "@/i18n/messages/en/teamFiles.json"
import { notifyCollabScopeChanged } from "@/lib/collab/scope-events"
import { TeamFilesClient } from "@/lib/team-files/client"
import { forgetTeamWorkspaces } from "@/lib/team-files/session"
import { FakeTeamFilesServer } from "@/lib/team-files/testing/fake-team-files-server"

import { TeamShareAccessDialog } from "./team-share-access-dialog"

jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}))

const ORG = "org_acl"
const WS = "ws_design"

describe("TeamShareAccessDialog (F11b)", () => {
  beforeEach(() => {
    forgetTeamWorkspaces()
  })

  it("toggles restricted folder, grants & revokes recipient access, and approves access requests", async () => {
    const user = userEvent.setup()
    const server = new FakeTeamFilesServer({
      orgId: ORG,
      workspaces: [{ id: WS, name: "Design", role: "maintainer", featureState: "available" }],
    })
    server.recipients.push({ userId: "usr_bob", displayName: "Bob" })
    const client = new TeamFilesClient({ transport: server.personTransport(), orgId: ORG })
    const folder = await client.createFolder(WS, { path: "Finance" })
    const req = await client.createAccessRequest(WS, {
      resourceKind: "folder",
      resourceId: folder.id,
      requestedPermission: "read",
      reason: "Q4 audit",
    })
    const ctx = server.collabContext()
    const resolveContext = async () => ctx
    const target = {
      workspaceId: WS,
      resourceKind: "folder" as const,
      resourceId: folder.id,
      name: "Finance",
      path: "Finance",
      folderRevision: folder.revision,
      restricted: false,
    }

    render(
      <NextIntlClientProvider locale="en" messages={{ files: enFiles, teamFiles: enTeamFiles }}>
        <TeamShareAccessDialog
          open
          onOpenChange={jest.fn()}
          resolveContext={resolveContext}
          target={target}
        />
      </NextIntlClientProvider>
    )

    // Toggle restricted on
    await waitFor(() =>
      expect(screen.getByTestId("team-folder-restricted-switch")).toBeInTheDocument()
    )
    await user.click(screen.getByTestId("team-folder-restricted-switch"))
    await waitFor(() => expect(server.folders.get(folder.id)?.restricted).toBe(true))

    // Pick recipient Bob and grant access
    await waitFor(() =>
      expect(screen.getByTestId("team-access-recipient-usr_bob")).toBeInTheDocument()
    )
    await user.click(screen.getByTestId("team-access-recipient-usr_bob"))
    await user.click(screen.getByTestId("team-access-grant-submit"))
    await waitFor(() => expect(screen.getByTestId("team-access-grants-list")).toBeInTheDocument())
    expect(screen.getByText("usr_bob")).toBeInTheDocument()

    // Revoke Bob's grant
    const grantId = [...server.grants.keys()][0]!
    await user.click(screen.getByTestId(`team-access-grant-revoke-${grantId}`))
    await waitFor(() => expect(server.grants.get(grantId)?.revokedAt).toBeDefined())
    await waitFor(() => expect(screen.getByTestId("team-access-grants-empty")).toBeInTheDocument())

    // Switch to Access Requests tab and approve pending request
    await user.click(screen.getByTestId("team-access-tab-requests"))
    await waitFor(() =>
      expect(screen.getByTestId(`team-access-approve-${req.id}`)).toBeInTheDocument()
    )
    await user.click(screen.getByTestId(`team-access-approve-${req.id}`))
    await waitFor(() => expect(server.accessRequests.get(req.id)?.status).toBe("approved"))
  })
})

type Role = "viewer" | "member" | "maintainer"
const ME = "usr_fake000000000000000000"

function open(server: FakeTeamFilesServer, entry: { id: string; path: string }, name = "plan.md") {
  const context = server.collabContext()
  const resolveContext = async () => context
  const dialog = (next: { id: string; path: string }) => (
    <NextIntlClientProvider
      locale="en"
      timeZone="UTC"
      messages={{ files: enFiles, teamFiles: enTeamFiles }}
    >
      <TeamShareAccessDialog
        open
        onOpenChange={jest.fn()}
        resolveContext={resolveContext}
        target={{
          workspaceId: WS,
          resourceKind: "entry",
          resourceId: next.id,
          name,
          path: next.path,
        }}
      />
    </NextIntlClientProvider>
  )
  const view = render(dialog(entry))
  return { ...view, show: (next: { id: string; path: string }) => view.rerender(dialog(next)) }
}

function serverAs(role: Role) {
  const server = new FakeTeamFilesServer({
    orgId: ORG,
    workspaces: [{ id: WS, name: "Design", role, featureState: "available" }],
  })
  return server
}

function seedGrant(
  server: FakeTeamFilesServer,
  resourceId: string,
  input: { id: string; grantee: string; by: string; permission?: "read" | "write" }
) {
  server.grants.set(input.id, {
    id: input.id,
    workspaceId: WS,
    resourceKind: "entry",
    resourceId,
    granteeUserId: input.grantee,
    permission: input.permission ?? "read",
    grantedByUserId: input.by,
    grantedAt: 1,
  })
}

describe("what the dialog offers follows what the server allows", () => {
  beforeEach(() => forgetTeamWorkspaces())
  const bytes = new Uint8Array([1])

  it("shows a reader who has access, without a way to change it", async () => {
    const server = serverAs("viewer")
    const entry = server.seed(WS, "Docs/plan.md", bytes)
    seedGrant(server, entry.id, { id: "g_other", grantee: "usr_bob", by: "usr_lead" })
    open(server, entry)
    expect(await screen.findByTestId("team-access-cannot-share")).toHaveTextContent(
      /only read this/
    )
    expect(await screen.findByTestId("team-access-grant-g_other")).toBeInTheDocument()
    expect(screen.queryByTestId("team-access-grant-revoke-g_other")).not.toBeInTheDocument()
    expect(screen.queryByTestId("team-access-recipient-input")).not.toBeInTheDocument()
    expect(screen.queryByTestId("team-access-tab-requests")).not.toBeInTheDocument()
    expect(screen.getByText(/See who was given access/)).toBeInTheDocument()
  })

  it("lets a member share and take back what they gave, and nothing else", async () => {
    const server = serverAs("member")
    const entry = server.seed(WS, "Docs/plan.md", bytes)
    seedGrant(server, entry.id, { id: "g_mine", grantee: "usr_bob", by: ME })
    seedGrant(server, entry.id, { id: "g_other", grantee: "usr_cy", by: "usr_lead" })
    open(server, entry)
    expect(await screen.findByTestId("team-access-recipient-input")).toBeInTheDocument()
    expect(await screen.findByTestId("team-access-grant-revoke-g_mine")).toBeInTheDocument()
    expect(screen.getByTestId("team-access-grant-g_other")).toBeInTheDocument()
    expect(screen.queryByTestId("team-access-grant-revoke-g_other")).not.toBeInTheDocument()
  })

  it("tells a writer in a restricted folder that only a maintainer lets others in", async () => {
    const server = serverAs("member")
    server.seedFolder(WS, "Board").restricted = true
    const entry = server.seed(WS, "Board/plan.md", bytes)
    seedGrant(server, entry.id, { id: "g_me", grantee: ME, by: "usr_lead", permission: "write" })
    open(server, entry)
    expect(await screen.findByTestId("team-access-cannot-share")).toHaveTextContent(
      /restricted folder/
    )
    expect(screen.queryByTestId("team-access-grant-submit")).not.toBeInTheDocument()
  })

  it("leaves the decision to a server that cannot say", async () => {
    const server = serverAs("viewer")
    const entry = server.seed(WS, "Docs/plan.md", bytes)
    server.failNext(1, 404, /\/access\?/)
    open(server, entry)
    expect(await screen.findByTestId("team-access-recipient-input")).toBeInTheDocument()
    expect(screen.queryByTestId("team-access-cannot-share")).not.toBeInTheDocument()
  })
})

describe("a list that cannot be read", () => {
  beforeEach(() => forgetTeamWorkspaces())
  const bytes = new Uint8Array([1])

  it("says the first read failed instead of loading forever, and reads again on Retry", async () => {
    const user = userEvent.setup()
    const server = serverAs("maintainer")
    const entry = server.seed(WS, "Docs/plan.md", bytes)
    seedGrant(server, entry.id, { id: "g_1", grantee: "usr_bob", by: ME })
    server.failNext(1, 503, /\/grants\?/)
    server.failNext(1, 503, /\/access-requests\?/)
    open(server, entry)
    const failed = await screen.findByTestId("team-access-grants-error")
    expect(failed).toHaveTextContent("Couldn’t load this list")
    expect(screen.queryByTestId("team-access-grants-loading")).not.toBeInTheDocument()
    // Not reading it is not the same as nobody having access.
    expect(screen.queryByTestId("team-access-grants-empty")).not.toBeInTheDocument()
    await user.click(screen.getByTestId("team-access-grants-retry"))
    expect(await screen.findByTestId("team-access-grant-g_1")).toBeInTheDocument()
    expect(screen.queryByTestId("team-access-grants-error")).not.toBeInTheDocument()

    await user.click(screen.getByTestId("team-access-tab-requests"))
    expect(await screen.findByTestId("team-access-requests-error")).toBeInTheDocument()
    await user.click(screen.getByTestId("team-access-requests-retry"))
    expect(await screen.findByTestId("team-access-requests-empty")).toBeInTheDocument()
  })

  it("keeps the list when a refresh fails, marked with when it was true", async () => {
    const user = userEvent.setup()
    const server = serverAs("maintainer")
    const entry = server.seed(WS, "Docs/plan.md", bytes)
    seedGrant(server, entry.id, { id: "g_1", grantee: "usr_bob", by: ME })
    seedGrant(server, entry.id, { id: "g_2", grantee: "usr_cy", by: ME })
    open(server, entry)
    await screen.findByTestId("team-access-grant-g_1")
    server.failNext(1, 503, /^GET .*\/grants\?/)
    await user.click(await screen.findByTestId("team-access-grant-revoke-g_1"))
    const stale = await screen.findByTestId("team-access-grants-stale")
    expect(stale).toHaveTextContent(/This is the list as of \d/)
    expect(screen.getByTestId("team-access-grant-g_2")).toBeInTheDocument()
    await user.click(within(stale).getByTestId("team-access-grants-retry"))
    await waitFor(() =>
      expect(screen.queryByTestId("team-access-grants-stale")).not.toBeInTheDocument()
    )
    expect(screen.queryByTestId("team-access-grant-g_1")).not.toBeInTheDocument()
    expect(screen.getByTestId("team-access-grant-g_2")).toBeInTheDocument()
  })

  it("never shows one file's list under another", async () => {
    const server = serverAs("maintainer")
    const first = server.seed(WS, "Docs/plan.md", bytes)
    const second = server.seed(WS, "Docs/other.md", bytes)
    seedGrant(server, first.id, { id: "g_1", grantee: "usr_bob", by: ME })
    const { show } = open(server, first)
    await screen.findByTestId("team-access-grant-g_1")
    server.failNext(1, 503, /\/grants\?/)
    show(second)
    expect(await screen.findByTestId("team-access-grants-error")).toBeInTheDocument()
    expect(screen.queryByTestId("team-access-grant-g_1")).not.toBeInTheDocument()
    // Another account starts over too.
    act(() => notifyCollabScopeChanged())
    expect(await screen.findByTestId("team-access-grants-empty")).toBeInTheDocument()
  })
})

describe("taking a grant away", () => {
  beforeEach(() => forgetTeamWorkspaces())
  const bytes = new Uint8Array([1])

  function shared(members?: Record<string, Role>) {
    const server = new FakeTeamFilesServer({
      orgId: ORG,
      workspaces: [
        {
          id: WS,
          name: "Design",
          role: "maintainer",
          featureState: "available",
          ...(members ? { members } : {}),
        },
      ],
    })
    const folder = server.seedFolder(WS, "Docs")
    const entry = server.seed(WS, "Docs/plan.md", bytes)
    seedGrant(server, entry.id, {
      id: "g_direct",
      grantee: "usr_bob",
      by: ME,
      permission: "write",
    })
    return { server, folder, entry }
  }

  it("says the person is still let in by a folder above, and with what", async () => {
    const user = userEvent.setup()
    const { server, folder, entry } = shared()
    server.grants.set("g_folder", {
      ...server.grants.get("g_direct")!,
      id: "g_folder",
      resourceKind: "folder",
      resourceId: folder.id,
      permission: "read",
    })
    open(server, entry)
    await user.click(await screen.findByTestId("team-access-grant-revoke-g_direct"))
    const remaining = await screen.findByTestId("team-access-remaining")
    await waitFor(() => expect(remaining).toHaveTextContent("usr_bob can still read this:"))
    expect(remaining).toHaveTextContent("Given on the folder “Docs”")
    expect(toast.success).toHaveBeenLastCalledWith("Direct access removed.")
    expect(server.requests.at(-1)).not.toMatch(/^DELETE/)
  })

  it("says the person's role in the workspace still opens it", async () => {
    const user = userEvent.setup()
    const { server, entry } = shared({ usr_bob: "member" })
    open(server, entry)
    await user.click(await screen.findByTestId("team-access-grant-revoke-g_direct"))
    await waitFor(() =>
      expect(screen.getByTestId("team-access-remaining")).toHaveTextContent(
        "usr_bob can still edit this:"
      )
    )
    expect(screen.getByTestId("team-access-remaining")).toHaveTextContent(
      "Their role in the workspace: Member"
    )
  })

  it("says nothing is left, until they are let in again", async () => {
    const user = userEvent.setup()
    const { server, entry } = shared()
    server.recipients.push({ userId: "usr_bob", displayName: "Bob" })
    open(server, entry)
    await user.click(await screen.findByTestId("team-access-grant-revoke-g_direct"))
    await waitFor(() =>
      expect(screen.getByTestId("team-access-remaining")).toHaveTextContent(
        "usr_bob can no longer open this."
      )
    )
    await user.click(await screen.findByTestId("team-access-recipient-usr_bob"))
    await user.click(screen.getByTestId("team-access-grant-submit"))
    await waitFor(() =>
      expect(screen.getByTestId("team-access-remaining")).toHaveTextContent(
        "Given to them directly"
      )
    )
  })

  it("does not call access ended when the server could not say, and asks again", async () => {
    const user = userEvent.setup()
    const { server, entry } = shared()
    open(server, entry)
    await screen.findByTestId("team-access-grant-g_direct")
    server.failNext(1, 503, /\/access\/people\//)
    await user.click(await screen.findByTestId("team-access-grant-revoke-g_direct"))
    const retry = await screen.findByTestId("team-access-remaining-retry")
    expect(screen.getByTestId("team-access-remaining")).toHaveTextContent(/could not be checked/)
    expect(screen.queryByText(/can no longer open this/)).not.toBeInTheDocument()
    await user.click(retry)
    expect(await screen.findByText("usr_bob can no longer open this.")).toBeInTheDocument()
  })

  it("does not carry over to another file", async () => {
    const user = userEvent.setup()
    const { server, entry } = shared()
    const other = server.seed(WS, "Docs/other.md", bytes)
    const { show } = open(server, entry)
    await user.click(await screen.findByTestId("team-access-grant-revoke-g_direct"))
    await screen.findByTestId("team-access-remaining")
    show(other)
    await waitFor(() =>
      expect(screen.queryByTestId("team-access-remaining")).not.toBeInTheDocument()
    )
  })
})

describe("finding somebody to share with (F08)", () => {
  it("tells people of one name apart, shows all that were found and says when there are more", async () => {
    const user = userEvent.setup()
    const server = serverAs("maintainer")
    server.recipients.push(
      { userId: "usr_1", displayName: "Li Wei" },
      { userId: "usr_2", displayName: "Li Wei" },
      ...Array.from({ length: 30 }, (_, index) => ({
        userId: `usr_x${index}`,
        displayName: `Person ${index}`,
      }))
    )
    const file = server.seed(WS, "plan.md", new TextEncoder().encode("p"))
    open(server, { id: file.id, path: "plan.md" })
    expect(await screen.findByTestId("team-access-recipient-usr_2")).toHaveTextContent(
      "Li Wei (usr_2)"
    )
    expect(screen.getAllByTestId(/^team-access-recipient-usr_/)).toHaveLength(20)
    expect(screen.getByTestId("team-access-recipients-more")).toBeInTheDocument()

    await user.type(screen.getByTestId("team-access-recipient-input"), "Li Wei")
    await waitFor(() => expect(screen.queryByTestId("team-access-recipients-more")).toBeNull())
    const before = server.requests.length
    await user.click(screen.getByTestId("team-access-recipient-usr_2"))
    expect(screen.getByTestId("team-access-recipient-input")).toHaveValue("Li Wei (usr_2)")
    await user.click(screen.getByTestId("team-access-grant-submit"))
    await waitFor(() => expect(server.grants.size).toBe(1))
    expect([...server.grants.values()][0]).toMatchObject({ granteeUserId: "usr_2" })
    // The name put into the box is not a search of its own.
    expect(server.requests.slice(before).filter((r) => r.includes("Li"))).toEqual([])
  })

  it("drops the people of an earlier search when the next one fails", async () => {
    const user = userEvent.setup()
    const server = serverAs("maintainer")
    server.recipients.push({ userId: "usr_1", displayName: "Li Wei" })
    const file = server.seed(WS, "plan.md", new TextEncoder().encode("p"))
    open(server, { id: file.id, path: "plan.md" })
    await screen.findByTestId("team-access-recipient-usr_1")
    server.failNext(9, 503, /recipients/)
    await user.type(screen.getByTestId("team-access-recipient-input"), "Zoe")
    await waitFor(() => expect(screen.queryByTestId("team-access-recipient-usr_1")).toBeNull())
  })
})
