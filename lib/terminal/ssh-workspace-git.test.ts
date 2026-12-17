import {
  LightweightSshTrustError,
  type LightweightSshExecOptions,
  type LightweightSshExecResult,
  type LightweightSshWorkspaceHandle,
} from "./lightweight-ssh-workspace"
import {
  SSH_GIT_MAX_OUTPUT_BYTES,
  SSH_GIT_TIMEOUT_SECS,
  SshWorkspaceGitError,
  SshWorkspaceHostUnverifiedError,
  SshWorkspaceInitRefusedError,
  SshWorkspaceUnreachableError,
  createSshWorkspaceGit,
  gitCommandLine,
  initSshWorkspaceRepository,
  inspectSshWorkspaceRepository,
  isSshWorkspaceDisconnect,
  parseGitVersion,
  shellQuote,
} from "./ssh-workspace-git"

const BINDING = { kind: "ssh" as const, profileId: "box", remoteRoot: "/srv/app" }

type Answer = Partial<LightweightSshExecResult> | Error

function fakeHandle(answer: (command: string, options: LightweightSshExecOptions) => Answer) {
  const calls: Array<{ command: string; options: LightweightSshExecOptions }> = []
  const handle = {
    binding: BINDING,
    remoteRoot: "/srv/app",
    profile: () => ({ name: "Box" }),
    trust: jest.fn(async () => ({ state: "trusted", key: "k", fingerprints: [] })),
    resolve: jest.fn(async (path?: string) => path ?? "/srv/app"),
    exec: jest.fn(async (command: string, options: LightweightSshExecOptions = {}) => {
      calls.push({ command, options })
      const result = answer(command, options)
      if (result instanceof Error) throw result
      return {
        exitCode: 0,
        stdout: "",
        stderr: "",
        truncated: false,
        durationMs: 1,
        hostKeyFingerprint: "SHA256:x",
        transport: "russh",
        cwd: options.cwd ?? "/srv/app",
        security: {},
        ...result,
      } as LightweightSshExecResult
    }),
    personExec: jest.fn(),
    personStart: jest.fn(),
  } as unknown as LightweightSshWorkspaceHandle
  return { handle, calls }
}

function channelOver(answer: (command: string, options: LightweightSshExecOptions) => Answer) {
  const fake = fakeHandle(answer)
  return { ...fake, channel: createSshWorkspaceGit(BINDING, { open: () => fake.handle }) }
}

const PREAMBLE =
  "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR; " +
  "cognia_n=$(git config --get user.name 2>/dev/null); [ -n \"$cognia_n\" ] || cognia_n='Cognia Agent'; " +
  "cognia_e=$(git config --get user.email 2>/dev/null); [ -n \"$cognia_e\" ] || cognia_e='agent@cognia.invalid'; " +
  'GIT_AUTHOR_NAME="$cognia_n" GIT_COMMITTER_NAME="$cognia_n" ' +
  'GIT_AUTHOR_EMAIL="$cognia_e" GIT_COMMITTER_EMAIL="$cognia_e"'

describe("shellQuote", () => {
  it("single-quotes like the exec's own cwd wrapper", () => {
    expect(shellQuote("/srv/my 'app'/-dir")).toBe(`'/srv/my '"'"'app'"'"'/-dir'`)
    expect(shellQuote("$(rm -rf /)")).toBe("'$(rm -rf /)'")
    expect(shellQuote("")).toBe("''")
  })

  it("refuses a NUL byte", () => {
    expect(() => shellQuote("a\u0000b")).toThrow("NUL")
  })
})

describe("gitCommandLine", () => {
  it("runs Git as the Host does: hooks off, optional locks off, identity fallback, every argument quoted", () => {
    expect(
      gitCommandLine(["worktree", "add", "-b", "cognia/squad/r 1/t'1", "/srv/app/.git/x y"])
    ).toBe(
      `${PREAMBLE} GIT_OPTIONAL_LOCKS=0 git -c core.hooksPath=/dev/null -c core.quotepath=off ` +
        `'worktree' 'add' '-b' 'cognia/squad/r 1/t'"'"'1' '/srv/app/.git/x y'`
    )
  })

  it("sets extra variables quoted, and refuses an invalid name", () => {
    expect(gitCommandLine(["write-tree"], { env: { GIT_INDEX_FILE: "/srv/app/.git/idx 1" } })).toBe(
      `${PREAMBLE} GIT_INDEX_FILE='/srv/app/.git/idx 1' GIT_OPTIONAL_LOCKS=0 git -c core.hooksPath=/dev/null -c core.quotepath=off 'write-tree'`
    )
    expect(() => gitCommandLine(["status"], { env: { "A;rm": "x" } })).toThrow("invalid")
    expect(() => gitCommandLine([])).toThrow("arguments")
  })
})

describe("createSshWorkspaceGit", () => {
  it("runs through the trust-gated agent exec with the ceilings, never personExec", async () => {
    const { channel, calls, handle } = channelOver(() => ({ stdout: "abc\n" }))
    const controller = new AbortController()
    const result = await channel.git(["rev-parse", "HEAD"], {
      cwd: "/srv/app/.git/cognia-worktrees/r/t",
      signal: controller.signal,
    })
    expect(result).toEqual({ exitCode: 0, stdout: "abc\n", stderr: "" })
    expect(calls).toHaveLength(1)
    expect(calls[0].command).toBe(
      `${PREAMBLE} GIT_OPTIONAL_LOCKS=0 git -c core.hooksPath=/dev/null -c core.quotepath=off 'rev-parse' 'HEAD'`
    )
    expect(calls[0].options).toEqual({
      cwd: "/srv/app/.git/cognia-worktrees/r/t",
      timeoutSecs: SSH_GIT_TIMEOUT_SECS,
      maxOutputBytes: SSH_GIT_MAX_OUTPUT_BYTES,
      signal: controller.signal,
    })
    expect(handle.personExec).not.toHaveBeenCalled()
    expect(handle.personStart).not.toHaveBeenCalled()
  })

  it("throws a typed Git error on a failing exit, unless the exit is an answer", async () => {
    const { channel } = channelOver(() => ({ exitCode: 1, stderr: "CONFLICT" }))
    await expect(channel.git(["merge", "x"])).rejects.toBeInstanceOf(SshWorkspaceGitError)
    await expect(channel.git(["merge", "x"], { okExitCodes: [0, 1] })).resolves.toMatchObject({
      exitCode: 1,
    })
  })

  it("never accepts a truncated or signalled output", async () => {
    const truncated = channelOver(() => ({ truncated: true }))
    await expect(truncated.channel.git(["log"])).rejects.toMatchObject({ truncated: true })
    const killed = channelOver(() => ({ exitCode: null }))
    await expect(killed.channel.shell("sleep 1")).rejects.toBeInstanceOf(SshWorkspaceGitError)
  })

  it("passes the facade's typed refusals through: an untrusted folder stays a trust error", async () => {
    const { channel, calls } = channelOver(
      () => new LightweightSshTrustError("Box:/srv/app", "exec", "restricted")
    )
    await expect(channel.git(["status"])).rejects.toBeInstanceOf(LightweightSshTrustError)
    expect(calls).toHaveLength(1)
  })

  it("names a dropped host unreachable after a probe that also fails", async () => {
    const { channel, calls } = channelOver(() => new Error("connection reset by peer"))
    const error = await channel.git(["status"]).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(SshWorkspaceUnreachableError)
    expect(isSshWorkspaceDisconnect(error)).toBe(true)
    expect(calls.map((call) => call.command)[1]).toBe("true")
  })

  it("rethrows a failure when the host still answers the probe", async () => {
    const { channel } = channelOver((command) =>
      command === "true" ? { exitCode: 0 } : new Error("weird")
    )
    await expect(channel.git(["status"])).rejects.toThrow("weird")
  })

  it("types a changed or unknown host key and a sign-in challenge without probing", async () => {
    const changed = channelOver(
      () =>
        new Error(
          'ssh_host_key_changed:{"host":"box","port":22,"knownFingerprint":"a","presentedFingerprint":"b"}'
        )
    )
    await expect(changed.channel.git(["status"])).rejects.toMatchObject({
      code: "ssh_workspace_host_unverified",
      reason: "host_key_changed",
    })
    expect(changed.calls).toHaveLength(1)
    const unknown = channelOver(
      () =>
        new Error(
          'ssh_host_key_unknown:{"host":"box","port":22,"keyType":"ed25519","presentedFingerprint":"b"}'
        )
    )
    await expect(unknown.channel.git(["status"])).rejects.toBeInstanceOf(
      SshWorkspaceHostUnverifiedError
    )
    const otp = channelOver(
      () =>
        new Error(
          'ssh_keyboard_interactive_required:{"name":"","instructions":"","prompts":["OTP"]}'
        )
    )
    await expect(otp.channel.git(["status"])).rejects.toMatchObject({ reason: "sign_in_required" })
  })

  it("reports reachability", async () => {
    expect(await channelOver(() => ({ exitCode: 0 })).channel.reachable()).toBe(true)
    expect(await channelOver(() => new Error("timeout")).channel.reachable()).toBe(false)
  })
})

function inspection(fields: Record<string, string>): string {
  return Object.entries(fields)
    .map(([key, value]) => `${key}=${value}\u0000`)
    .join("")
}

const REPO = {
  git: "git version 2.43.0",
  repo: "yes",
  gitdir: ".git",
  bare: "false",
  ingitdir: "false",
  top: "/srv/app",
  pwd: "/srv/app",
  dotgit: "dir",
  head: "abc",
  branch: "main",
  dirty: "0",
}

describe("inspectSshWorkspaceRepository", () => {
  const inspect = (fields: Record<string, string>) =>
    inspectSshWorkspaceRepository(channelOver(() => ({ stdout: inspection(fields) })).channel)

  it("reads a usable repository", async () => {
    await expect(inspect({ ...REPO, dirty: "2" })).resolves.toEqual({
      kind: "repository",
      gitVersion: "git version 2.43.0",
      head: "abc",
      branch: "main",
      dirtyFiles: 2,
    })
    await expect(inspect({ ...REPO, head: "", branch: "" })).resolves.toMatchObject({
      head: null,
      branch: null,
    })
  })

  it("tells missing and old Git apart", async () => {
    await expect(inspect({ git: "" })).resolves.toEqual({ kind: "git_missing" })
    await expect(inspect({ git: "git version 2.11.0" })).resolves.toEqual({
      kind: "git_too_old",
      version: "git version 2.11.0",
    })
  })

  it("tells a folder inside no repository from a nested one", async () => {
    await expect(inspect({ git: REPO.git, repo: "none" })).resolves.toEqual({
      kind: "not_repository",
      gitVersion: REPO.git,
    })
    await expect(inspect({ ...REPO, pwd: "/srv/app/src" })).resolves.toEqual({
      kind: "not_repository_root",
      topLevel: "/srv/app",
      gitVersion: REPO.git,
    })
    await expect(inspect({ ...REPO, bare: "true", top: "" })).resolves.toMatchObject({
      kind: "not_repository_root",
      topLevel: null,
    })
    await expect(inspect({ ...REPO, ingitdir: "true" })).resolves.toMatchObject({
      kind: "not_repository_root",
    })
    await expect(inspect({ ...REPO, dotgit: "file" })).resolves.toEqual({
      kind: "linked_checkout",
      gitVersion: REPO.git,
    })
  })

  it("parses Git versions", () => {
    expect(parseGitVersion("git version 2.39.3 (Apple Git-146)")).toEqual([2, 39])
    expect(parseGitVersion("nope")).toBeNull()
  })
})

describe("initSshWorkspaceRepository", () => {
  function scripted(states: Array<Record<string, string>>, staged = "") {
    let inspections = 0
    return channelOver((command) => {
      if (command.includes("command -v git")) return { stdout: inspection(states[inspections++]) }
      if (command.includes("'diff' '--cached'")) return { stdout: staged }
      return {}
    })
  }

  it("initializes a folder inside no repository, keeping credentials out of the first commit", async () => {
    const { channel, calls } = scripted(
      [{ git: REPO.git, repo: "none" }, REPO],
      "src/a.ts\u0000.env\u0000config/id_rsa\u0000"
    )
    const state = await initSshWorkspaceRepository(channel, {
      exclude: (path) => path === ".env" || path.endsWith("id_rsa"),
    })
    expect(state).toMatchObject({ kind: "repository", head: "abc" })
    const gitCalls = calls
      .map((call) => call.command)
      .filter((command) => !command.includes("command -v git"))
      .map((command) => command.slice(command.indexOf("core.quotepath=off ") + 19))
    expect(gitCalls).toEqual([
      "'init' '-q'",
      "'add' '-A' '--' '.'",
      "'diff' '--cached' '--name-only' '-z'",
      "'--literal-pathspecs' 'rm' '-q' '--cached' '--ignore-unmatch' '--' '.env' 'config/id_rsa'",
      "'commit' '-q' '--allow-empty' '-m' 'Initial commit'",
    ])
  })

  it("gives an unborn repository its first commit without init", async () => {
    const { channel, calls } = scripted([{ ...REPO, head: "" }, REPO], "a.ts\u0000")
    await initSshWorkspaceRepository(channel, { exclude: () => false })
    expect(calls.some((call) => call.command.includes("'init'"))).toBe(false)
    expect(calls.some((call) => call.command.includes("'rm'"))).toBe(false)
  })

  it("never initializes inside an existing repository", async () => {
    const nested = scripted([{ ...REPO, pwd: "/srv/app/src" }])
    await expect(
      initSshWorkspaceRepository(nested.channel, { exclude: () => false })
    ).rejects.toBeInstanceOf(SshWorkspaceInitRefusedError)
    expect(nested.calls).toHaveLength(1)
    const committed = scripted([REPO])
    await expect(
      initSshWorkspaceRepository(committed.channel, { exclude: () => false })
    ).rejects.toMatchObject({ state: "repository" })
  })
})
