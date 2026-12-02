import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"

import enFiles from "@/i18n/messages/en/files.json"
import enTeamFiles from "@/i18n/messages/en/teamFiles.json"
import { forgetTeamWorkspaces } from "@/lib/team-files/session"
import { FakeTeamFilesServer } from "@/lib/team-files/testing/fake-team-files-server"

import { TeamFilesSettingsSection } from "./team-files-settings-section"

const push = jest.fn()
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push }),
  useSearchParams: () => new URLSearchParams(),
}))
jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}))

const ORG = "org_settings"
const WS = "ws_design"

function renderSection(server: FakeTeamFilesServer) {
  const ctx = server.collabContext()
  const resolveContext = async () => ctx
  return render(
    <NextIntlClientProvider locale="en" messages={{ files: enFiles, teamFiles: enTeamFiles }}>
      <TeamFilesSettingsSection resolveContext={resolveContext} initialWorkspaceId={WS} />
    </NextIntlClientProvider>
  )
}

describe("TeamFilesSettingsSection (F11a)", () => {
  beforeEach(() => {
    forgetTeamWorkspaces()
    push.mockClear()
  })

  it("loads storage usage, saves quota/retention, issues and revokes tokens, and lists file activity", async () => {
    const user = userEvent.setup()
    const server = new FakeTeamFilesServer({
      orgId: ORG,
      workspaces: [{ id: WS, name: "Design", role: "maintainer", featureState: "available" }],
    })
    server.seed(WS, "deck.pdf", new Uint8Array(1024))

    renderSection(server)
    await waitFor(() => expect(screen.getByTestId("team-files-settings-usage")).toBeInTheDocument())

    // Update storage settings
    await user.click(screen.getByTestId("team-files-settings-save-storage"))
    await waitFor(() => expect(server.workspaceSettings.get(WS)?.revision).toBe(2))

    // Switch to Tokens tab & issue a token
    await user.click(screen.getByTestId("team-files-settings-tab-tokens"))
    await waitFor(() => expect(screen.getByTestId("team-files-token-name")).toBeInTheDocument())
    fireEvent.change(screen.getByTestId("team-files-token-name"), {
      target: { value: "ci-deploy" },
    })
    await user.click(screen.getByTestId("team-files-token-issue"))
    await waitFor(() => expect(screen.getByTestId("team-files-token-secret")).toBeInTheDocument())

    // Revoke the newly issued token
    const issuedId = [...server.tokens.keys()][0]!
    await waitFor(() =>
      expect(screen.getByTestId(`team-files-token-revoke-${issuedId}`)).toBeInTheDocument()
    )
    await user.click(screen.getByTestId(`team-files-token-revoke-${issuedId}`))
    await waitFor(() => expect(server.tokens.get(issuedId)?.token.revokedAt).not.toBeNull())

    // Switch to Activity tab & verify workspace.teamFiles.* audit events appear
    await user.click(screen.getByTestId("team-files-settings-tab-activity"))
    await waitFor(() => expect(screen.getByTestId("team-files-activity-list")).toBeInTheDocument())
    expect(screen.getByText("workspace.teamFiles.settings.update")).toBeInTheDocument()
  })
})
