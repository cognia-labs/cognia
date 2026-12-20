/**
 * The SSH Squad controller against real Git. A temporary repository (with a
 * space in its path) stands in for the folder on the SSH host, and the
 * controller drives it through the real trust-gated channel
 * (`createSshWorkspaceGit`) over a handle whose `exec` runs each command line
 * in a local shell: what the host would run, quoting included, minus the
 * network.
 */

import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type {
  LightweightSshExecOptions,
  LightweightSshExecResult,
  LightweightSshWorkspaceHandle,
} from "@/lib/terminal/lightweight-ssh-workspace"
import {
  createSshWorkspaceGit,
  gitCommandLine,
  SshWorkspaceHostUnverifiedError,
  SshWorkspaceUnreachableError,
} from "@/lib/terminal/ssh-workspace-git"
import { LightweightSshTrustError } from "@/lib/terminal/lightweight-ssh-workspace"
import type { AgentTeam } from "@cognia/plugin-contract/types/agent/agent-team"

import { RECOVERY_REASONS } from "../durable/team-recovery"
import {
  AgentTeamSshWorkspaceController,
  SSH_SQUAD_OWNER_FILE,
  SSH_SQUAD_WAIT_REASONS,
  parseRawChanges,
  parseWorktreeList,
  readFrozenRemoteWorkspace,
  sshSquadBranch,
  sshSquadRunDir,
  sshSquadTeamView,
  sshSquadWaitReason,
  sshSquadWorktreePath,
} from "./ssh-workspace-controller"

jest.setTimeout(120_000)

const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
}

function sh(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    env: {
      ...ENV,
      GIT_AUTHOR_NAME: "Person",
      GIT_AUTHOR_EMAIL: "person@example.invalid",
      GIT_COMMITTER_NAME: "Person",
      GIT_COMMITTER_EMAIL: "person@example.invalid",
    },
    encoding: "utf8",
  }).trim()
}

/** An SSH workspace handle whose exec is a local shell in `root`. */
function localHandle(root: string) {
  const commands: Array<{ command: string; cwd: string }> = []
  const handle = {
    remoteRoot: root,
    profile: () => ({ name: "Box" }),
    trust: async () => ({ state: "trusted", key: "k", fingerprints: [] }),
    resolve: async (path?: string) => path ?? root,
    exec: async (command: string, options: LightweightSshExecOptions = {}) => {
      const cwd = options.cwd ?? root
      commands.push({ command, cwd })
      const result = spawnSync("sh", ["-c", command], {
        cwd,
        input: options.stdin,
        env: ENV,
        encoding: "utf8",
      })
      return {
        exitCode: result.status,
        stdout: result.stdout,
        stderr: result.stderr,
        truncated: false,
        durationMs: 1,
        hostKeyFingerprint: "SHA256:x",
        transport: "russh",
        cwd,
        security: {},
      } as unknown as LightweightSshExecResult
    },
    personExec: () => {
      throw new Error("a Squad never runs person-typed commands")
    },
    personStart: () => {
      throw new Error("a Squad never runs person-typed commands")
    },
  } as unknown as LightweightSshWorkspaceHandle
  return { handle, commands }
}

let parent: string
let root: string

function channelFor(path = root) {
  const local = localHandle(path)
  const channel = createSshWorkspaceGit(
    { kind: "ssh", profileId: "box", remoteRoot: path },
    { open: () => local.handle }
  )
  return { channel, commands: local.commands }
}

function controller(
  options: Partial<ConstructorParameters<typeof AgentTeamSshWorkspaceController>[0]> = {}
) {
  const { channel, commands } = channelFor()
  let next = 0
  const ctl = new AgentTeamSshWorkspaceController({
    runId: "run_1",
    ownerId: "desktop",
    channel,
    newId: () => `id-${++next}`,
    now: () => 1_000,
    ...options,
  })
  return { ctl, commands }
}

beforeEach(() => {
  parent = realpathSync(mkdtempSync(join(tmpdir(), "cognia-ssh-squad-")))
  root = join(parent, "my app")
  execFileSync("mkdir", [root])
  sh(root, ["init", "-q", "-b", "main"])
  writeFileSync(join(root, "a.txt"), "one\ntwo\nthree\n")
  writeFileSync(join(root, ".gitignore"), "node_modules/\n")
  sh(root, ["add", "-A"])
  sh(root, ["commit", "-q", "-m", "base"])
})

afterEach(() => {
  rmSync(parent, { recursive: true, force: true })
})

describe("names and parsers", () => {
  it("names member branches and worktrees from sanitized segments", () => {
    expect(sshSquadBranch("run_1", "tm 1", "task/1")).toBe("cognia/squad/run_1/tm-1/task-1")
    expect(sshSquadWorktreePath("/srv/app/.git/", "run_1", "tm-1", "task-1")).toBe(
      "/srv/app/.git/cognia-worktrees/run_1/tm-1/task-1"
    )
  })

  it("parses porcelain worktree lists, detached entries included", () => {
    expect(
      parseWorktreeList(
        [
          "worktree /srv/app",
          "HEAD aaa",
          "branch refs/heads/main",
          "",
          "worktree /srv/app/.git/cognia-worktrees/r/t/k",
          "HEAD bbb",
          "detached",
          "",
        ].join("\n")
      )
    ).toEqual([
      { path: "/srv/app", head: "aaa", branch: "refs/heads/main" },
      { path: "/srv/app/.git/cognia-worktrees/r/t/k", head: "bbb", branch: null },
    ])
  })

  it("reads raw diff-tree output with numstat counts into turn changes", () => {
    const raw = [
      ":000000 100644 0000000 1111111 A",
      "new.txt",
      ":100644 100644 2222222 3333333 M",
      "a.txt",
      ":100644 000000 4444444 0000000 D",
      "gone.txt",
      ":100644 100644 5555555 5555555 R100",
      "old.txt",
      "moved.txt",
      ":000000 120000 0000000 6666666 A",
      "link",
      ":000000 100644 0000000 7777777 A",
      "blob.bin",
      ":000000 100644 0000000 8888888 A",
      ".env",
      "",
    ].join("\u0000")
    const numstat = [
      "1\t0\tnew.txt",
      "2\t1\ta.txt",
      "0\t3\tgone.txt",
      "0\t0\t",
      "old.txt",
      "moved.txt",
      "1\t0\tlink",
      "-\t-\tblob.bin",
      "1\t0\t.env",
      "",
    ].join("\u0000")
    const changes = parseRawChanges(raw, numstat, { runId: "turn", agentId: "tm", revision: 3 })
    expect(
      changes.map((c) => [
        c.path,
        c.kind,
        c.oldPath,
        c.hash,
        c.beforeHash,
        c.insertions,
        c.deletions,
        c.binary,
        c.resourceKind,
        c.sensitive,
      ])
    ).toEqual([
      ["new.txt", "created", null, "1111111", null, 1, 0, false, "file", false],
      ["a.txt", "modified", null, "3333333", "2222222", 2, 1, false, "file", false],
      ["gone.txt", "deleted", null, null, "4444444", 0, 3, false, "file", false],
      ["moved.txt", "renamed", "old.txt", "5555555", "5555555", 0, 0, false, "file", false],
      ["link", "created", null, "6666666", null, 1, 0, false, "symlink", false],
      ["blob.bin", "created", null, "7777777", null, null, null, true, "file", false],
      [".env", "created", null, "8888888", null, 1, 0, false, "file", true],
    ])
    expect(changes.every((c) => c.revision === 3 && c.runId === "turn" && c.agentId === "tm")).toBe(
      true
    )
  })
})

describe("frozen constraints and the team view", () => {
  const BINDING = { kind: "ssh" as const, profileId: "box", remoteRoot: "/srv/app" }

  it("reads the frozen binding, null for a local run, and refuses anything else", () => {
    expect(readFrozenRemoteWorkspace({ version: 1, remoteWorkspace: BINDING })).toEqual(BINDING)
    expect(readFrozenRemoteWorkspace({ version: 1 })).toBeNull()
    expect(readFrozenRemoteWorkspace(undefined)).toBeNull()
    expect(readFrozenRemoteWorkspace({ remoteWorkspace: undefined })).toBeNull()
    for (const value of [
      null,
      "ssh:box:/srv/app",
      { ...BINDING, kind: "local" },
      { ...BINDING, profileId: "" },
      { ...BINDING, remoteRoot: "/srv/app/" },
      { ...BINDING, remoteRoot: "srv/app" },
      { ...BINDING, remoteRoot: 7 },
    ]) {
      expect(readFrozenRemoteWorkspace({ remoteWorkspace: value })).toBe("invalid")
    }
  })

  it("sees the folder as the Squad's one primary repository, keeping its id", () => {
    const team = {
      id: "t",
      config: {
        workingDir: "/Users/me/app",
        repositories: [{ id: "app", role: "primary", path: "/Users/me/app", writable: true }],
      },
    } as unknown as AgentTeam
    const view = sshSquadTeamView(team, BINDING)
    expect(view.config.repositories).toEqual([
      { id: "app", role: "primary", path: "/srv/app", writable: true },
    ])
    expect(view.config).not.toHaveProperty("workingDir")
    expect(
      sshSquadTeamView({ id: "t", config: {} } as unknown as AgentTeam, BINDING).config.repositories
    ).toEqual([{ id: "primary", role: "primary", path: "/srv/app", writable: true }])
  })
})

describe("sshSquadWaitReason", () => {
  it("maps the channel's typed errors through aggregates and causes", () => {
    const unreachable = new SshWorkspaceUnreachableError("box:/srv/app")
    const unverified = new SshWorkspaceHostUnverifiedError("box:/srv/app", "host_key_changed")
    const untrusted = new LightweightSshTrustError("box:/srv/app", "exec" as never, "restricted")
    expect(sshSquadWaitReason(unreachable)).toBe("ssh_host_unreachable")
    expect(sshSquadWaitReason(unverified)).toBe("ssh_host_unverified")
    expect(sshSquadWaitReason(untrusted)).toBe("ssh_workspace_untrusted")
    expect(
      sshSquadWaitReason(new AggregateError([new Error("setup"), unreachable], "cleanup"))
    ).toBe("ssh_host_unreachable")
    expect(sshSquadWaitReason(new Error("wrapped", { cause: unverified }))).toBe(
      "ssh_host_unverified"
    )
    expect(sshSquadWaitReason(new Error("the member's own failure"))).toBeNull()
    expect(sshSquadWaitReason(undefined)).toBeNull()
  })

  it("names only reasons the recovery review knows", () => {
    for (const reason of SSH_SQUAD_WAIT_REASONS) expect(RECOVERY_REASONS.has(reason)).toBe(true)
  })
})

describe("AgentTeamSshWorkspaceController: the Git it runs", () => {
  it("cuts a member worktree with these exact commands, every argument quoted", async () => {
    const { ctl, commands } = controller()
    const base = sh(root, ["rev-parse", "HEAD"])
    const lease = await ctl.openDispatch({
      taskId: "task-1",
      teammateId: "tm-1",
      teammateName: "Ann",
      repositoryId: "app",
    })
    const gitDir = `${root}/.git`
    const worktree = `${gitDir}/cognia-worktrees/run_1/tm-1/task-1`
    const branch = "cognia/squad/run_1/tm-1/task-1"
    expect(commands.map((entry) => entry.command)).toEqual([
      gitCommandLine(["rev-parse", "--absolute-git-dir"]),
      gitCommandLine(["rev-parse", "--verify", "-q", "HEAD^{commit}"]),
      gitCommandLine(["symbolic-ref", "-q", "HEAD"]),
      gitCommandLine(["worktree", "list", "--porcelain"]),
      expect.stringContaining(`if mkdir '${gitDir}/cognia-worktrees/run_1'`),
      gitCommandLine(["rev-parse", "-q", "--verify", `refs/heads/${branch}`]),
      gitCommandLine(["worktree", "add", "--quiet", "-b", branch, worktree, base]),
      gitCommandLine(["rev-parse", "HEAD"]),
    ])
    // The folder's path has a space: it reaches the shell as one argument.
    expect(commands[6]!.command).toContain(`'${worktree}'`)
    expect(commands[7]!.cwd).toBe(worktree)
    expect(lease).toMatchObject({
      bundleTurnId: "ssh-turn:run_1:task-1:tm-1:a1",
      primaryAlias: worktree,
      additionalAliases: [],
      branch,
    })
    expect(sh(root, ["rev-parse", `refs/heads/${branch}`])).toBe(base)
    expect(existsSync(join(worktree, "a.txt"))).toBe(true)
  })

  it("commits a ready turn on the member branch without credential files, and reports it", async () => {
    const { ctl, commands } = controller()
    const lease = await ctl.openDispatch({
      taskId: "task-1",
      teammateId: "tm-1",
      teammateName: "Ann",
      repositoryId: "app",
    })
    writeFileSync(join(lease.primaryAlias, "b.txt"), "new\n")
    writeFileSync(join(lease.primaryAlias, "a.txt"), "one\ntwo\nthree\nfour\n")
    writeFileSync(join(lease.primaryAlias, ".env"), "SECRET=1\n")
    commands.length = 0
    const changes = await lease.settle("ready")
    expect(commands.map((entry) => entry.command)).toEqual([
      gitCommandLine(["add", "-A", "--", "."]),
      gitCommandLine(["diff", "--cached", "--name-status", "-z", "-M", "HEAD", "--"]),
      gitCommandLine(["--literal-pathspecs", "reset", "-q", "HEAD", "--", ".env"]),
      gitCommandLine(["diff", "--cached", "--quiet"]),
      gitCommandLine(["commit", "-q", "--no-verify", "-m", "Ann: task-1"]),
      gitCommandLine(["rev-parse", "HEAD"]),
      expect.stringContaining("'diff-tree' '-r' '-z' '--raw' '-M' '--no-commit-id'"),
      expect.stringContaining("'diff-tree' '-r' '-z' '--numstat' '-M' '--no-commit-id'"),
    ])
    expect(changes.map((change) => [change.path, change.kind, change.insertions])).toEqual([
      ["a.txt", "modified", 1],
      ["b.txt", "created", 1],
    ])
    const branch = "cognia/squad/run_1/tm-1/task-1"
    expect(sh(root, ["ls-tree", "--name-only", branch])).not.toContain(".env")
    expect(sh(root, ["log", "-1", "--format=%an <%ae> %s", branch])).toBe(
      "Cognia Agent <agent@cognia.invalid> Ann: task-1"
    )
    // The credential file stays in the worktree, untracked, for the member.
    expect(existsSync(join(lease.primaryAlias, ".env"))).toBe(true)
    // Settling twice commits once.
    await expect(lease.settle("ready")).resolves.toBe(changes)
  })

  it("keeps tracked credential edits, deletions and renames out of the turn on both sides", async () => {
    const tracked = [".env.example", ".env.deleted", ".env.renamed", "public.txt"]
    for (const path of tracked) writeFileSync(join(root, path), `base ${path}\n`)
    sh(root, ["add", "--", ...tracked])
    sh(root, ["commit", "-q", "-m", "tracked examples"])
    const { ctl } = controller()
    const lease = await ctl.openDispatch({
      taskId: "task-1",
      teammateId: "tm-1",
      repositoryId: "app",
    })
    const dir = lease.primaryAlias
    writeFileSync(join(dir, ".env.example"), "edited\n")
    rmSync(join(dir, ".env.deleted"))
    renameSync(join(dir, ".env.renamed"), join(dir, "renamed.txt"))
    renameSync(join(dir, "public.txt"), join(dir, ".env.new"))
    writeFileSync(join(dir, "b.txt"), "new\n")

    expect((await lease.settle("ready")).map((change) => change.path)).toEqual(["b.txt"])
    expect(sh(dir, ["diff", "--name-only", "main", "HEAD"])).toBe("b.txt")
    expect(sh(dir, ["diff", "--cached", "--name-only"])).toBe("")
    expect(sh(dir, ["diff", "--name-only"]).split("\n")).toEqual([...tracked].sort())
    expect(sh(dir, ["ls-files", "--others"])).toBe(".env.new\nrenamed.txt")
  })

  it("leaves a failed or cancelled turn's edits uncommitted for the retry", async () => {
    const { ctl } = controller()
    const first = await ctl.openDispatch({
      taskId: "task-1",
      teammateId: "tm-1",
      repositoryId: "app",
    })
    writeFileSync(join(first.primaryAlias, "b.txt"), "draft\n")
    await expect(first.settle("failed")).resolves.toEqual([])
    const branch = "cognia/squad/run_1/tm-1/task-1"
    expect(sh(root, ["rev-parse", branch])).toBe(sh(root, ["rev-parse", "main"]))
    // The retry opens the same worktree and carries the draft forward.
    const retry = await ctl.openDispatch({
      taskId: "task-1",
      teammateId: "tm-1",
      repositoryId: "app",
    })
    expect(retry.primaryAlias).toBe(first.primaryAlias)
    expect(retry.bundleTurnId).toBe("ssh-turn:run_1:task-1:tm-1:a2")
    const changes = await retry.settle("ready")
    expect(changes.map((change) => change.path)).toEqual(["b.txt"])
    await expect(retry.abort()).resolves.toBe(changes)
  })

  it("runs the environment's setup script for the host's OS with its variables", async () => {
    const { ctl } = controller()
    const lease = await ctl.openDispatch({
      taskId: "task-1",
      teammateId: "tm-1",
      repositoryId: "app",
    })
    await ctl.runSetup(
      {
        setupScript: {
          default: "exit 9",
          byOs: {
            linux: 'printf "%s" "$GREETING" > greeting.txt',
            macos: 'printf "%s" "$GREETING" > greeting.txt',
          },
        },
        variables: { GREETING: "it's here", "BAD-NAME": "x" },
      } as never,
      lease.primaryAlias
    )
    expect(
      execFileSync("cat", [join(lease.primaryAlias, "greeting.txt")], { encoding: "utf8" })
    ).toBe("it's here")
    await expect(
      ctl.runSetup(
        { setupScript: { default: "echo broke; exit 3" }, variables: {} } as never,
        lease.primaryAlias
      )
    ).rejects.toMatchObject({ code: "ssh_squad_setup_failed", exitCode: 3, output: "broke\n" })
  })
})

describe("AgentTeamSshWorkspaceController: start → worktrees → integrate → cleanup", () => {
  it("integrates the members' commits through the shared pipeline, then removes the worktrees", async () => {
    const { ctl } = controller({ ownerId: "desktop" })
    const one = await ctl.openDispatch({
      taskId: "task-1",
      teammateId: "tm-1",
      teammateName: "Ann",
      repositoryId: "app",
      childRunId: "child-1",
    })
    writeFileSync(join(one.primaryAlias, "b.txt"), "from ann\n")
    await one.settle("ready")
    ctl.recordChildResult("child-1", { ok: true, output: "done" })
    const two = await ctl.openDispatch({
      taskId: "task-2",
      teammateId: "tm-2",
      teammateName: "Bo",
      repositoryId: "app",
      childRunId: "child-2",
    })
    writeFileSync(join(two.primaryAlias, "c.txt"), "from bo\n")
    await two.settle("ready")
    ctl.recordDispatchResult(two.bundleTurnId, { ok: true })

    expect(ctl.getDispatchSourceRoot("task-1")).toBe(root)
    expect(ctl.getDispatchExecutionRoot("task-2")).toBe(two.primaryAlias)

    const { createScmRuntime, scmGitPortsFor } = await import("@/lib/scm/runtime")
    const runtime = createScmRuntime({
      projectId: null,
      appSettings: null,
      host: ctl.host,
      service: ctl.service,
    })
    const signal = new AbortController().signal
    const result = await ctl.reconcile({
      mode: "merge-all",
      mergeAll: {
        config: { target: "branch", strategy: "merge", onConflict: "skip", requiredChecks: [] },
        dependencies: { "task-2": ["task-1"] },
        deps: {
          host: ctl.host,
          review: (changesetId) => runtime.review(changesetId, signal),
          integrate: (input) => runtime.integrate(input),
          ...scmGitPortsFor(ctl.service),
          signal,
        },
      },
    })
    const rootResult = result.integration!.roots[0]!
    // As for a local run without an AI reviewer: both changesets were
    // captured, reviewed and queued, and wait for a person's approval.
    expect(rootResult).toMatchObject({
      logicalRootId: "primary",
      targetRef: "refs/heads/agent/run_1/integrated",
      createdBranch: "agent/run_1/integrated",
      outcome: "nothingToIntegrate",
      awaitingApproval: ["id-1", "id-2"],
      failed: [],
    })
    expect(result.integration!.changesets).toEqual({
      "primary:task-1": "id-1",
      "primary:task-2": "id-2",
    })

    // The person approves in Agent changes and integrates: the same calls the
    // view makes (`useAgentChangesets`), over the host's Git.
    const { approveChangeset } = await import("@/lib/scm/review/review-changeset")
    for (const id of ["id-1", "id-2"]) {
      await approveChangeset(ctl.host, (await ctl.host.getChangeset(id))!, "user")
    }
    const outcome = await runtime.integrate({
      changesetIds: ["id-1", "id-2"],
      targetRef: "refs/heads/agent/run_1/integrated",
      strategy: "merge",
      onConflict: "skip",
      requiredChecks: [],
      signal,
    })
    expect(outcome.kind).toBe("published")
    expect(sh(root, ["show", "agent/run_1/integrated:b.txt"])).toBe("from ann")
    expect(sh(root, ["show", "agent/run_1/integrated:c.txt"])).toBe("from bo")
    expect((await ctl.host.getChangeset("id-1"))?.state).toBe("merged")
    // The person's checkout did not move.
    expect(sh(root, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main")
    expect(sh(root, ["status", "--porcelain"])).toBe("")

    await ctl.cleanup()
    expect(existsSync(one.primaryAlias)).toBe(false)
    expect(existsSync(two.primaryAlias)).toBe(false)
    expect(sh(root, ["for-each-ref", "--format=%(refname)", "refs/heads/cognia/squad/"])).toBe("")
    // The integration branch and the changesets' pins stay.
    expect(sh(root, ["rev-parse", "--verify", "-q", "agent/run_1/integrated"])).not.toBe("")
    expect(sh(root, ["for-each-ref", "--format=%(refname)", "refs/cognia/changesets/"])).not.toBe(
      ""
    )
  })

  it("promotes a member's commit to an agent branch for select mode", async () => {
    const { ctl } = controller()
    const lease = await ctl.openDispatch({
      taskId: "task-1",
      teammateId: "tm-1",
      teammateName: "Ann",
      repositoryId: "app",
    })
    writeFileSync(join(lease.primaryAlias, "b.txt"), "x\n")
    await lease.settle("ready")
    ctl.recordDispatchResult(lease.bundleTurnId, { ok: true })
    const result = await ctl.reconcile({ mode: "select", selectStrategy: "first-success" } as never)
    expect(result).toMatchObject({
      branches: ["agent/run_1/Ann/task-1"],
      resultBranch: "agent/run_1/Ann/task-1",
    })
    expect(sh(root, ["rev-parse", "agent/run_1/Ann/task-1"])).toBe(
      sh(root, ["rev-parse", "cognia/squad/run_1/tm-1/task-1"])
    )
  })
})

describe("AgentTeamSshWorkspaceController: disconnect, resume and crashed runs", () => {
  it("takes back a parked run's worktree and its completed children after a restart", async () => {
    const first = controller()
    const lease = await first.ctl.openDispatch({
      taskId: "task-1",
      teammateId: "tm-1",
      teammateName: "Ann",
      repositoryId: "app",
    })
    writeFileSync(join(lease.primaryAlias, "b.txt"), "x\n")
    await lease.settle("ready")

    // A new controller for the same run: the desktop restarted, or the run resumed.
    const { ctl, commands } = controller()
    await ctl.recover(
      [
        {
          id: "child-1",
          taskId: "task-1",
          teammateId: "tm-1",
          status: "completed",
          workspacePath: lease.primaryAlias,
        },
        { id: "child-2", taskId: "task-2", teammateId: "tm-2", status: "running" },
      ],
      (id) => (id === "tm-1" ? "Ann" : undefined)
    )
    expect(commands.map((entry) => entry.command)).toContainEqual(
      gitCommandLine(["worktree", "list", "--porcelain"])
    )
    expect(ctl.getDispatchExecutionRoot("task-1")).toBe(lease.primaryAlias)
    // Re-opening the task reuses the worktree the parked run left on the host.
    const again = await ctl.openDispatch({
      taskId: "task-1",
      teammateId: "tm-9",
      repositoryId: "app",
    })
    expect(again.primaryAlias).toBe(lease.primaryAlias)
    expect(again.branch).toBe("cognia/squad/run_1/tm-1/task-1")
  })

  it("finds the worktree of a parked run by listing, when nothing was restored", async () => {
    const first = controller()
    const lease = await first.ctl.openDispatch({
      taskId: "task-1",
      teammateId: "tm-1",
      repositoryId: "app",
    })
    const { ctl } = controller()
    const again = await ctl.openDispatch({
      taskId: "task-1",
      teammateId: "tm-2",
      repositoryId: "app",
    })
    expect(again.primaryAlias).toBe(lease.primaryAlias)
  })

  it.each(["colliding", "foreign", "unmarked"])(
    "never reuses, adds to or recovers a %s run's worktree directory",
    async (scenario) => {
      const runId = scenario === "colliding" ? "run/unknown" : "run-unknown"
      const ownerId = scenario === "foreign" ? "another-desktop" : "desktop"
      const old = controller({ runId, ownerId }).ctl
      const input = { taskId: "task-1", teammateId: "tm-1", repositoryId: "app" }
      const lease = await old.openDispatch(input)
      const marker = join(sshSquadRunDir(join(root, ".git"), runId), SSH_SQUAD_OWNER_FILE)
      if (scenario === "unmarked") rmSync(marker)
      const { ctl } = controller({ runId: "run-unknown" })
      await expect(ctl.openDispatch(input)).rejects.toThrow(/ownership/)
      await expect(ctl.openDispatch({ ...input, taskId: "task-2" })).rejects.toThrow(/ownership/)
      await expect(
        ctl.recover([
          { ...input, id: "child-1", status: "completed", workspacePath: lease.primaryAlias },
        ])
      ).rejects.toThrow(/ownership/)
      expect(ctl.getDispatchExecutionRoot(input.taskId)).toBeUndefined()
      expect(existsSync(marker)).toBe(scenario !== "unmarked")
      expect(existsSync(lease.primaryAlias)).toBe(true)
      expect(
        sh(root, ["for-each-ref", "--format=%(refname:short)", "refs/heads/cognia/squad/"])
      ).toBe(lease.branch)
      await expect(ctl.cleanup()).resolves.toBe(false)
    }
  )

  it("allows just one desktop to initialize the directory when two start together", async () => {
    const contenders = ["one", "two"].map((ownerId) => controller({ ownerId }).ctl)
    const opened = await Promise.allSettled(
      contenders.map((ctl, i) =>
        ctl.openDispatch({ taskId: `task-${i}`, teammateId: "tm-1", repositoryId: "app" })
      )
    )
    expect(opened.filter((entry) => entry.status === "fulfilled")).toHaveLength(1)
    const winner = opened.findIndex((entry) => entry.status === "fulfilled")
    expect(opened[1 - winner]).toMatchObject({
      status: "rejected",
      reason: expect.objectContaining({ message: expect.stringMatching(/ownership/) }),
    })
    await expect(contenders[1 - winner].cleanup()).resolves.toBe(false)
    await expect(contenders[winner].cleanup()).resolves.toBe(true)
  })

  it("prunes the worktrees and branches of runs that ended without cleaning up", async () => {
    const crashed = new AgentTeamSshWorkspaceController({
      runId: "run_old",
      ownerId: "desktop",
      channel: channelFor().channel,
    })
    const parked = new AgentTeamSshWorkspaceController({
      runId: "run_parked",
      ownerId: "desktop",
      channel: channelFor().channel,
    })
    const oldLease = await crashed.openDispatch({
      taskId: "task-1",
      teammateId: "tm-1",
      repositoryId: "app",
    })
    const parkedLease = await parked.openDispatch({
      taskId: "task-1",
      teammateId: "tm-1",
      repositoryId: "app",
    })
    const isRunFinished = jest.fn(async (id: string) => id === "run_old")
    const { ctl } = controller({ ownerId: "desktop", isRunFinished })
    const own = await ctl.openDispatch({
      taskId: "task-1",
      teammateId: "tm-1",
      repositoryId: "app",
    })

    await expect(ctl.prune()).resolves.toEqual(["run_old"])
    expect(isRunFinished).toHaveBeenCalledWith("run_old")
    expect(isRunFinished).toHaveBeenCalledWith("run_parked")
    expect(isRunFinished).not.toHaveBeenCalledWith("run_1")
    expect(existsSync(oldLease.primaryAlias)).toBe(false)
    expect(existsSync(parkedLease.primaryAlias)).toBe(true)
    expect(existsSync(own.primaryAlias)).toBe(true)
    expect(
      sh(root, ["for-each-ref", "--format=%(refname:short)", "refs/heads/cognia/squad/"])
        .split("\n")
        .sort()
    ).toEqual(["cognia/squad/run_1/tm-1/task-1", "cognia/squad/run_parked/tm-1/task-1"])
  })

  it("keeps unknown, foreign and unowned runs even when a finished id has the same segment", async () => {
    const open = (runId: string, ownerId: string | null) =>
      controller({ runId, ownerId }).ctl.openDispatch({
        taskId: "task-1",
        teammateId: "tm-1",
        repositoryId: "app",
      })
    const unknown = await open("run/unknown", "desktop")
    const foreign = await open("run_foreign", "other")
    const unowned = await open("run_unowned", null)
    const isRunFinished = jest.fn(async (id: string) => id !== "run/unknown")
    const { ctl } = controller({ ownerId: "desktop", isRunFinished })
    await expect(ctl.prune()).resolves.toEqual([])
    expect(isRunFinished.mock.calls).toEqual([["run/unknown"]])
    const collision = controller({ runId: "run-unknown", ownerId: "desktop" })
    await expect(collision.ctl.cleanup()).resolves.toBe(false)
    for (const lease of [unknown, foreign, unowned]) {
      expect(existsSync(lease.primaryAlias)).toBe(true)
      expect(sh(root, ["rev-parse", lease.branch!])).toBe(sh(root, ["rev-parse", "main"]))
    }
  })

  it("prunes nothing without a way to tell which runs are live", async () => {
    const crashed = new AgentTeamSshWorkspaceController({
      runId: "run_old",
      channel: channelFor().channel,
    })
    const lease = await crashed.openDispatch({
      taskId: "task-1",
      teammateId: "tm-1",
      repositoryId: "app",
    })
    const { ctl } = controller()
    await expect(ctl.prune()).resolves.toEqual([])
    expect(existsSync(lease.primaryAlias)).toBe(true)
  })

  it("surfaces a host that stopped answering as the typed wait error", async () => {
    let up = true
    const local = localHandle(root)
    const exec = local.handle.exec.bind(local.handle)
    const handle = {
      ...local.handle,
      exec: async (command: string, options?: LightweightSshExecOptions) => {
        if (!up) throw new Error("connection reset by peer")
        return exec(command, options)
      },
    } as unknown as LightweightSshWorkspaceHandle
    const channel = createSshWorkspaceGit(
      { kind: "ssh", profileId: "box", remoteRoot: root },
      { open: () => handle }
    )
    const ctl = new AgentTeamSshWorkspaceController({ runId: "run_1", channel })
    const lease = await ctl.openDispatch({
      taskId: "task-1",
      teammateId: "tm-1",
      repositoryId: "app",
    })
    up = false
    const error = await lease.settle("ready").catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(SshWorkspaceUnreachableError)
    expect(sshSquadWaitReason(error)).toBe("ssh_host_unreachable")
  })
})
