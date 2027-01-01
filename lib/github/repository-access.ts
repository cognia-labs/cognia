/**
 * Where a local checkout's GitHub repository is, and a request-ready client
 * for it, with the person's own credentials:
 *
 *   - `createResolveTeamRepo`: the GitHub repository and trunk a working
 *     directory pushes to, parsed from its origin remote (`git remote` +
 *     `git_default_branch`), on its own deployment (ADR-0176);
 *   - `createResolveOctokit`: a client for that repository on that deployment,
 *     from a connected GitHub account, or from the `gh` CLI where none was ever
 *     connected.
 *
 * Shared by everything that reads or writes a repository it found on disk:
 * the Squads' PR feedback (their first user), issue sync, the outbound site
 * list, a code result's return and a changeset's pull request. Each is a
 * factory with injectable seams, and fail-closed: any miss returns null.
 */

import {
  admitPersonalCredential,
  LOCAL_PERSON,
  type PersonalCredentialContext,
} from "@/lib/execution/personal-credential"
import { gitDefaultBranch, gitRemotes } from "@/lib/git/commands"
import { parseForgeRemote } from "@/lib/stack/forge/remote"
import { getOctokitForRepo, type OctokitForRepoOptions } from "./octokit-factory"
import { GITHUB_DOT_COM, isGithubDotCom, type GithubHost } from "./host"
import type { OctokitLike } from "./pr-observe/types"
import type { GitDefaultBranch, GitRemote } from "@cognia/plugin-contract/types/git/index"

/**
 * Parse a GitHub "owner/name" from an https or ssh remote URL.
 *
 * Delegates to the stack engine's parser rather than carrying a second regex:
 * that one also distinguishes "a host we have no adapter for" from "not a
 * remote at all", and two parsers that disagree about `github.acme.com` is how
 * a token ends up at the wrong host.
 */
export function parseGitHubRepo(url: string): string | null {
  const parsed = parseForgeRemote(url)
  return parsed?.forge === "github" ? parsed.fullName : null
}

export interface ResolveTeamRepoDeps {
  remotes: (workingDir: string) => Promise<GitRemote[]>
  defaultBranch: (workingDir: string, remote?: string) => Promise<GitDefaultBranch>
  /**
   * The GitHub deployments the user has an account on (ADR-0176). A GitHub
   * Enterprise remote is a GitHub repository only once its host is configured.
   */
  hosts?: () => Promise<GithubHost[]>
}

export interface ResolvedTeamRepo {
  /** Remote selected for this repository binding. */
  remote: string
  fullName: string
  /** The deployment the repository lives on — every read must go there. */
  host: GithubHost
  /** The repository's trunk — never the branch that happens to be checked out. */
  defaultBranch: string
  /** How that name was arrived at, so a caller can refuse to build on a guess. */
  defaultBranchSource: GitDefaultBranch["source"]
  /** Whether the name resolves to a commit in this repository. */
  defaultBranchExists: boolean
  /** Set when `pushUrl` resolves to a different repository or host than `fetchUrl`. */
  pushMismatch?: boolean
  /** Parsed push repository when it differs from `fullName`. */
  pushFullName?: string
  /** Parsed push host when it differs from `host`. */
  pushHost?: GithubHost
}

/**
 * Resolve the team's GitHub repo + trunk from its workingDir.
 *
 * `remoteName` asks about that remote instead of `origin`: whoever has just
 * pushed somewhere has to go on with the repository the push went to.
 *
 * The trunk comes from `git_default_branch`, not from `git status`. Reading it
 * off the checkout was a defect with a narrow tell: it looks right in every
 * test and every demo, because those run on the trunk. Anywhere else — an
 * agent working on `feature/x`, a task worktree, a bisect — it reported that
 * feature branch as the repository's default, and both consumers build on the
 * answer: PR feedback opens pull requests against it, and the stack publisher
 * roots the entire stack on it.
 */
async function defaultConfiguredHosts(): Promise<GithubHost[]> {
  // Lazy: the account registry belongs to the application, and a static import
  // would drag it into every consumer of these resolvers' tests.
  const { configuredGithubHosts } = await import("@/lib/integrations/github-auth")
  return configuredGithubHosts()
}

export function createResolveTeamRepo(
  deps: ResolveTeamRepoDeps = {
    remotes: gitRemotes,
    defaultBranch: gitDefaultBranch,
    hosts: defaultConfiguredHosts,
  }
): (workingDir: string, remoteName?: string) => Promise<ResolvedTeamRepo | null> {
  return async (workingDir, remoteName) => {
    const remotes = await deps.remotes(workingDir).catch(() => [] as GitRemote[])
    const origin =
      remoteName === undefined
        ? (remotes.find((r) => r.name === "origin") ?? remotes[0])
        : remotes.find((r) => r.name === remoteName)
    if (!origin) return null
    // A failure to enumerate accounts still recognises github.com.
    const hosts = deps.hosts ? await deps.hosts().catch(() => [] as GithubHost[]) : []
    const parsed = parseForgeRemote(origin.fetchUrl || origin.pushUrl || "", hosts)
    if (parsed?.forge !== "github") return null
    const fullName = parsed.fullName
    const rawPushUrl = origin.pushUrl?.trim() ?? ""
    let pushMismatch = false
    let pushFullName: string | undefined
    let pushHost: GithubHost | undefined
    if (rawPushUrl && rawPushUrl !== (origin.fetchUrl?.trim() ?? "")) {
      const parsedPush = parseForgeRemote(rawPushUrl, hosts)
      if (
        parsedPush?.forge !== "github" ||
        parsedPush.fullName.toLowerCase() !== fullName.toLowerCase() ||
        parsedPush.host.id !== parsed.host.id
      ) {
        pushMismatch = true
        if (parsedPush?.forge === "github") {
          pushFullName = parsedPush.fullName
          pushHost = parsedPush.host
        }
      }
    }
    const trunk = await deps
      .defaultBranch(workingDir, origin.name)
      .catch(() => ({ branch: "main", source: "guess", exists: false }) as GitDefaultBranch)
    return {
      remote: origin.name,
      fullName,
      host: parsed.host,
      defaultBranch: trunk.branch,
      defaultBranchSource: trunk.source,
      defaultBranchExists: trunk.exists,
      ...(pushMismatch ? { pushMismatch: true } : {}),
      ...(pushFullName ? { pushFullName } : {}),
      ...(pushHost ? { pushHost } : {}),
    }
  }
}

/** A hostname safe to pass to `gh --hostname` unquoted. */
const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/

/**
 * Best-effort PAT from the `gh` CLI (`gh auth token`). Returns null on any miss.
 *
 * For a GitHub Enterprise host this asks for *that* host's token
 * (`--hostname`): plain `gh auth token` answers for github.com, and that token
 * is useless — and should never be sent — to an enterprise server.
 */
export async function ghCliToken(
  host: GithubHost = GITHUB_DOT_COM,
  credentialContext?: PersonalCredentialContext
): Promise<string | null> {
  if (
    !(
      await admitPersonalCredential(credentialContext, {
        source: "github-user",
        person: LOCAL_PERSON,
      })
    ).ok
  )
    return null
  let command = "gh auth token"
  if (!isGithubDotCom(host)) {
    if (!HOSTNAME_RE.test(host.id)) return null
    command = `gh auth token --hostname ${host.id}`
  }
  try {
    const { runHeadlessExec } = await import("@/lib/terminal/headless-exec")
    const out = await runHeadlessExec({
      credentialContext,
      command,
      onAskVerdict: "run",
      source: "agent",
      timeoutMs: 15_000,
    })
    if (!out.ok || (out.exitCode !== 0 && out.exitCode !== null)) return null
    // A PTY echoes the command; take the last line that looks like a token.
    const line = out.output
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .reverse()
      .find((l) => /^(gh[a-z]_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+)$/.test(l))
    return line ?? null
  } catch {
    return null
  }
}

/** How a repository is reached: through a connected account, or with the `gh` CLI's token. */
export type GithubRepoAccess =
  { kind: "account"; fetch: typeof globalThis.fetch } | { kind: "token"; token: string }

/**
 * Access to `repoFullName` on `host`, or null when there is none.
 *
 * The `gh` CLI's login is only for a deployment nobody connected an account
 * on. A connected account that cannot be used is a problem to show, and going
 * on as whoever `gh` is signed in as would hide it (ADR-0287).
 */
export async function resolveGithubRepoAccess(
  repoFullName: string,
  host: GithubHost = GITHUB_DOT_COM,
  credentialContext?: PersonalCredentialContext
): Promise<GithubRepoAccess | null> {
  const { resolveGithubReader } = await import("@/lib/integrations/github-read-credential")
  const reader = await resolveGithubReader(repoFullName, host, credentialContext)
  if (reader.kind === "account") return { kind: "account", fetch: reader.fetch }
  if (reader.kind === "unusable") return null
  const token = await ghCliToken(host, credentialContext)
  return token ? { kind: "token", token } : null
}

export interface ResolveOctokitDeps {
  getAccess: (
    repoFullName: string,
    host: GithubHost,
    credentialContext?: PersonalCredentialContext
  ) => Promise<GithubRepoAccess | null>
  build: (opts: OctokitForRepoOptions & { host: GithubHost }) => Promise<OctokitLike>
}

/** The client options for one kind of access. */
export function octokitCredential(
  access: GithubRepoAccess
): Pick<OctokitForRepoOptions, "mode" | "pat" | "account"> {
  return access.kind === "account"
    ? { mode: "account", account: { fetch: access.fetch } }
    : { mode: "pat", pat: { token: access.token } }
}

/**
 * Build a request-ready octokit for a repo on its own deployment.
 *
 * `host` defaults to github.com, which is what a bare `owner/name` means. A
 * caller that parsed a GitHub Enterprise remote must pass that host: both the
 * credential and the REST root are chosen from it.
 */
export function createResolveOctokit(
  deps: ResolveOctokitDeps = {
    getAccess: resolveGithubRepoAccess,
    // The real octokit satisfies OctokitLike at runtime; its typed response
    // headers are `string | number | undefined` (vs. OctokitLike's narrower
    // `string | undefined`), so bridge across the minimal interface here.
    build: (opts) => getOctokitForRepo(opts) as unknown as Promise<OctokitLike>,
  },
  credentialContext?: PersonalCredentialContext
): (
  repoFullName: string,
  host?: GithubHost,
  context?: PersonalCredentialContext
) => Promise<OctokitLike | null> {
  return async (repoFullName, host = GITHUB_DOT_COM, context = credentialContext) => {
    const access = await deps.getAccess(repoFullName, host, context).catch(() => null)
    if (!access) return null
    try {
      return await deps.build({ repoFullName, host, ...octokitCredential(access) })
    } catch {
      return null
    }
  }
}
