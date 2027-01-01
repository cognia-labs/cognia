/**
 * The source-control reads and branch writes the changeset pipeline and a
 * Squad's integration need, for a repository on the SSH host of a lightweight
 * SSH workspace (ADR-0082 D1.2, 2026-12-15 amendment).
 *
 * It is the subset of `SourceControlService` that `createScmRuntime`,
 * `scmGitPortsFor` and the lead's review evidence read
 * ({@link RemoteSourceControlService}), over the same remote Git channel the
 * remote changeset host uses, and it answers in the same wire shapes the Host's
 * Git commands answer in. A diff carries its hunks only (`contentOmitted`):
 * every reader of these diffs reads the hunks.
 */

import type {
  GitBranch,
  GitDiff,
  GitFileChange,
  GitFileStatus,
  GitStatus,
} from "@cognia/plugin-contract/types/git/index"
import { parseUnifiedPatch, patchFilePath } from "@/lib/git/unified-patch"

import type { SourceControlService } from "../service"
import type { RemoteGitChannel, RemoteGitScmHost } from "./remote-git-host"
import { parseCatFileBatch } from "./remote-git-host"

export const REMOTE_GIT_BACKEND = "ssh-git"

export type RemoteSourceControlService = Pick<
  SourceControlService,
  | "kind"
  | "status"
  | "branches"
  | "createBranch"
  | "diffWorking"
  | "diffRevisions"
  | "diffRevisionFile"
  | "readFileAt"
  | "changesets"
>

function fileStatus(code: string): GitFileStatus {
  switch (code) {
    case "A":
      return "added"
    case "D":
      return "deleted"
    case "R":
    case "C":
      return "renamed"
    case "T":
      return "typeChanged"
    case "U":
      return "conflicted"
    default:
      return "modified"
  }
}

/** `git status --porcelain=v2 --branch -z` → the Host's `GitStatus` shape, without the merge flags. */
export function parseStatusV2(stdout: string): Omit<GitStatus, "isMerging" | "isRebasing"> {
  const status: Omit<GitStatus, "isMerging" | "isRebasing"> = {
    branch: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    staged: [],
    changes: [],
    merge: [],
  }
  const fields = stdout.split("\u0000")
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index]
    if (!field) continue
    if (field.startsWith("# branch.head ")) {
      const head = field.slice(14)
      status.branch = head === "(detached)" ? null : head
    } else if (field.startsWith("# branch.upstream ")) {
      status.upstream = field.slice(18)
    } else if (field.startsWith("# branch.ab ")) {
      const match = /^\+(\d+) -(\d+)$/.exec(field.slice(12))
      if (match) {
        status.ahead = Number(match[1])
        status.behind = Number(match[2])
      }
    } else if (field.startsWith("1 ") || field.startsWith("2 ")) {
      const renamed = field.startsWith("2 ")
      const parts = field.split(" ")
      const xy = parts[1]
      const path = parts.slice(renamed ? 9 : 8).join(" ")
      const origPath = renamed ? (fields[++index] ?? null) : null
      if (xy[0] !== ".") {
        status.staged.push({
          path,
          origPath,
          status: fileStatus(xy[0]),
          staged: true,
          group: "staged",
        })
      }
      if (xy[1] !== ".") {
        status.changes.push({
          path,
          origPath: null,
          status: fileStatus(xy[1]),
          staged: false,
          group: "changes",
        })
      }
    } else if (field.startsWith("u ")) {
      const path = field.split(" ").slice(10).join(" ")
      status.merge.push({
        path,
        origPath: null,
        status: "conflicted",
        staged: false,
        group: "merge",
      })
    } else if (field.startsWith("? ")) {
      status.changes.push({
        path: field.slice(2),
        origPath: null,
        status: "untracked",
        staged: false,
        group: "changes",
      })
    }
  }
  return status
}

/** `git diff --name-status -z -M` → changed files. */
export function parseChangedFiles(stdout: string): GitFileChange[] {
  const fields = stdout.split("\u0000").filter((field) => field.length > 0)
  const files: GitFileChange[] = []
  for (let index = 0; index < fields.length;) {
    const code = fields[index++]
    const first = fields[index++]
    if (first === undefined) break
    const renamed = code[0] === "R" || code[0] === "C"
    const path = renamed ? (fields[index++] ?? first) : first
    files.push({
      path,
      origPath: renamed ? first : null,
      status: fileStatus(code[0]),
      staged: false,
      group: "changes",
    })
  }
  return files
}

/**
 * The options every patch read starts with. A path is a file name, never a
 * pattern: as an ordinary pathspec `page[1].tsx` also answers for `page1.tsx`.
 * The prefixes are spelled out because the host's own `diff.noprefix` or
 * `diff.mnemonicPrefix` would otherwise change what the parser reads.
 */
const PATCH_ARGS = [
  "--literal-pathspecs",
  "diff",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--src-prefix=a/",
  "--dst-prefix=b/",
] as const

/** The requested file's diff out of `patch`; another file's hunks are never an answer. */
function diffOf(path: string, patch: string): GitDiff {
  const files = parseUnifiedPatch(patch)
  const file = files.find((candidate) => patchFilePath(candidate) === path)
  if (!file && files.length > 0) {
    throw new Error(`git answered for ${patchFilePath(files[0])} instead of ${path}`)
  }
  return {
    path,
    oldContent: "",
    newContent: "",
    hunks: file?.hunks ?? [],
    isBinary: file?.binary ?? false,
    contentOmitted: true,
  }
}

const AHEAD = /ahead (\d+)/
const BEHIND = /behind (\d+)/

export function createRemoteSourceControlService(
  channel: RemoteGitChannel,
  host: RemoteGitScmHost
): RemoteSourceControlService {
  const git = channel.git.bind(channel)
  const flag = async (cwd: string, name: string) =>
    (await git(["rev-parse", "-q", "--verify", name], { cwd, okExitCodes: [0, 1, 128] }))
      .exitCode === 0

  return {
    kind: REMOTE_GIT_BACKEND,
    changesets: host,
    async status(repo) {
      const result = await git(
        ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"],
        { cwd: repo }
      )
      return {
        ...parseStatusV2(result.stdout),
        isMerging: await flag(repo, "MERGE_HEAD"),
        isRebasing: await flag(repo, "REBASE_HEAD"),
      }
    },
    async branches(repo) {
      const refs = await git(
        [
          "for-each-ref",
          "--format=%(refname)%00%(HEAD)%00%(upstream:short)%00%(upstream:track)",
          "refs/heads",
          "refs/remotes",
        ],
        { cwd: repo }
      )
      const placements = new Map<string, { path: string; locked: boolean }>()
      let current: { path: string; locked: boolean; branch: string | null } | null = null
      const flush = () => {
        if (current?.branch)
          placements.set(current.branch, { path: current.path, locked: current.locked })
      }
      for (const line of (
        await git(["worktree", "list", "--porcelain"], { cwd: repo })
      ).stdout.split("\n")) {
        if (line.startsWith("worktree ")) {
          flush()
          current = { path: line.slice(9), locked: false, branch: null }
        } else if (current && line.startsWith("branch ")) current.branch = line.slice(7)
        else if (current && (line === "locked" || line.startsWith("locked "))) current.locked = true
      }
      flush()
      const branches: GitBranch[] = []
      for (const line of refs.stdout.split("\n")) {
        if (!line) continue
        const [ref, head, upstream, track] = line.split("\u0000")
        const isRemote = ref.startsWith("refs/remotes/")
        if (isRemote && ref.endsWith("/HEAD")) continue
        const placement = isRemote ? undefined : placements.get(ref)
        branches.push({
          name: ref.replace(/^refs\/(heads|remotes)\//, ""),
          isCurrent: head === "*",
          isRemote,
          upstream: upstream || null,
          ahead: Number(AHEAD.exec(track ?? "")?.[1] ?? 0),
          behind: Number(BEHIND.exec(track ?? "")?.[1] ?? 0),
          checkedOutIn: placement?.path ?? null,
          checkoutLocked: placement?.locked ?? false,
        })
      }
      return branches
    },
    async createBranch(repo, name, from) {
      const ref = `refs/heads/${name}`
      if (
        name.startsWith("-") ||
        (await git(["check-ref-format", ref], { cwd: repo, okExitCodes: [0, 1] })).exitCode !== 0
      ) {
        throw new Error(`invalid branch name: ${name}`)
      }
      await git(["branch", "--no-track", name, from], { cwd: repo })
    },
    async diffWorking(repo, path, staged, origPath) {
      const paths = origPath ? [origPath, path] : [path]
      const tracked = await git(
        [...PATCH_ARGS, "-M", ...(staged ? ["--cached"] : []), "--", ...paths],
        { cwd: repo }
      )
      if (staged || tracked.stdout) return diffOf(path, tracked.stdout)
      // `git diff` knows only tracked files; a new file is its whole content.
      const untracked = await git(
        ["--literal-pathspecs", "ls-files", "--others", "-z", "--", path],
        { cwd: repo }
      )
      if (!untracked.stdout.split("\u0000").includes(path)) return diffOf(path, "")
      const added = await git([...PATCH_ARGS, "--no-index", "--", "/dev/null", path], {
        cwd: repo,
        okExitCodes: [0, 1],
      })
      return diffOf(path, added.stdout)
    },
    async diffRevisions(repo, base, target) {
      const result = await git(["diff", "--name-status", "-z", "-M", `${base}...${target}`, "--"], {
        cwd: repo,
      })
      return parseChangedFiles(result.stdout)
    },
    async diffRevisionFile(repo, base, target, path, origPath) {
      const paths = origPath ? [origPath, path] : [path]
      const result = await git([...PATCH_ARGS, "-M", `${base}...${target}`, "--", ...paths], {
        cwd: repo,
      })
      return diffOf(path, result.stdout)
    },
    async readFileAt(repo, rev, path, options = {}) {
      const commit = await git(["rev-parse", "--verify", "-q", `${rev}^{commit}`], {
        cwd: repo,
        okExitCodes: [0, 1, 128],
      })
      if (commit.exitCode !== 0) throw new Error(`unknown revision: ${rev}`)
      const name = `${commit.stdout.trim()}:${path}`
      const result = await git(["cat-file", "--batch"], { cwd: repo, stdin: `${name}\n` })
      const [entry] = parseCatFileBatch(result.stdout, [name])
      if (!entry?.oid) return null
      const text = entry.type === "blob" && !/[\u0000�]/.test(entry.content)
      if (text) return entry.content
      if (options.requireText) throw new Error(`${path} at ${rev} is not a text file`)
      return null
    },
  }
}
