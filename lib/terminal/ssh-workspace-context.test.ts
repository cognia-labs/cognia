import type { SshHostProfile } from "./ssh-profiles"
import { createSshWorkspaceExecutionContext } from "./ssh-workspace-binding"
import {
  contributions,
  createSshWorkspaceContextContribution,
  sshWorkspaceContextText,
} from "./ssh-workspace-context"
import type { SshWorkspaceTrustDeps } from "./ssh-workspace-trust"

const PROFILE = {
  id: "ssh-1",
  name: "Build box",
  host: "build.example",
  port: 22,
  username: "u",
  authMethod: "agent",
} as SshHostProfile

const SESSION = {
  id: "chat-1",
  executionContext: createSshWorkspaceExecutionContext(
    { kind: "ssh", profileId: "ssh-1", remoteRoot: "/srv/app" },
    "t"
  ),
}

function trustDeps(trusted: boolean, fingerprints = ["SHA256:a"]): SshWorkspaceTrustDeps {
  return {
    listHostKeys: jest.fn(async () =>
      fingerprints.map((fingerprint) => ({
        host: "build.example",
        port: 22,
        keyType: "k",
        fingerprint,
      }))
    ),
    status: jest.fn(async (key: string) => ({
      path: key,
      canonical: key,
      root: key,
      enforce: true,
      restricted: !trusted,
    })),
    grant: jest.fn(),
    revoke: jest.fn(),
  }
}

describe("the SSH workspace's context", () => {
  it("says where the workspace is, which tools reach it, and that the local ones are off", () => {
    const text = sshWorkspaceContextText({
      hostName: "Build box",
      remoteRoot: "/srv/app",
      trust: "trusted",
    })
    expect(text).toContain('the folder /srv/app on the SSH host "Build box"')
    expect(text).toContain(
      "ssh_workspace_list, ssh_workspace_read, ssh_workspace_write, ssh_workspace_exec"
    )
    expect(text).toContain("no local file or shell tools")
    expect(text).toContain("There is no sandbox")
    expect(text).toContain("The folder is trusted")
    expect(text).toContain("need Cognia Host installed on that machine")
  })

  it("names the trust state of this turn, asked fresh", async () => {
    const restricted = trustDeps(false)
    const contribution = createSshWorkspaceContextContribution({
      profiles: () => [PROFILE],
      trust: restricted,
    })
    expect(contribution).toMatchObject({ id: "ssh-workspace", cache: "turn" })
    const first = await contribution.produce({ session: SESSION, host: "desktop" } as never)
    expect(first?.text).toContain("restricted mode (not trusted)")
    await contribution.produce({ session: SESSION, host: "desktop" } as never)
    expect(restricted.listHostKeys).toHaveBeenCalledTimes(2)

    const trusted = createSshWorkspaceContextContribution({
      profiles: () => [PROFILE],
      trust: trustDeps(true),
    })
    expect((await trusted.produce({ session: SESSION, host: "desktop" } as never))?.text).toContain(
      "The folder is trusted"
    )

    const unpinned = createSshWorkspaceContextContribution({
      profiles: () => [PROFILE],
      trust: trustDeps(false, []),
    })
    expect(
      (await unpinned.produce({ session: SESSION, host: "desktop" } as never))?.text
    ).toContain("has not pinned the server's host key")
  })

  it("says the host is gone instead of naming tools that cannot reach it", async () => {
    const contribution = createSshWorkspaceContextContribution({
      profiles: () => [],
      trust: trustDeps(true),
    })
    const produced = await contribution.produce({ session: SESSION, host: "desktop" } as never)
    expect(produced?.text).toContain("no longer saved on this desktop")
  })

  it("adds nothing off the desktop or for an unbound conversation", async () => {
    const contribution = createSshWorkspaceContextContribution({
      profiles: () => [PROFILE],
      trust: trustDeps(true),
    })
    expect(await contribution.produce({ session: SESSION, host: "web" } as never)).toBeNull()
    expect(
      await contribution.produce({ session: { id: "x" }, host: "desktop" } as never)
    ).toBeNull()
  })

  it("is the module's one contribution", () => {
    expect(contributions.map((entry) => entry.id)).toEqual(["ssh-workspace"])
  })
})
