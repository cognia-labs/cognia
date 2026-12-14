jest.mock("@/lib/terminal/lightweight-ssh-workspace", () => ({
  ...jest.requireActual("@/lib/terminal/lightweight-ssh-workspace"),
  lightweightSshWorkspaceUnavailable: jest.fn(() => null),
}))

import type { SftpEntry } from "@/lib/sftp/client"
import {
  lightweightSshWorkspaceUnavailable,
  RemoteWorkspaceConfinementError,
} from "@/lib/terminal/lightweight-ssh-workspace"
import {
  SSH_LISTING_TTL_MS,
  SSH_WORKSPACE_SHELL,
  sshWorkspaceCompletionSources,
  sshWorkspaceShellContext,
} from "./ssh-completion"

const binding = { kind: "ssh" as const, profileId: "ssh-1", remoteRoot: "/srv/app" }

function entry(name: string, kind: SftpEntry["kind"]): SftpEntry {
  return { name, path: `/srv/app/${name}`, kind, size: 1, modified: 1, permissions: null }
}

function setup(entries: SftpEntry[] | Error = []) {
  let clock = 1_000
  const list = jest.fn(async (_path?: string) => {
    if (entries instanceof Error) throw entries
    return entries
  })
  const open = jest.fn(() => ({ list }))
  const sources = sshWorkspaceCompletionSources(binding, { open, now: () => clock })
  return {
    list,
    open,
    sources,
    tick: (ms: number) => {
      clock += ms
    },
  }
}

describe("sshWorkspaceShellContext", () => {
  it("reads the line as POSIX sh, runnable from the desktop driving its own Host", () => {
    expect(sshWorkspaceShellContext(true)).toEqual({
      shell: SSH_WORKSPACE_SHELL,
      availability: "full",
    })
    expect(SSH_WORKSPACE_SHELL).toMatchObject({ path: "sh", kind: "sh" })
  })

  it("is static-only anywhere else", () => {
    expect(sshWorkspaceShellContext(false)).toEqual({
      shell: SSH_WORKSPACE_SHELL,
      availability: "static-only",
      reason: "no-host",
    })
  })

  it("asks the facade by default", () => {
    const unavailable = jest.mocked(lightweightSshWorkspaceUnavailable)
    unavailable.mockReturnValueOnce("remote-host")
    expect(sshWorkspaceShellContext().availability).toBe("static-only")
    unavailable.mockReturnValueOnce(null)
    expect(sshWorkspaceShellContext().availability).toBe("full")
  })
})

describe("sshWorkspaceCompletionSources", () => {
  it("never lists commands: only the host could, by running one per keystroke", async () => {
    const { sources, open } = setup()
    await expect(sources.listPathExecutables({ prefix: "kub" })).resolves.toEqual([])
    expect(open).not.toHaveBeenCalled()
  })

  it("lists the remote root for a bare name, by prefix, with directories marked", async () => {
    const { sources, list } = setup([
      entry("src", "dir"),
      entry("srv.txt", "file"),
      entry("Src-upper", "file"),
      entry("link", "symlink"),
      entry("README", "file"),
    ])
    await expect(sources.completePaths({ cwd: "/srv/app", fragment: "sr" })).resolves.toEqual([
      { name: "src", isDir: true },
      { name: "srv.txt", isDir: false },
    ])
    // The root as the facade spells it, not this machine's working directory.
    expect(list).toHaveBeenCalledWith(undefined)
  })

  it("lists a subdirectory relative to the root, and an absolute one as given", async () => {
    const { sources, list } = setup([entry("index.ts", "file")])
    await expect(sources.completePaths({ cwd: "/srv/app", fragment: "src/in" })).resolves.toEqual([
      { name: "index.ts", isDir: false },
    ])
    expect(list).toHaveBeenLastCalledWith("src/")
    await sources.completePaths({ cwd: "/srv/app", fragment: "/srv/app/lib/x" })
    expect(list).toHaveBeenLastCalledWith("/srv/app/lib/")
  })

  it("hides dotfiles unless the fragment asks for them", async () => {
    const { sources } = setup([entry(".env", "file"), entry(".git", "dir"), entry("app", "dir")])
    await expect(sources.completePaths({ cwd: "/srv/app", fragment: "" })).resolves.toEqual([
      { name: "app", isDir: true },
    ])
    await expect(sources.completePaths({ cwd: "/srv/app", fragment: ".g" })).resolves.toEqual([
      { name: ".git", isDir: true },
    ])
    await expect(
      sources.completePaths({ cwd: "/srv/app", fragment: "", showHidden: true })
    ).resolves.toHaveLength(3)
  })

  it("caps the answer", async () => {
    const { sources } = setup(Array.from({ length: 30 }, (_, i) => entry(`f${i}`, "file")))
    await expect(
      sources.completePaths({ cwd: "/srv/app", fragment: "f", limit: 5 })
    ).resolves.toHaveLength(5)
  })

  it("completes nothing outside the root, for `~`, or when the host cannot be reached", async () => {
    const refused = setup(new RemoteWorkspaceConfinementError("/etc/", "/srv/app"))
    await expect(
      refused.sources.completePaths({ cwd: "/srv/app", fragment: "/etc/pa" })
    ).resolves.toEqual([])
    await expect(
      refused.sources.completePaths({ cwd: "/srv/app", fragment: "../x" })
    ).resolves.toEqual([])

    const home = setup([entry("x", "file")])
    await expect(home.sources.completePaths({ cwd: "/srv/app", fragment: "~/x" })).resolves.toEqual(
      []
    )
    expect(home.list).not.toHaveBeenCalled()

    const offline = setup(new Error("connection refused"))
    await expect(
      offline.sources.completePaths({ cwd: "/srv/app", fragment: "x" })
    ).resolves.toEqual([])
  })

  it("lists a directory once while typing inside it, and again once the listing is stale", async () => {
    const { sources, list, open, tick } = setup([entry("components", "dir")])
    await sources.completePaths({ cwd: "/srv/app", fragment: "src/c" })
    await sources.completePaths({ cwd: "/srv/app", fragment: "src/co" })
    await sources.completePaths({ cwd: "/srv/app", fragment: "src/com" })
    expect(list).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenCalledTimes(1)

    await sources.completePaths({ cwd: "/srv/app", fragment: "lib/a" })
    expect(list).toHaveBeenCalledTimes(2)

    await sources.completePaths({ cwd: "/srv/app", fragment: "lib/ab" })
    expect(list).toHaveBeenCalledTimes(2)
    tick(SSH_LISTING_TTL_MS)
    await sources.completePaths({ cwd: "/srv/app", fragment: "lib/abc" })
    expect(list).toHaveBeenCalledTimes(3)
  })
})
