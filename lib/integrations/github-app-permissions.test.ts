import {
  acceptedGithubPermissions,
  githubGitNeed,
  githubPermissionList,
  githubRequestNeed,
  grantedGithubNeed,
  missingGithubPermissions,
} from "./github-app-permissions"

const repo = "/repos/acme/web"

it.each([
  ["reads a repository", repo, true, {}],
  ["reads an issue", `${repo}/issues/7`, true, { issues: "read", pull_requests: "read" }],
  ["opens an issue", `${repo}/issues`, false, { issues: "write" }],
  ["comments", `${repo}/issues/7/comments`, false, { issues: "write", pull_requests: "write" }],
  ["reacts to an issue", `${repo}/issues/7/reactions`, false, { issues: "write" }],
  ["reads a pull request", `${repo}/pulls/7`, true, { contents: "read", pull_requests: "read" }],
  ["opens a pull request", `${repo}/pulls`, false, { pull_requests: "write" }],
  ["merges", `${repo}/pulls/7/merge`, false, { contents: "write", workflows: "write" }],
  ["reads checks", `${repo}/commits/abc/check-runs`, true, { checks: "read" }],
  ["reads statuses", `${repo}/commits/abc/status`, true, { statuses: "read" }],
  ["reads a file", `${repo}/contents/a%2Fb.md`, true, { contents: "read" }],
  ["writes a file", `${repo}/contents/a.md`, false, { contents: "write" }],
  [
    "writes a workflow",
    `${repo}/contents/.github/workflows/ci.yml`,
    false,
    { contents: "write", workflows: "write" },
  ],
  ["reads workflow runs", `${repo}/actions/runs`, true, { actions: "read" }],
  ["sets up a webhook", `${repo}/hooks`, false, { repository_hooks: "write" }],
  ["deletes a repository", repo, false, { administration: "write" }],
  ["searches issues", "/search/issues", true, { issues: "read", pull_requests: "read" }],
  ["looks somebody up", "/users/octo", true, {}],
  ["lists what it is installed for", "/installation/repositories", true, {}],
] as const)("knows what a request that %s needs", (_name, path, reads, need) => {
  expect(githubRequestNeed(path, reads)).toEqual(need)
})

it.each([
  ["/repos/acme/web/actions/secrets", true],
  ["/repos/acme/web/codespaces", true],
  ["/orgs/acme/members", true],
  ["/users/octo/repos", true],
  ["/gists", false],
])("says so when it does not know %s", (path, reads) => {
  expect(githubRequestNeed(path, reads)).toBeUndefined()
})

it("needs the workflow permission to push, not to clone", () => {
  expect(githubGitNeed("read")).toEqual({ contents: "read" })
  expect(githubGitNeed("write")).toEqual({ contents: "write", workflows: "write" })
})

describe("what a token asks for", () => {
  const granted = { contents: "write", issues: "read", workflows: "write", administration: "admin" }

  it("is the part of the need the installation has, at the level it has it", () => {
    const need = { contents: "read", issues: "write", pull_requests: "write" } as const
    expect(grantedGithubNeed(need, granted, "write")).toEqual({
      metadata: "read",
      contents: "read",
      issues: "read",
    })
  })

  it("is everything at the request's level when the need is not known", () => {
    expect(grantedGithubNeed(undefined, granted, "read")).toEqual({
      metadata: "read",
      contents: "read",
      issues: "read",
      administration: "read",
    })
    expect(grantedGithubNeed(undefined, granted, "write")).toEqual({ metadata: "read", ...granted })
  })
})

it("reads which permissions GitHub would have taken", () => {
  expect(acceptedGithubPermissions("issues=write; pull_requests=write,contents=read")).toEqual([
    { issues: "write" },
    { pull_requests: "write", contents: "read" },
  ])
  expect(acceptedGithubPermissions("administration=admin")).toEqual([{ administration: "write" }])
  for (const nothing of [null, undefined, "", "allows_permissionless_access=true"])
    expect(acceptedGithubPermissions(nothing)).toEqual([])
})

it("compares permissions by level", () => {
  const granted = githubPermissionList({ contents: "write", issues: "read", odd: 7 })
  expect(granted).toEqual(["contents:write", "issues:read"])
  expect(
    missingGithubPermissions(["contents:read", "issues:write", "checks:read"], granted)
  ).toEqual(["issues:write", "checks:read"])
})
