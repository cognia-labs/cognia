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

  it("shows where an earlier request stands instead of the empty form (G03)", async () => {
    const server = new FakeTeamFilesServer({
      orgId: ORG,
      workspaces: [{ id: WS, name: "Design", role: "member", featureState: "available" }],
    })
    const client = new TeamFilesClient({ transport: server.personTransport(), orgId: ORG })
    const secret = await client.createFolder(WS, { path: "Executive", restricted: true })
    const first = await client.createAccessRequest(WS, {
      resourceKind: "folder",
      resourceId: secret.id,
    })
    const ctx = server.collabContext()
    const resolveContext = async () => ctx
    const show = () =>
      render(
        <NextIntlClientProvider locale="en" messages={{ files: enFiles, teamFiles: enTeamFiles }}>
          <TeamRestrictedFolderBanner
            workspaceId={WS}
            folderId={secret.id}
            path="Executive"
            resolveContext={resolveContext}
          />
        </NextIntlClientProvider>
      )

    const pending = show()
    expect(await screen.findByTestId("team-restricted-request-sent")).toBeInTheDocument()
    expect(screen.queryByTestId("team-restricted-submit")).toBeNull()
    fireEvent.click(screen.getByTestId("team-restricted-view-requests"))
    expect(await screen.findByTestId(`team-requests-mine-${first.id}`)).toHaveTextContent("Waiting")
    pending.unmount()

    Object.assign(server.accessRequests.get(first.id)!, {
      status: "denied",
      reviewNote: "Ask Ada",
    })
    show()
    expect(await screen.findByTestId("team-restricted-request-denied")).toHaveTextContent("Ask Ada")
    // A refusal is not the end: the form is there to ask again.
    expect(screen.getByTestId("team-restricted-submit")).toBeInTheDocument()
  })

  it("stops saying a request waits once it was decided (F07)", async () => {
    const server = new FakeTeamFilesServer({
      orgId: ORG,
      workspaces: [{ id: WS, name: "Design", role: "member", featureState: "available" }],
    })
    const client = new TeamFilesClient({ transport: server.personTransport(), orgId: ORG })
    const secret = await client.createFolder(WS, { path: "Executive", restricted: true })
    const ctx = server.collabContext()
    const resolveContext = async () => ctx
    render(
      <NextIntlClientProvider locale="en" messages={{ files: enFiles, teamFiles: enTeamFiles }}>
        <TeamRestrictedFolderBanner
          workspaceId={WS}
          folderId={secret.id}
          path="Executive"
          resolveContext={resolveContext}
        />
      </NextIntlClientProvider>
    )
    await waitFor(() => expect(screen.getByTestId("team-restricted-submit")).toBeEnabled())
    const decide = (over: object) =>
      Object.assign([...server.accessRequests.values()].at(-1)!, { status: "denied", ...over })

    fireEvent.click(screen.getByTestId("team-restricted-submit"))
    await screen.findByTestId("team-restricted-request-sent")
    decide({ reviewNote: "Ask Ada" })
    act(() => void window.dispatchEvent(new Event("focus")))
    expect(await screen.findByTestId("team-restricted-request-denied")).toHaveTextContent("Ask Ada")

    // Asked again, and looked up in the list this time.
    fireEvent.click(screen.getByTestId("team-restricted-submit"))
    await screen.findByTestId("team-restricted-request-sent")
    fireEvent.click(screen.getByTestId("team-restricted-view-requests"))
    await screen.findByTestId("team-requests-mine-list")
    decide({ reviewNote: "Still no" })
    fireEvent.keyDown(screen.getByTestId("team-access-requests-dialog"), { key: "Escape" })
    expect(await screen.findByTestId("team-restricted-request-denied")).toHaveTextContent(
      "Still no"
    )
  })

  it("asks again on its own while a request waits (F07)", async () => {
    const server = new FakeTeamFilesServer({
      orgId: ORG,
      workspaces: [{ id: WS, name: "Design", role: "member", featureState: "available" }],
    })
    const client = new TeamFilesClient({ transport: server.personTransport(), orgId: ORG })
    const secret = await client.createFolder(WS, { path: "Executive", restricted: true })
    const { id } = await client.createAccessRequest(WS, {
      resourceKind: "folder",
      resourceId: secret.id,
    })
    const ctx = server.collabContext()
    const resolveContext = async () => ctx
    render(
      <NextIntlClientProvider locale="en" messages={{ files: enFiles, teamFiles: enTeamFiles }}>
        <TeamRestrictedFolderBanner
          workspaceId={WS}
          folderId={secret.id}
          path="Executive"
          resolveContext={resolveContext}
          refreshIntervalMs={20}
        />
      </NextIntlClientProvider>
    )
    await screen.findByTestId("team-restricted-request-sent")
    Object.assign(server.accessRequests.get(id)!, { status: "denied" })
    expect(await screen.findByTestId("team-restricted-request-denied")).toBeInTheDocument()
  })
})
