import type { GitDiff, GitFileChange, GitStatus } from "@cognia/plugin-contract/types/git/index"
import { createSshRepositoryProvider, SSH_REPOSITORY_POLL_MS } from "./ssh-repository-provider"

const labels = {
  provider: "SSH host",
  repository: "app",
  location: "box:/srv/app",
  detached: "No branch",
  conflicts: "Conflicts",
  staged: "Staged",
  changes: "Unstaged",
  untrusted: "Trust this folder first.",
  notARepository: "Not a Git repository.",
}
const file = (path: string, origPath: string | null = null): GitFileChange => ({
  path,
  origPath,
  status: origPath ? "renamed" : "modified",
  staged: false,
  group: "changes",
})
const status = (over: Partial<GitStatus> = {}): GitStatus => ({
  branch: "main",
  upstream: "origin/main",
  ahead: 1,
  behind: 2,
  staged: [],
  changes: [],
  merge: [],
  isMerging: false,
  isRebasing: false,
  ...over,
})
const signal = new AbortController().signal

function setup(prefix = "") {
  const git = jest.fn(async () => ({ exitCode: 0, stdout: `${prefix}\n`, stderr: "" }))
  const service = {
    status: jest.fn(async () => status()),
    diffWorking: jest.fn(async () => ({ path: "a.ts", hunks: [] }) as unknown as GitDiff),
  }
  let trustChanged = () => {}
  const provider = createSshRepositoryProvider({
    id: "ssh:box",
    channel: { remoteRoot: "/srv/app", git },
    service,
    labels,
    onTrustChange: (listener) => {
      trustChanged = listener
      return () => {}
    },
  })
  return { git, service, provider, trustChanged: () => trustChanged() }
}

describe("createSshRepositoryProvider", () => {
  it("lists the folder without asking the host", async () => {
    const { provider, git } = setup()
    await expect(provider.listRepositories(signal)).resolves.toEqual([
      { id: "/srv/app", label: "app", location: "box:/srv/app" },
    ])
    expect(git).not.toHaveBeenCalled()
  })

  it("groups what changed the way the page does for its own repositories", async () => {
    const { provider, service } = setup()
    service.status.mockResolvedValue(
      status({ merge: [file("c.ts")], staged: [file("b.ts")], changes: [file("a.ts")] })
    )
    const snapshot = await provider.readRepository("/srv/app", signal)
    expect(snapshot).toMatchObject({ headline: "main", ahead: 1, behind: 2 })
    expect(
      snapshot.groups.map((group) => [group.label, group.changes.map((change) => change.path)])
    ).toEqual([
      ["Conflicts", ["c.ts"]],
      ["Staged", ["b.ts"]],
      ["Unstaged", ["a.ts"]],
    ])
  })

  it("shows a folder below the top of the repository only what is in it", async () => {
    const { provider, service } = setup("packages/api/")
    service.status.mockResolvedValue(
      status({ changes: [file("README.md"), file("packages/api/a.ts")] })
    )
    const snapshot = await provider.readRepository("/srv/app", signal)
    expect(snapshot.groups[2].changes.map((change) => change.path)).toEqual(["a.ts"])
    await provider.readDiff!({ repositoryId: "", groupId: "changes", path: "a.ts" }, signal)
    expect(service.diffWorking).toHaveBeenCalledWith("/srv/app", "a.ts", false, undefined)
  })

  it("reads a renamed file's diff with the name it had", async () => {
    const { provider, service } = setup()
    service.status.mockResolvedValue(status({ staged: [file("new.ts", "old.ts")] }))
    await provider.readRepository("/srv/app", signal)
    await provider.readDiff!({ repositoryId: "", groupId: "staged", path: "new.ts" }, signal)
    expect(service.diffWorking).toHaveBeenCalledWith("/srv/app", "new.ts", true, "old.ts")
  })

  it("says so without a branch", async () => {
    const { provider, service } = setup()
    service.status.mockResolvedValue(status({ branch: null }))
    expect((await provider.readRepository("", signal)).headline).toBe("No branch")
  })

  it("says what to do about a folder that is not trusted or has no repository", async () => {
    const { provider, git } = setup()
    git.mockRejectedValueOnce(
      Object.assign(new Error("refused"), { code: "lightweight_ssh_workspace_untrusted" })
    )
    await expect(provider.readRepository("", signal)).rejects.toThrow(labels.untrusted)
    git.mockRejectedValueOnce(
      Object.assign(new Error("exit 128"), { stderr: "fatal: not a git repository (or any…)" })
    )
    await expect(provider.readRepository("", signal)).rejects.toThrow(labels.notARepository)
    git.mockRejectedValueOnce(new Error("the SSH host did not answer"))
    await expect(provider.readRepository("", signal)).rejects.toThrow("did not answer")
  })

  it("is looked at again when the trust changes, and seldom otherwise", () => {
    const { provider, trustChanged } = setup()
    const listener = jest.fn()
    provider.onDidChange!(listener)
    trustChanged()
    expect(listener).toHaveBeenCalledWith({})
    expect(provider.pollMs).toBe(SSH_REPOSITORY_POLL_MS)
  })

  it("offers nothing that would change the folder", async () => {
    const { provider } = setup()
    expect(provider.actions).toEqual([])
    await expect(provider.runAction("x", { repositoryId: "" })).rejects.toThrow("no action")
  })
})
