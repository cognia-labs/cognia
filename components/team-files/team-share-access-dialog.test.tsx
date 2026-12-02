import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"

import enFiles from "@/i18n/messages/en/files.json"
import enTeamFiles from "@/i18n/messages/en/teamFiles.json"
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
