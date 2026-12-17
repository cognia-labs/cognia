import type { SftpEntry } from "@/lib/sftp/client"
import type { SshHostProfile } from "@/lib/terminal/ssh-profiles"

import {
  LIGHTWEIGHT_SSH_BADGE,
  LIGHTWEIGHT_SSH_CAPABILITIES,
  LightweightSshTrustError,
  RemoteCommandStoppedError,
  RemoteWorkspaceConfinementError,
  RemoteWorkspaceProfileError,
  canOpenWorkspaceOn,
  lightweightSshWorkspaceUnavailable,
  openLightweightSshWorkspace,
  probeOpenSshTransport,
  type LightweightSshWorkspaceDeps,
} from "./lightweight-ssh-workspace"
import type { SshWorkspaceTrustDeps } from "./ssh-workspace-trust"

const PROFILE: SshHostProfile = {
  id: "ssh-1",
  name: "Dev Server",
  host: "dev.example.com",
  port: 22,
  username: "alice",
  authMethod: "agent",
  localForwards: [
    { id: "l1", localPort: 8080, remoteHost: "127.0.0.1", remotePort: 80, enabled: true },
  ],
  dynamicForwards: [{ id: "d1", localPort: 1080, enabled: true }],
}

const BINDING = { kind: "ssh" as const, profileId: "ssh-1", remoteRoot: "/home/alice/repo" }

/**
 * A remote filesystem as SFTP shows it: existing paths, and symlinks the
 * machine resolves. `realpath` of a missing path fails, as SFTP's does.
 */
function makeRemote(options: { links?: Record<string, string>; files?: string[] } = {}) {
  const links = options.links ?? {}
  const existing = new Set([
    "/",
    "/home",
    "/home/alice",
    "/home/alice/repo",
    "/home/alice/repo/src",
    "/home/alice/repo/src/a.ts",
    "/etc",
    "/etc/passwd",
    ...(options.files ?? []),
    ...Object.keys(links),
  ])
  const resolve = (path: string): string => {
    for (const [link, target] of Object.entries(links)) {
      if (path === link || path.startsWith(`${link}/`)) return target + path.slice(link.length)
    }
    return path
  }
  const entry = (path: string): SftpEntry => ({
    name: path.slice(path.lastIndexOf("/") + 1),
    path,
    kind: "file",
    size: 3,
    modified: 1,
    permissions: null,
  })
  const sftp = {
    realpath: jest.fn(async (_profileId: string, path: string) => {
      const resolved = resolve(path)
      if (!existing.has(path) && !existing.has(resolved)) throw new Error(`No such file: ${path}`)
      return resolved
    }),
    list: jest.fn(async (_profileId: string, path: string) => [entry(`${path}/a.ts`)]),
    stat: jest.fn(async (_profileId: string, path: string) => entry(path)),
    download: jest.fn(async () => new Blob(["hello"])),
    upload: jest.fn(async (_profileId: string, path: string) => {
      existing.add(path)
    }),
    mkdir: jest.fn(async (_profileId: string, path: string) => {
      existing.add(path)
    }),
    rename: jest.fn(async () => {}),
    remove: jest.fn(async () => {}),
  }
  return sftp
}

function makeTrust(initial: { trusted: boolean; fingerprints?: string[] }) {
  const granted = new Set<string>()
  let fingerprints = initial.fingerprints ?? ["SHA256:old"]
  const trust: SshWorkspaceTrustDeps & { repin: (next: string[]) => void } = {
    listHostKeys: jest.fn(async () =>
      fingerprints.map((fingerprint) => ({
        host: "dev.example.com",
        port: 22,
        keyType: "ssh-ed25519",
        fingerprint,
      }))
    ),
    status: jest.fn(async (key: string) => {
      const trusted = granted.has(key)
      return { path: key, canonical: key, root: key, trusted, restricted: !trusted } as never
    }),
    grant: jest.fn(async (key: string) => {
      granted.add(key)
      return { path: key, canonical: key, root: key, trusted: true, restricted: false } as never
    }),
    revoke: jest.fn(async (key: string) => {
      granted.delete(key)
      return { removed: [key] }
    }),
    repin: (next) => {
      fingerprints = next
    },
  }
  return { trust }
}

function setup(
  options: {
    trusted?: boolean
    links?: Record<string, string>
    profiles?: SshHostProfile[]
  } = {}
) {
  const sftp = makeRemote({ links: options.links })
  const { trust } = makeTrust({ trusted: options.trusted ?? false })
  const call = jest.fn(async () => ({
    exitCode: 0,
    stdout: "ok",
    stderr: "",
    truncated: false,
    durationMs: 5,
    hostKeyFingerprint: "SHA256:old",
    transport: "russh",
  }))
  const deps: LightweightSshWorkspaceDeps = {
    profiles: () => options.profiles ?? [PROFILE],
    call: call as unknown as LightweightSshWorkspaceDeps["call"],
    sftp,
    trust,
  }
  return { deps, sftp, trust, call }
}

async function trustFolder(trust: SshWorkspaceTrustDeps) {
  const { trustRemoteWorkspace } = await import("./ssh-workspace-trust")
  await trustRemoteWorkspace(PROFILE, "/home/alice/repo", trust)
}

describe("lightweight SSH workspace (D1.2)", () => {
  it("exposes honest no-sandbox / shell-equivalent / needs-desktop-connected security metadata", () => {
    expect(LIGHTWEIGHT_SSH_BADGE).toEqual({
      mode: "lightweight-ssh",
      isolationLevel: "none",
      shellEquivalent: true,
      needsDesktopConnected: true,
    })
    expect(LIGHTWEIGHT_SSH_CAPABILITIES.supported).toContain("sftpFiles")
    expect(LIGHTWEIGHT_SSH_CAPABILITIES.supported).toContain("builtinAgentRemoteTools")
    expect(LIGHTWEIGHT_SSH_CAPABILITIES.requiresHostInstall).toEqual([
      "offlineRuns",
      "sandboxIsolation",
      "scheduledTasks",
      "bots",
      "externalClis",
    ])
  })

  it("opens only on the desktop's own Host", () => {
    expect(
      lightweightSshWorkspaceUnavailable({ desktop: () => false, remoteHostActive: () => false })
    ).toBe("not-desktop")
    expect(
      lightweightSshWorkspaceUnavailable({ desktop: () => true, remoteHostActive: () => true })
    ).toBe("remote-host")
    expect(
      lightweightSshWorkspaceUnavailable({ desktop: () => true, remoteHostActive: () => false })
    ).toBeNull()
  })

  it("backs a workspace only with a complete profile dialed from this desktop", () => {
    expect(canOpenWorkspaceOn(PROFILE)).toBe(true)
    expect(canOpenWorkspaceOn({ ...PROFILE, hostScope: "host-2" })).toBe(false)
    expect(canOpenWorkspaceOn({ ...PROFILE, username: " " })).toBe(false)
    expect(canOpenWorkspaceOn({ ...PROFILE, host: "" })).toBe(false)
  })

  it("refuses a binding whose root is not an absolute path", () => {
    const { deps } = setup()
    expect(() =>
      openLightweightSshWorkspace({ ...BINDING, remoteRoot: "relative/path" }, deps)
    ).toThrow(RemoteWorkspaceConfinementError)
  })

  describe("confinement", () => {
    it("lists and reads inside the root, relative or absolute", async () => {
      const { deps, sftp } = setup()
      const ws = openLightweightSshWorkspace(BINDING, deps)
      await ws.list("src")
      expect(sftp.list).toHaveBeenCalledWith("ssh-1", "/home/alice/repo/src")
      await expect(ws.readFile("/home/alice/repo/src/a.ts")).resolves.toBe("hello")
      expect(await ws.resolve()).toBe("/home/alice/repo")
    })

    it("refuses `..`, an absolute path outside, and a symlink that escapes", async () => {
      const { deps, sftp } = setup({ links: { "/home/alice/repo/escape": "/etc" } })
      const ws = openLightweightSshWorkspace(BINDING, deps)
      await expect(ws.list("../")).rejects.toBeInstanceOf(RemoteWorkspaceConfinementError)
      await expect(ws.readFile("src/../../secret")).rejects.toBeInstanceOf(
        RemoteWorkspaceConfinementError
      )
      await expect(ws.readFile("/etc/passwd")).rejects.toBeInstanceOf(
        RemoteWorkspaceConfinementError
      )
      await expect(ws.readFile("escape/passwd")).rejects.toBeInstanceOf(
        RemoteWorkspaceConfinementError
      )
      expect(sftp.download).not.toHaveBeenCalled()
    })

    it("follows a root that is itself a link to where the machine puts it", async () => {
      const { deps, sftp } = setup({ links: { "/home/alice/repo": "/data/repo" } })
      // The link target exists on the machine.
      sftp.realpath.mockImplementation(async (_id: string, path: string) =>
        path.startsWith("/home/alice/repo") ? path.replace("/home/alice/repo", "/data/repo") : path
      )
      const ws = openLightweightSshWorkspace(BINDING, deps)
      expect(await ws.resolve("src")).toBe("/data/repo/src")
    })
  })

  describe("trust", () => {
    it("refuses every write and command in restricted mode, and touches nothing", async () => {
      const { deps, sftp, call } = setup()
      const ws = openLightweightSshWorkspace(BINDING, deps)
      await expect(ws.writeFile("src/b.ts", "x")).rejects.toBeInstanceOf(LightweightSshTrustError)
      await expect(ws.createDir("lib")).rejects.toBeInstanceOf(LightweightSshTrustError)
      await expect(ws.rename("src/a.ts", "src/c.ts")).rejects.toBeInstanceOf(
        LightweightSshTrustError
      )
      await expect(ws.remove("src/a.ts", false)).rejects.toBeInstanceOf(LightweightSshTrustError)
      await expect(ws.exec("rm -rf .")).rejects.toMatchObject({
        code: "lightweight_ssh_workspace_untrusted",
        operation: "exec",
        trust: "restricted",
      })
      expect(sftp.upload).not.toHaveBeenCalled()
      expect(sftp.mkdir).not.toHaveBeenCalled()
      expect(sftp.rename).not.toHaveBeenCalled()
      expect(sftp.remove).not.toHaveBeenCalled()
      expect(call).not.toHaveBeenCalled()
      // Reads still work.
      await expect(ws.readFile("src/a.ts")).resolves.toBe("hello")
    })

    it("writes a new file through its nearest existing ancestor once trusted", async () => {
      const { deps, sftp, trust } = setup()
      await trustFolder(trust)
      const ws = openLightweightSshWorkspace(BINDING, deps)
      await ws.writeFile("src/new/deep.ts", "x")
      expect(sftp.upload).toHaveBeenCalledWith(
        "ssh-1",
        "/home/alice/repo/src/new/deep.ts",
        expect.any(Blob)
      )
    })

    it("asks again at every write: a host key changed after the grant refuses the next one", async () => {
      const { deps, sftp, trust } = setup()
      await trustFolder(trust)
      const ws = openLightweightSshWorkspace(BINDING, deps)
      await ws.writeFile("src/b.ts", "x")
      expect(sftp.upload).toHaveBeenCalledTimes(1)

      // The server was rebuilt and its new key re-trusted in a terminal tab.
      ;(trust as unknown as { repin: (next: string[]) => void }).repin(["SHA256:new"])
      await expect(ws.writeFile("src/b.ts", "y")).rejects.toMatchObject({
        code: "lightweight_ssh_workspace_untrusted",
        trust: "restricted",
      })
      expect(sftp.upload).toHaveBeenCalledTimes(1)
      expect((await ws.trust()).state).toBe("restricted")
    })

    it("refuses while no host key is pinned for the server", async () => {
      const { deps, trust } = setup()
      ;(trust as unknown as { repin: (next: string[]) => void }).repin([])
      const ws = openLightweightSshWorkspace(BINDING, deps)
      await expect(ws.exec("ls")).rejects.toMatchObject({ trust: "unpinned" })
    })

    it("never deletes or renames the workspace root itself", async () => {
      const { deps, sftp, trust } = setup()
      await trustFolder(trust)
      const ws = openLightweightSshWorkspace(BINDING, deps)
      await expect(ws.remove(".", true)).rejects.toBeInstanceOf(RemoteWorkspaceConfinementError)
      await expect(ws.rename("", "../moved")).rejects.toBeInstanceOf(
        RemoteWorkspaceConfinementError
      )
      expect(sftp.remove).not.toHaveBeenCalled()
      expect(sftp.rename).not.toHaveBeenCalled()
    })
  })

  describe("commands", () => {
    it("runs in a confined folder without opening the profile's forwards", async () => {
      const { deps, call, trust } = setup()
      await trustFolder(trust)
      const ws = openLightweightSshWorkspace(BINDING, deps)
      const out = await ws.exec("git status -s", { cwd: "src", timeoutSecs: 30 })
      expect(out).toMatchObject({ exitCode: 0, cwd: "/home/alice/repo/src" })
      expect(out.security).toBe(LIGHTWEIGHT_SSH_BADGE)
      const [command, args] = call.mock.calls[0] as unknown as [
        string,
        { request: Record<string, unknown> },
      ]
      expect(command).toBe("ssh_exec_command")
      expect(args.request).toMatchObject({
        command: "git status -s",
        cwd: "/home/alice/repo/src",
        timeoutSecs: 30,
      })
      const profile = args.request.profile as Record<string, unknown>
      expect(profile.localForwards ?? []).toEqual([])
      expect(profile.dynamicForwards ?? []).toEqual([])
    })

    it("refuses a working directory outside the root and an empty command", async () => {
      const { deps, call, trust } = setup()
      await trustFolder(trust)
      const ws = openLightweightSshWorkspace(BINDING, deps)
      await expect(ws.exec("ls", { cwd: "/etc" })).rejects.toBeInstanceOf(
        RemoteWorkspaceConfinementError
      )
      await expect(ws.exec("  ")).rejects.toThrow(/must not be empty/)
      expect(call).not.toHaveBeenCalled()
    })

    it("runs the person's own command in restricted mode, in the root, like the terminal tab", async () => {
      // Not trusted, and not even pinned: the agent's `exec` refuses both.
      const { deps, call, trust } = setup()
      const ws = openLightweightSshWorkspace(BINDING, deps)
      await expect(ws.exec("make test")).rejects.toBeInstanceOf(LightweightSshTrustError)
      const out = await ws.personExec("make test", { timeoutSecs: 300 })
      expect(out).toMatchObject({ exitCode: 0, cwd: "/home/alice/repo" })
      expect(out.security).toBe(LIGHTWEIGHT_SSH_BADGE)
      expect(call).toHaveBeenCalledTimes(1)
      expect(call).toHaveBeenCalledWith(
        "ssh_exec_command",
        expect.objectContaining({
          request: expect.objectContaining({
            command: "make test",
            cwd: "/home/alice/repo",
            timeoutSecs: 300,
          }),
        })
      )
      ;(trust as unknown as { repin: (next: string[]) => void }).repin([])
      await expect(ws.personExec("uname -a")).resolves.toMatchObject({ exitCode: 0 })
    })

    it("still confines the person's command and refuses an empty one", async () => {
      const { deps, call } = setup()
      const ws = openLightweightSshWorkspace(BINDING, deps)
      await expect(ws.personExec("ls", { cwd: "../other" })).rejects.toBeInstanceOf(
        RemoteWorkspaceConfinementError
      )
      await expect(ws.personExec(" ")).rejects.toThrow(/must not be empty/)
      expect(call).not.toHaveBeenCalled()
    })
  })

  describe("stopping a command", () => {
    type Request = { request: Record<string, unknown> }

    /** A call whose `ssh_exec_command` answers when the test says so. */
    function held(cancelAnswers: boolean[]) {
      let answer!: (value: unknown) => void
      const call = jest.fn(async (command: string, _args?: unknown) => {
        if (command === "ssh_exec_command") return new Promise((resolve) => (answer = resolve))
        if (command === "ssh_exec_cancel") return cancelAnswers.shift() ?? true
        throw new Error(`unexpected ${command}`)
      })
      return { call, answer: (value: unknown) => answer(value) }
    }

    function stoppedResult(stopped: { sent: boolean; confirmed: boolean }) {
      return {
        exitCode: null,
        stdout: "",
        stderr: "",
        truncated: false,
        durationMs: 5,
        hostKeyFingerprint: "SHA256:old",
        transport: "russh",
        stopped,
      }
    }

    it("sends an exec id with a signal, and none without one", async () => {
      const { deps, call } = setup()
      const ws = openLightweightSshWorkspace(BINDING, deps)
      await ws.personExec("ls")
      await ws.personExec("ls", { signal: new AbortController().signal })
      const [first, second] = call.mock.calls as unknown as Array<[string, Request]>
      expect(first?.[1].request).not.toHaveProperty("execId")
      expect(second?.[1].request.execId).toMatch(/^ssh-exec-[0-9a-f-]{36}$/)
    })

    it("cancels by exec id, retrying until the command is registered, and says the host did not confirm", async () => {
      const { deps } = setup()
      // Not registered yet at the first cancel, registered at the second.
      const { call, answer } = held([false, true])
      const ws = openLightweightSshWorkspace(BINDING, {
        ...deps,
        call: call as unknown as LightweightSshWorkspaceDeps["call"],
      })
      const controller = new AbortController()
      const pending = ws.personExec("tail -f log", { signal: controller.signal })
      await new Promise((resolve) => setTimeout(resolve, 0))
      controller.abort()
      await new Promise((resolve) => setTimeout(resolve, 150))
      const sent = (call.mock.calls as unknown as Array<[string, Request]>).find(
        ([command]) => command === "ssh_exec_command"
      )
      const execId = sent?.[1].request.execId
      const cancels = call.mock.calls.filter(([command]) => command === "ssh_exec_cancel")
      expect(cancels).toEqual([
        ["ssh_exec_cancel", { id: execId }],
        ["ssh_exec_cancel", { id: execId }],
      ])
      answer(stoppedResult({ sent: true, confirmed: false }))
      const error = await pending.catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(RemoteCommandStoppedError)
      expect(error).toMatchObject({ code: "ssh_workspace_command_stopped", confirmed: false })
      expect((error as Error).message).toMatch(/did not confirm that it ended/)
    })

    it("reports a confirmed stop and a stop that landed before the command was sent", async () => {
      const { deps } = setup()
      for (const [stopped, pattern] of [
        [{ sent: true, confirmed: true }, /was stopped on/],
        [{ sent: false, confirmed: true }, /cancelled before it was sent/],
      ] as const) {
        const { call, answer } = held([])
        const ws = openLightweightSshWorkspace(BINDING, {
          ...deps,
          call: call as unknown as LightweightSshWorkspaceDeps["call"],
        })
        const controller = new AbortController()
        const pending = ws.personExec("make", { signal: controller.signal })
        await new Promise((resolve) => setTimeout(resolve, 0))
        controller.abort()
        answer(stoppedResult(stopped))
        const error = await pending.catch((caught: unknown) => caught)
        expect(error).toBeInstanceOf(RemoteCommandStoppedError)
        expect((error as RemoteCommandStoppedError).confirmed).toBe(true)
        expect((error as Error).message).toMatch(pattern)
      }
    })

    it("sends nothing when the call was cancelled before it started", async () => {
      const { deps, call } = setup()
      const ws = openLightweightSshWorkspace(BINDING, deps)
      const controller = new AbortController()
      controller.abort()
      await expect(ws.personExec("ls", { signal: controller.signal })).rejects.toMatchObject({
        code: "ssh_workspace_command_stopped",
        confirmed: true,
      })
      expect(call).not.toHaveBeenCalled()
    })

    it("stops cancelling once the command has answered on its own", async () => {
      const { deps } = setup()
      const { call, answer } = held([false, false, false])
      const ws = openLightweightSshWorkspace(BINDING, {
        ...deps,
        call: call as unknown as LightweightSshWorkspaceDeps["call"],
      })
      const controller = new AbortController()
      const pending = ws.personExec("ls", { signal: controller.signal })
      await new Promise((resolve) => setTimeout(resolve, 0))
      controller.abort()
      answer({ ...stoppedResult({ sent: true, confirmed: true }), stopped: null, exitCode: 0 })
      await expect(pending).resolves.toMatchObject({ exitCode: 0 })
      await new Promise((resolve) => setTimeout(resolve, 250))
      const cancels = call.mock.calls.filter(([command]) => command === "ssh_exec_cancel")
      expect(cancels.length).toBeLessThanOrEqual(1)
    })
  })

  describe("a `!` job", () => {
    it("starts the person's line in a restricted folder, confined to the root, with no forwards", async () => {
      const { deps, call, trust } = setup()
      call.mockResolvedValueOnce({ id: "ssh-job-1", status: "running" } as never)
      const ws = openLightweightSshWorkspace(BINDING, deps)
      // Restricted: the agent's exec refuses, the person's job does not.
      await expect(ws.exec("make test")).rejects.toBeInstanceOf(LightweightSshTrustError)
      await expect(
        ws.personStart("make test", {
          jobId: "ssh-job-1",
          sessionId: "sess-1",
          label: "Chat command",
          cwd: "src",
        })
      ).resolves.toMatchObject({ id: "ssh-job-1" })
      expect(trust.grant).not.toHaveBeenCalled()
      const [command, args] = call.mock.calls[0] as unknown as [
        string,
        { request: Record<string, unknown> },
      ]
      expect(command).toBe("ssh_exec_job_start")
      expect(args.request).toMatchObject({
        sessionId: "sess-1",
        jobId: "ssh-job-1",
        command: "make test",
        cwd: "/home/alice/repo/src",
        label: "Chat command",
      })
      const profile = args.request.profile as Record<string, unknown>
      expect(profile.localForwards ?? []).toEqual([])
      expect(profile.dynamicForwards ?? []).toEqual([])
    })

    it("runs in the root by default and refuses a folder outside it or an empty line", async () => {
      const { deps, call } = setup()
      const ws = openLightweightSshWorkspace(BINDING, deps)
      await expect(
        ws.personStart("ls", { jobId: "j", sessionId: "s", cwd: "/etc" })
      ).rejects.toBeInstanceOf(RemoteWorkspaceConfinementError)
      await expect(ws.personStart("  ", { jobId: "j", sessionId: "s" })).rejects.toThrow(
        /must not be empty/
      )
      expect(call).not.toHaveBeenCalled()
      await ws.personStart("ls", { jobId: "j", sessionId: "s" })
      expect(call).toHaveBeenCalledWith(
        "ssh_exec_job_start",
        expect.objectContaining({
          request: expect.objectContaining({ cwd: "/home/alice/repo", jobId: "j" }),
        })
      )
      expect(
        (call.mock.calls[0] as unknown as [string, { request: object }])[1].request
      ).not.toHaveProperty("label")
    })
  })

  describe("the saved profile", () => {
    it("is read at each operation: a removed or remote-scoped host stops the workspace", async () => {
      const profiles = [PROFILE]
      const { deps } = setup({ profiles })
      const ws = openLightweightSshWorkspace(BINDING, { ...deps, profiles: () => profiles })
      profiles.splice(0, 1)
      await expect(ws.list()).rejects.toBeInstanceOf(RemoteWorkspaceProfileError)
      profiles.push({ ...PROFILE, hostScope: "host-2" })
      await expect(ws.list()).rejects.toMatchObject({
        code: "remote_workspace_profile_unavailable",
      })
    })
  })

  it("adapts to the project file tree with paths relative to the tree root", async () => {
    const { deps, sftp, trust } = setup()
    await trustFolder(trust)
    const tree = openLightweightSshWorkspace(BINDING, deps).fileTreeDeps()
    const listed = await tree.listDir("/home/alice/repo", "src")
    expect(sftp.list).toHaveBeenCalledWith("ssh-1", "/home/alice/repo/src")
    expect(listed[0]).toMatchObject({ relPath: "src/a.ts", isDir: false })
    await tree.writeFile("/home/alice/repo", "src/z.ts", "x")
    expect(sftp.upload).toHaveBeenLastCalledWith(
      "ssh-1",
      "/home/alice/repo/src/z.ts",
      expect.any(Blob)
    )
    await expect(tree.readFile!("/home/alice/repo", "src/a.ts")).resolves.toBe("hello")
  })

  it("reports OpenSSH probe unavailable outside Tauri", async () => {
    await expect(probeOpenSshTransport()).resolves.toEqual({
      available: false,
      path: null,
      version: null,
    })
  })
})
