import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { RemoteGitChannel, RemoteGitScmHost } from "./remote-git-host"
import {
  REMOTE_GIT_BACKEND,
  createRemoteSourceControlService,
  parseChangedFiles,
  parseStatusV2,
} from "./remote-source-control"

jest.setTimeout(60_000)

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Cognia Agent",
  GIT_AUTHOR_EMAIL: "agent@cognia.invalid",
  GIT_COMMITTER_NAME: "Cognia Agent",
  GIT_COMMITTER_EMAIL: "agent@cognia.invalid",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
}

function sh(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, env: ENV, encoding: "utf8" }).trim()
}

function channel(root: string): RemoteGitChannel {
  return {
    remoteRoot: root,
    async git(args, options = {}) {
      const result = spawnSync("git", args, {
        cwd: options.cwd ?? root,
        input: options.stdin,
        env: ENV,
        encoding: "utf8",
      })
      const exitCode = result.status ?? -1
      if (!(options.okExitCodes ?? [0]).includes(exitCode)) {
        throw new Error(`git ${args.join(" ")} exited ${exitCode}: ${result.stderr}`)
      }
      return { exitCode, stdout: result.stdout, stderr: result.stderr }
    },
  }
}

describe("parsers", () => {
  it("reads porcelain v2 status into the Host's groups", () => {
    const status = parseStatusV2(
      [
        "# branch.oid abc",
        "# branch.head main",
        "# branch.upstream origin/main",
        "# branch.ab +2 -1",
        "1 M. N... 100644 100644 100644 a b src/staged file.ts",
        "1 .M N... 100644 100644 100644 a b src/changed.ts",
        "2 R. N... 100644 100644 100644 a b R100 new.ts",
        "old.ts",
        "u UU N... 100644 100644 100644 100644 a b c conflict.ts",
        "? untracked.txt",
        "",
      ].join("\u0000")
    )
    expect(status).toEqual({
      branch: "main",
      upstream: "origin/main",
      ahead: 2,
      behind: 1,
      staged: [
        {
          path: "src/staged file.ts",
          origPath: null,
          status: "modified",
          staged: true,
          group: "staged",
        },
        { path: "new.ts", origPath: "old.ts", status: "renamed", staged: true, group: "staged" },
      ],
      changes: [
        {
          path: "src/changed.ts",
          origPath: null,
          status: "modified",
          staged: false,
          group: "changes",
        },
        {
          path: "untracked.txt",
          origPath: null,
          status: "untracked",
          staged: false,
          group: "changes",
        },
      ],
      merge: [
        {
          path: "conflict.ts",
          origPath: null,
          status: "conflicted",
          staged: false,
          group: "merge",
        },
      ],
    })
    expect(parseStatusV2("# branch.head (detached)\u0000").branch).toBeNull()
  })

  it("reads name-status lists", () => {
    expect(
      parseChangedFiles("A\u0000a.ts\u0000R090\u0000b.ts\u0000c.ts\u0000D\u0000d.ts\u0000")
    ).toEqual([
      { path: "a.ts", origPath: null, status: "added", staged: false, group: "changes" },
      { path: "c.ts", origPath: "b.ts", status: "renamed", staged: false, group: "changes" },
      { path: "d.ts", origPath: null, status: "deleted", staged: false, group: "changes" },
    ])
  })
})

describe("createRemoteSourceControlService against real Git", () => {
  let root: string
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "cognia-remote-scs-")))
    sh(root, ["init", "-q", "-b", "main"])
    writeFileSync(join(root, "a.txt"), "one\n")
    writeFileSync(join(root, "bin.dat"), Buffer.from([0, 1, 2, 3]))
    sh(root, ["add", "-A"])
    sh(root, ["commit", "-q", "-m", "base"])
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it("answers status, branches, diffs and blobs in the Host's shapes", async () => {
    const host = {} as RemoteGitScmHost
    const service = createRemoteSourceControlService(channel(root), host)
    expect(service.kind).toBe(REMOTE_GIT_BACKEND)
    expect(service.changesets).toBe(host)

    await service.createBranch(root, "agent/run/integrated", "HEAD")
    await expect(service.createBranch(root, "-x", "HEAD")).rejects.toThrow("invalid branch name")
    const wt = `${root}/.git/cognia-worktrees/r/t`
    sh(root, ["worktree", "add", "-q", "-b", "cognia/squad/r/t", wt, "main"])
    writeFileSync(join(wt, "a.txt"), "one\ntwo\n")
    sh(wt, ["commit", "-q", "-am", "turn"])

    const branches = await service.branches(root)
    expect(branches.map((branch) => [branch.name, branch.isCurrent, branch.checkedOutIn])).toEqual([
      ["agent/run/integrated", false, null],
      ["cognia/squad/r/t", false, wt],
      ["main", true, root],
    ])

    writeFileSync(join(root, "a.txt"), "changed\n")
    const status = await service.status(root)
    expect(status).toMatchObject({ branch: "main", isMerging: false, isRebasing: false })
    expect(status.changes.map((change) => change.path)).toEqual(["a.txt"])
    const working = await service.diffWorking(root, "a.txt", false)
    expect(working).toMatchObject({ path: "a.txt", contentOmitted: true, isBinary: false })
    expect(working.hunks[0].lines.map((line) => line.kind)).toEqual(["del", "add"])

    expect(await service.diffRevisions(wt, "main", "HEAD")).toEqual([
      { path: "a.txt", origPath: null, status: "modified", staged: false, group: "changes" },
    ])
    const revision = await service.diffRevisionFile(wt, "main", "HEAD", "a.txt")
    expect(revision.hunks).toHaveLength(1)

    expect(await service.readFileAt(root, "main", "a.txt")).toBe("one\n")
    expect(await service.readFileAt(root, "main", "missing.txt")).toBeNull()
    expect(await service.readFileAt(root, "main", "bin.dat")).toBeNull()
    await expect(
      service.readFileAt(root, "main", "bin.dat", { requireText: true })
    ).rejects.toThrow("not a text file")
    await expect(service.readFileAt(root, "nope", "a.txt")).rejects.toThrow("unknown revision")
  })

  it("answers for the named file only, never for one its name matches as a pattern", async () => {
    const service = createRemoteSourceControlService(channel(root), {} as RemoteGitScmHost)
    for (const name of ["page1.tsx", "page[1].tsx"]) writeFileSync(join(root, name), "old\n")
    sh(root, ["add", "-A"])
    sh(root, ["commit", "-q", "-m", "pages"])
    writeFileSync(join(root, "page1.tsx"), "neighbour\n")
    writeFileSync(join(root, "page[1].tsx"), "wanted\n")

    const working = await service.diffWorking(root, "page[1].tsx", false)
    expect(working.hunks.map((hunk) => hunk.lines.map((line) => line.content.trimEnd()))).toEqual([
      ["old", "wanted"],
    ])

    sh(root, ["add", "-A"])
    const staged = await service.diffWorking(root, "page[1].tsx", true)
    expect(staged.hunks[0].lines.map((line) => line.content.trimEnd())).toEqual(["old", "wanted"])
    sh(root, ["commit", "-q", "-m", "edit"])
    const revision = await service.diffRevisionFile(root, "HEAD~1", "HEAD", "page[1].tsx")
    expect(revision.hunks[0].lines.map((line) => line.content.trimEnd())).toEqual(["old", "wanted"])
  })

  it("shows an untracked file as its whole content", async () => {
    const service = createRemoteSourceControlService(channel(root), {} as RemoteGitScmHost)
    writeFileSync(join(root, "new [1].txt"), "first\nsecond\n")
    const added = await service.diffWorking(root, "new [1].txt", false)
    expect(added.path).toBe("new [1].txt")
    expect(added.hunks[0].lines.map((line) => [line.kind, line.content.trimEnd()])).toEqual([
      ["add", "first"],
      ["add", "second"],
    ])
    expect((await service.diffWorking(root, "a.txt", false)).hunks).toEqual([])
  })

  it("reads a rename against the path it came from, whatever prefixes the host sets", async () => {
    const service = createRemoteSourceControlService(channel(root), {} as RemoteGitScmHost)
    sh(root, ["config", "diff.noprefix", "true"])
    writeFileSync(join(root, "a.txt"), Array.from({ length: 20 }, (_, n) => `l${n}\n`).join(""))
    sh(root, ["commit", "-q", "-am", "long"])
    sh(root, ["mv", "a.txt", "moved.txt"])
    writeFileSync(
      join(root, "moved.txt"),
      Array.from({ length: 20 }, (_, n) => `l${n === 3 ? "three" : n}\n`).join("")
    )
    sh(root, ["add", "-A"])
    const changed = (hunks: { lines: { kind: string; content: string }[] }[]) =>
      hunks.flatMap((hunk) =>
        hunk.lines.filter((l) => l.kind !== "context").map((l) => l.content.trimEnd())
      )
    const staged = await service.diffWorking(root, "moved.txt", true, "a.txt")
    expect(changed(staged.hunks)).toEqual(["l3", "lthree"])
    sh(root, ["commit", "-q", "-m", "move"])
    const revision = await service.diffRevisionFile(root, "HEAD~1", "HEAD", "moved.txt", "a.txt")
    expect(changed(revision.hunks)).toEqual(["l3", "lthree"])
  })
})
