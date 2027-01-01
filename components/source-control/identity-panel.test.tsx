jest.mock("@/lib/git/commands", () => ({
  gitIdentityReport: jest.fn(),
  gitPushCheck: jest.fn(),
  gitSigningTest: jest.fn(),
  runGitUserAction: jest.fn((_command: string, run: () => Promise<unknown>) => run()),
}))
let mockCan: (command: string) => boolean = () => true
jest.mock("@/hooks/git/use-git-can", () => ({
  useGitCan: () => (command: string) => mockCan(command),
}))
jest.mock("./git-identity-dialog", () => ({
  GitIdentityDialog: ({
    open,
    commitWaiting,
    onSaved,
  }: {
    open: boolean
    commitWaiting: boolean
    onSaved: () => void
  }) =>
    open ? (
      <button data-testid="identity-dialog" data-waiting={commitWaiting} onClick={onSaved} />
    ) : null,
}))

import { act, fireEvent, render, screen, within } from "@testing-library/react"
import {
  gitIdentityReport,
  gitPushCheck,
  gitSigningTest,
  runGitUserAction,
} from "@/lib/git/commands"
import type {
  GitIdentityReport,
  GitPushCheck,
  GitRemoteIdentity,
} from "@cognia/plugin-contract/types/git/index"
import { IdentityPanel } from "./identity-panel"

const reportMock = jest.mocked(gitIdentityReport)
const signingMock = jest.mocked(gitSigningTest)
const pushMock = jest.mocked(gitPushCheck)

const remote = (extra: Partial<GitRemoteIdentity> = {}): GitRemoteIdentity => ({
  name: "origin",
  url: "https://github.com/me/app.git",
  protocol: "https",
  host: "github.com",
  user: null,
  hasEmbeddedSecret: false,
  credentialHelpers: ["osxkeychain"],
  ...extra,
})

const report = (extra: Partial<GitIdentityReport> = {}): GitIdentityReport => ({
  authorName: { value: "Ada", scope: "global" },
  authorEmail: { value: "ada@example.com", scope: "local" },
  committerName: null,
  committerEmail: null,
  signing: {
    enabled: false,
    enabledBy: null,
    format: "openpgp",
    key: null,
    keyFileMissing: false,
    allowedSigners: false,
  },
  remotes: [remote()],
  ...extra,
})

const checked = (extra: Partial<GitPushCheck> = {}) =>
  ({ target: {}, upToDate: false, behindRemote: false, ...extra }) as GitPushCheck

async function show(extra: Partial<React.ComponentProps<typeof IdentityPanel>> = {}) {
  render(<IdentityPanel open onOpenChange={() => {}} rootDir="/r" {...extra} />)
  await act(async () => {})
}

const click = (id: string) => act(async () => void fireEvent.click(screen.getByTestId(id)))

beforeEach(() => {
  mockCan = () => true
  reportMock.mockReset().mockResolvedValue(report())
  signingMock.mockReset()
  pushMock.mockReset()
})

describe("IdentityPanel", () => {
  it("says who the author is and which settings decide it", async () => {
    await show()
    const author = screen.getByText("Author").closest("section")!
    expect(author).toHaveTextContent("Ada")
    expect(author).toHaveTextContent("for your account")
    expect(author).toHaveTextContent("ada@example.com")
    expect(author).toHaveTextContent("in this repository")
    expect(screen.queryByText(/Committer/)).not.toBeInTheDocument()
  })

  it("shows the committer only when it differs, filled up from the author", async () => {
    reportMock.mockResolvedValue(
      report({ committerEmail: { value: "ci@example.com", scope: "environment" } })
    )
    await show()
    const committer = screen.getByText(/^Committer/).closest("section")!
    expect(committer).toHaveTextContent("Ada")
    expect(committer).toHaveTextContent("ci@example.com")
    expect(committer).toHaveTextContent("by the environment")
  })

  it("says that a value is hidden instead of showing it as missing", async () => {
    reportMock.mockResolvedValue(
      report({ authorName: { value: null, scope: "global" }, authorEmail: null })
    )
    await show()
    expect(screen.getByText("Set outside this repository")).toBeInTheDocument()
    expect(screen.getByText(/No email is set/)).toBeInTheDocument()
  })

  it("changes the author and reads the result", async () => {
    await show()
    await click("identity-edit")
    expect(screen.getByTestId("identity-dialog")).toHaveAttribute("data-waiting", "false")
    await click("identity-dialog")
    expect(reportMock).toHaveBeenCalledTimes(2)
  })

  it("tries the signature out and says what came of it", async () => {
    reportMock.mockResolvedValue(
      report({
        signing: {
          enabled: true,
          enabledBy: "global",
          format: "ssh",
          key: { value: "~/.ssh/gone.pub", scope: "global" },
          keyFileMissing: true,
          allowedSigners: false,
        },
      })
    )
    signingMock.mockRejectedValueOnce({ kind: "signingFailed", detail: "No such file" })
    await show()
    expect(screen.getByText("Commits are signed with SSH")).toBeInTheDocument()
    expect(screen.getByText(/key file does not exist/)).toBeInTheDocument()
    expect(screen.getByText(/allowedSignersFile is not set/)).toBeInTheDocument()

    await click("identity-test-signature")
    expect(runGitUserAction).toHaveBeenCalledWith("git_signing_test", expect.any(Function))
    expect(screen.getByTestId("identity-test-result")).toHaveTextContent("No such file")

    signingMock.mockResolvedValueOnce({ state: "good", format: "ssh", signer: "ada", key: null })
    await click("identity-test-signature")
    expect(screen.getByTestId("identity-test-result")).toHaveTextContent("Signed by ada")
    expect(screen.getByTestId("identity-test-result")).not.toHaveTextContent("No such file")
  })

  it.each([
    [remote(), /The sign-in comes from: osxkeychain/],
    [remote({ credentialHelpers: [] }), /no credential helper is set/],
    [remote({ hasEmbeddedSecret: true }), /carries a password or token/],
    [remote({ user: "me" }), /names the user me/],
    [remote({ protocol: "ssh", user: "git", credentialHelpers: [] }), /Over SSH as git/],
    [remote({ protocol: "file", host: null, url: "/srv/app.git" }), /folder on this machine/],
  ])("says as whom a push goes in: %o", async (value, text) => {
    reportMock.mockResolvedValue(report({ remotes: [value] }))
    await show()
    expect(screen.getByTestId("identity-remote-origin")).toHaveTextContent(text)
  })

  it.each([
    [checked(), /would be accepted/],
    [checked({ upToDate: true }), /nothing to push/],
    [checked({ behindRemote: true }), /commits this branch does not/],
  ])("checks the access without pushing: %o", async (result, text) => {
    pushMock.mockResolvedValue(result)
    await show()
    await click("identity-check-origin")
    expect(pushMock).toHaveBeenCalledWith("/r", { remote: "origin" })
    expect(screen.getByTestId("identity-remote-origin")).toHaveTextContent(text)
  })

  it("keeps the remote's own words when it refuses", async () => {
    pushMock.mockRejectedValue({ kind: "authFailed", detail: "Permission denied to bob" })
    await show()
    await click("identity-check-origin")
    expect(screen.getByTestId("identity-remote-origin")).toHaveTextContent(
      "Permission denied to bob"
    )
  })

  it("leads with the commit that could not be signed, and makes it again", async () => {
    const onRetry = jest.fn()
    await show({ signingFailure: "gpg: no secret key", onRetry })
    const failure = screen.getByTestId("identity-signing-failure")
    expect(failure).toHaveTextContent("gpg: no secret key")
    fireEvent.click(within(failure).getByTestId("identity-retry-commit"))
    expect(onRetry).toHaveBeenCalled()
  })

  it("only reads where nothing else is available", async () => {
    mockCan = (command) => command === "git_identity_report"
    await show()
    expect(screen.queryByTestId("identity-edit")).not.toBeInTheDocument()
    expect(screen.getByTestId("identity-test-signature")).toBeDisabled()
    expect(screen.getByTestId("identity-check-origin")).toBeDisabled()
  })

  it("shows why the report could not be read", async () => {
    reportMock.mockRejectedValue(new Error("host is away"))
    await show()
    expect(screen.getByText(/host is away/)).toBeInTheDocument()
  })
})
