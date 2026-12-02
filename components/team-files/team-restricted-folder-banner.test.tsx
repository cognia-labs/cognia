import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"

import enFiles from "@/i18n/messages/en/files.json"
import enTeamFiles from "@/i18n/messages/en/teamFiles.json"
import { TeamFilesClient } from "@/lib/team-files/client"
import { FakeTeamFilesServer } from "@/lib/team-files/testing/fake-team-files-server"

import { TeamRestrictedFolderBanner } from "./team-restricted-folder-banner"

jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() },
}))

const ORG = "org_req"
const WS = "ws_design"

describe("TeamRestrictedFolderBanner (F11b)", () => {
  it("submits an access request for a restricted folder", async () => {
    const server = new FakeTeamFilesServer({
      orgId: ORG,
      workspaces: [{ id: WS, name: "Design", role: "member", featureState: "available" }],
    })
    const client = new TeamFilesClient({ transport: server.personTransport(), orgId: ORG })
    const secret = await client.createFolder(WS, { path: "Executive", restricted: true })
    const ctx = server.collabContext()

    render(
      <NextIntlClientProvider locale="en" messages={{ files: enFiles, teamFiles: enTeamFiles }}>
        <TeamRestrictedFolderBanner
          workspaceId={WS}
          folderId={secret.id}
          path="Executive"
          resolveContext={async () => ctx}
        />
      </NextIntlClientProvider>
    )

    await waitFor(() => expect(screen.getByTestId("team-restricted-submit")).not.toBeDisabled())
    fireEvent.change(screen.getByTestId("team-restricted-reason"), {
      target: { value: "Quarterly review" },
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId("team-restricted-submit"))
    })

    await waitFor(() =>
      expect(screen.getByTestId("team-restricted-request-sent")).toBeInTheDocument()
    )
    expect([...server.accessRequests.values()]).toEqual([
      expect.objectContaining({
        resourceKind: "folder",
        resourceId: secret.id,
        reason: "Quarterly review",
        status: "pending",
      }),
    ])
  })
})
