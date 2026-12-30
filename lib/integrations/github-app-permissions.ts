/**
 * Which permissions a GitHub request needs, from its address (ADR-0287).
 *
 * GitHub publishes the permissions of every endpoint. This keeps the families
 * Cognia and its plugins use; anything else is not known, and its token gets
 * everything the installation has at the level of the request. Where GitHub
 * takes either of two permissions, both are named and the installation decides.
 */

export type GithubNeed = Readonly<Record<string, "read" | "write">>

/** Rewriting a branch may bring a workflow file along, which GitHub guards on its own. */
const WORKFLOW_FILES: GithubNeed = { workflows: "write" }
const PUBLIC_FACTS: GithubNeed = {}
const ISSUE_ONLY = new Set<string | undefined>([
  "dependencies",
  "pin",
  "reactions",
  "relates_to",
  "sub_issue",
  "sub_issues",
])

/** Cloning and pushing go to a repository, not to an API address. */
export const githubGitNeed = (access: "read" | "write"): GithubNeed =>
  access === "read" ? { contents: "read" } : { contents: "write", ...WORKFLOW_FILES }

/**
 * `path` starts at the API root and has no query. Undefined: not known.
 * `reads` is what the request does, which its method alone does not say.
 */
export function githubRequestNeed(path: string, reads: boolean): GithubNeed | undefined {
  const [root, ...rest] = path.split("/").filter(Boolean)
  if (root === "repos") return repositoryNeed(rest.slice(2).map(decode), reads)
  if (!reads) return undefined
  if (root === "installation" && rest[0] === "repositories") return PUBLIC_FACTS
  if (root === "search") return searchNeed(rest[0])
  if (["users", "rate_limit", "meta"].includes(root) && rest.length < 2) return PUBLIC_FACTS
  return undefined
}

function decode(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

function searchNeed(kind: string | undefined): GithubNeed | undefined {
  switch (kind) {
    case "issues":
      return { issues: "read", pull_requests: "read" }
    case "code":
    case "commits":
      return { contents: "read" }
    case "labels":
    case "repositories":
    case "topics":
    case "users":
      return PUBLIC_FACTS
    default:
      return undefined
  }
}

function repositoryNeed(path: readonly string[], reads: boolean): GithubNeed | undefined {
  const level = reads ? ("read" as const) : ("write" as const)
  const [family, , part] = path
  switch (family) {
    case undefined:
      return reads ? PUBLIC_FACTS : { administration: "write" }
    case "issues":
      // Opening an issue, and what hangs on issues only.
      if (!reads && (path.length === 1 || ISSUE_ONLY.has(part) || ISSUE_ONLY.has(path[3])))
        return { issues: "write" }
      return { issues: level, pull_requests: level }
    case "assignees":
    case "labels":
    case "milestones":
      return { issues: level, pull_requests: level }
    case "pulls":
      return pullRequestNeed(path, reads)
    case "stacks":
      return { pull_requests: level }
    case "commits":
      if (part === "check-runs" || part === "check-suites") return { checks: "read" }
      if (part === "status" || part === "statuses") return { statuses: "read" }
      if (part === "pulls") return { pull_requests: "read" }
      return { contents: level }
    case "check-runs":
    case "check-suites":
      return { checks: level }
    case "statuses":
      return { statuses: level }
    case "branches":
      return part === "protection" ? { administration: level } : { contents: level }
    case "contents":
      return reads || path.slice(1, 3).join("/") !== ".github/workflows"
        ? { contents: level }
        : { contents: "write", ...WORKFLOW_FILES }
    case "git":
    case "merge-upstream":
    case "merges":
    case "releases":
      return reads ? { contents: "read" } : { contents: "write", ...WORKFLOW_FILES }
    case "comments":
    case "compare":
    case "dispatches":
    case "readme":
    case "tarball":
    case "zipball":
      return { contents: level }
    case "actions":
      return ["artifacts", "jobs", "runs", "workflows"].includes(path[1])
        ? { actions: level }
        : undefined
    case "hooks":
      return { repository_hooks: level }
    case "collaborators":
    case "topics":
      return reads ? PUBLIC_FACTS : { administration: "write" }
    case "contributors":
    case "languages":
    case "tags":
      return PUBLIC_FACTS
    default:
      return undefined
  }
}

function pullRequestNeed(path: readonly string[], reads: boolean): GithubNeed {
  const [, , part] = path
  if (reads)
    return path.length === 2
      ? { contents: "read", pull_requests: "read" }
      : { pull_requests: "read" }
  if (part === "merge" || part === "merge-async") return { contents: "write", ...WORKFLOW_FILES }
  // Published as a pull request permission only, though it writes to the branch.
  return part === "update-branch"
    ? { contents: "write", pull_requests: "write", ...WORKFLOW_FILES }
    : { pull_requests: "write" }
}

/**
 * What GitHub says a refused request needs, from `X-Accepted-GitHub-Permissions`:
 * permissions that go together are separated by commas, choices by semicolons.
 */
export function acceptedGithubPermissions(header: string | null | undefined): GithubNeed[] {
  return (header ?? "").split(";").flatMap((choice) => {
    const pairs = choice
      .split(",")
      .map((pair) => /^\s*([a-z_]+)\s*=\s*(read|write|admin)\s*$/i.exec(pair))
    if (!pairs.length || pairs.some((pair) => !pair)) return []
    return [
      Object.fromEntries(
        pairs.map((pair) => [
          pair![1],
          pair![2] === "read" ? ("read" as const) : ("write" as const),
        ])
      ),
    ]
  })
}

/**
 * The part of `need` the installation has, at the level the request asks for.
 * Without a known need it is everything the installation has, no higher than
 * `access`. Asking GitHub for more than was granted fails as a whole.
 */
export function grantedGithubNeed(
  need: GithubNeed | undefined,
  granted: Readonly<Record<string, string>>,
  access: "read" | "write"
): Record<string, string> {
  const token: Record<string, string> = { metadata: "read" }
  for (const [name, level] of Object.entries(granted)) {
    if (need) {
      if (need[name]) token[name] = need[name] === "read" || level === "read" ? "read" : "write"
    } else if (access === "write") token[name] = level
    // These two exist only as "write".
    else if (!["workflows", "profile"].includes(name)) token[name] = "read"
  }
  return token
}

/** Permissions as an account keeps them: `name:level`, in order. */
export function githubPermissionList(permissions: Readonly<Record<string, unknown>>): string[] {
  return Object.entries(permissions)
    .flatMap(([name, level]) => (typeof level === "string" ? [`${name}:${level}`] : []))
    .sort()
}

const LEVELS = ["read", "write", "admin"]

/** Which of the `name:level` in `required` are not in `granted`; a higher level covers a lower one. */
export function missingGithubPermissions(
  required: readonly string[],
  granted: readonly string[]
): string[] {
  const levels = new Map(granted.map((entry) => entry.split(":") as [string, string]))
  return required.filter((entry) => {
    const [name, level] = entry.split(":")
    return LEVELS.indexOf(levels.get(name) ?? "") < LEVELS.indexOf(level)
  })
}
