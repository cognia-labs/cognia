import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
jest.mock("@/lib/terminal/headless-exec", () => ({ runHeadlessExec: jest.fn() }))
jest.mock("@/lib/integrations/github-read-credential", () => ({
  resolveGithubReader: jest.fn(),
}))

import {
  createResolveOctokit,
  createResolveTeamRepo,
  ghCliToken,
  parseGitHubRepo,
  resolveGithubRepoAccess,
} from "./repository-access"
import { runHeadlessExec } from "@/lib/terminal/headless-exec"
import { resolveGithubReader } from "@/lib/integrations/github-read-credential"
import { GITHUB_DOT_COM, parseGithubHost, type GithubHost } from "./host"
import type { GitDefaultBranch, GitRemote } from "@cognia/plugin-contract/types/git/index"

const mockReader = resolveGithubReader as jest.Mock
const GHES = parseGithubHost("https://ghe.acme.io") as GithubHost

const mockExec = runHeadlessExec as jest.Mock

describe("parseGitHubRepo", () => {
  it.each([
    ["https://github.com/acme/app.git", "acme/app"],
    ["https://github.com/acme/app", "acme/app"],
    ["git@github.com:acme/app.git", "acme/app"],
    ["ssh://git@github.com/acme/app.git", "acme/app"],
  ])("parses %s", (url, expected) => {
    expect(parseGitHubRepo(url)).toBe(expected)
  })

  it("returns null for non-github or empty urls", () => {
    expect(parseGitHubRepo("https://gitlab.com/a/b")).toBeNull()
    expect(parseGitHubRepo("")).toBeNull()
  })
})

function remote(over: Partial<GitRemote>): GitRemote {
  return { name: "origin", fetchUrl: "https://github.com/acme/app.git", pushUrl: "", ...over }
}
function trunk(over: Partial<GitDefaultBranch> = {}): GitDefaultBranch {
  return { branch: "main", source: "remoteHead", exists: true, ...over }
}

describe("createResolveTeamRepo", () => {
  it("resolves the origin repo and the repository's trunk", async () => {
    const resolve = createResolveTeamRepo({
      remotes: async () => [remote({})],
      defaultBranch: async () => trunk({ branch: "develop" }),
    })
    expect(await resolve("/repo")).toEqual({
      remote: "origin",
      fullName: "acme/app",
      host: GITHUB_DOT_COM,
      defaultBranch: "develop",
      defaultBranchSource: "remoteHead",
      defaultBranchExists: true,
    })
  })

  it("answers about the remote it is asked about, not origin", async () => {
    const defaultBranch = jest.fn(async () => trunk({ branch: "main" }))
    const resolve = createResolveTeamRepo({
      remotes: async () => [
        remote({}),
        remote({
          name: "fork",
          fetchUrl: "https://github.com/me/app.git",
          pushUrl: "https://github.com/me/app.git",
        }),
      ],
      defaultBranch,
    })
    expect(await resolve("/repo", "fork")).toMatchObject({ remote: "fork", fullName: "me/app" })
    expect(defaultBranch).toHaveBeenCalledWith("/repo", "fork")
    // A remote that is gone is not answered for by another one.
    expect(await resolve("/repo", "gone")).toBeNull()
  })

  it("reports the trunk, not whatever branch is checked out", async () => {
    // The regression this replaced: the resolver read `git status().branch`,
    // so an agent working on a feature branch reported that feature branch as
    // the repository default — and the stack publisher rooted the whole stack
    // on it. The seam is now a dedicated trunk read that never sees HEAD.
    const seen: Array<[string, string | undefined]> = []
    const resolve = createResolveTeamRepo({
      remotes: async () => [remote({})],
      defaultBranch: async (dir, name) => {
        seen.push([dir, name])
        return trunk({ branch: "main", source: "remoteBranch" })
      },
    })
    expect((await resolve("/repo"))?.defaultBranch).toBe("main")
    expect(seen).toEqual([["/repo", "origin"]])
  })

  it("asks about the remote it actually picked", async () => {
    const seen: Array<string | undefined> = []
    const resolve = createResolveTeamRepo({
      remotes: async () => [remote({ name: "upstream" })],
      defaultBranch: async (_dir, name) => {
        seen.push(name)
        return trunk()
      },
    })
    expect((await resolve("/repo"))?.remote).toBe("upstream")
    expect(seen).toEqual(["upstream"])
  })

  it("prefers the origin remote over others", async () => {
    const resolve = createResolveTeamRepo({
      remotes: async () => [
        remote({ name: "upstream", fetchUrl: "https://github.com/other/repo.git" }),
        remote({}),
      ],
      defaultBranch: async () => trunk(),
    })
    expect((await resolve("/repo"))?.fullName).toBe("acme/app")
  })

  it("degrades to an honest guess when the trunk read fails", async () => {
    const resolve = createResolveTeamRepo({
      remotes: async () => [remote({})],
      defaultBranch: async () => {
        throw new Error("no git bridge")
      },
    })
    const resolved = await resolve("/repo")
    expect(resolved?.defaultBranch).toBe("main")
    // Carried through so a caller can refuse rather than publish onto it.
    expect(resolved?.defaultBranchSource).toBe("guess")
    expect(resolved?.defaultBranchExists).toBe(false)
  })

  it("returns null with no remotes or a non-github remote", async () => {
    expect(
      await createResolveTeamRepo({
        remotes: async () => [],
        defaultBranch: async () => trunk(),
      })("/r")
    ).toBeNull()
    expect(
      await createResolveTeamRepo({
        remotes: async () => [remote({ fetchUrl: "https://gitlab.com/a/b.git", pushUrl: "" })],
        defaultBranch: async () => trunk(),
      })("/r")
    ).toBeNull()
  })

  it("flags pushMismatch when pushUrl targets a different repository than fetchUrl", async () => {
    const resolve = createResolveTeamRepo({
      remotes: async () => [
        remote({
          fetchUrl: "https://github.com/acme/upstream.git",
          pushUrl: "https://github.com/fork/app.git",
        }),
      ],
      defaultBranch: async () => trunk(),
    })
    expect(await resolve("/repo")).toMatchObject({
      fullName: "acme/upstream",
      pushMismatch: true,
      pushFullName: "fork/app",
    })
  })
})

describe("createResolveTeamRepo on GitHub Enterprise", () => {
  it("resolves a remote on a configured enterprise host, with that host", async () => {
    const resolve = createResolveTeamRepo({
      remotes: async () => [remote({ fetchUrl: "git@ghe.acme.io:acme/app.git" })],
      defaultBranch: async () => trunk(),
      hosts: async () => [GITHUB_DOT_COM, GHES],
    })
    expect(await resolve("/repo")).toMatchObject({ fullName: "acme/app", host: GHES })
  })

  it("refuses an enterprise-looking host nobody configured", async () => {
    const resolve = createResolveTeamRepo({
      remotes: async () => [remote({ fetchUrl: "https://ghe.acme.io/acme/app.git" })],
      defaultBranch: async () => trunk(),
      hosts: async () => [GITHUB_DOT_COM],
    })
    expect(await resolve("/repo")).toBeNull()
  })

  it("still recognises github.com when listing hosts fails", async () => {
    const resolve = createResolveTeamRepo({
      remotes: async () => [remote({})],
      defaultBranch: async () => trunk(),
      hosts: async () => {
        throw new Error("store locked")
      },
    })
    expect(await resolve("/repo")).toMatchObject({ fullName: "acme/app", host: GITHUB_DOT_COM })
  })
})

describe("ghCliToken", () => {
  beforeEach(() => mockExec.mockReset())

  it("extracts a gh token from PTY output (ignoring the echoed command)", async () => {
    mockExec.mockResolvedValue({
      ok: true,
      exitCode: 0,
      output: "gh auth token\r\nghp_abc123XYZ\r\n",
    })
    expect(await ghCliToken(undefined, { localAuthorization: LOCAL_PERSON_RUN })).toBe(
      "ghp_abc123XYZ"
    )
  })

  it("extracts a github_pat token", async () => {
    mockExec.mockResolvedValue({ ok: true, exitCode: 0, output: "github_pat_11ABCDEF_xyz" })
    expect(await ghCliToken(undefined, { localAuthorization: LOCAL_PERSON_RUN })).toBe(
      "github_pat_11ABCDEF_xyz"
    )
  })

  it("returns null on a non-zero exit code", async () => {
    mockExec.mockResolvedValue({ ok: true, exitCode: 1, output: "not logged in" })
    expect(await ghCliToken(undefined, { localAuthorization: LOCAL_PERSON_RUN })).toBeNull()
  })

  it("returns null when no token-shaped line is present", async () => {
    mockExec.mockResolvedValue({ ok: true, exitCode: 0, output: "error: gh not configured" })
    expect(await ghCliToken(undefined, { localAuthorization: LOCAL_PERSON_RUN })).toBeNull()
  })

  it("returns null when the command failed", async () => {
    mockExec.mockResolvedValue({ ok: false, reason: "blocked" })
    expect(await ghCliToken(undefined, { localAuthorization: LOCAL_PERSON_RUN })).toBeNull()
  })

  it("returns null when exec throws", async () => {
    mockExec.mockRejectedValue(new Error("no terminal"))
    expect(await ghCliToken(undefined, { localAuthorization: LOCAL_PERSON_RUN })).toBeNull()
  })

  it("asks gh for github.com with no hostname flag", async () => {
    mockExec.mockResolvedValue({ ok: true, exitCode: 0, output: "ghp_abc" })
    await ghCliToken(undefined, { localAuthorization: LOCAL_PERSON_RUN })
    expect(mockExec).toHaveBeenCalledWith(expect.objectContaining({ command: "gh auth token" }))
  })

  it("asks gh for the enterprise host's own token", async () => {
    mockExec.mockResolvedValue({ ok: true, exitCode: 0, output: "ghp_ent" })
    expect(await ghCliToken(GHES, { localAuthorization: LOCAL_PERSON_RUN })).toBe("ghp_ent")
    expect(mockExec).toHaveBeenCalledWith(
      expect.objectContaining({ command: "gh auth token --hostname ghe.acme.io" })
    )
  })

  it("refuses a host id that is not a plain hostname", async () => {
    const hostile = { ...GHES, id: "ghe.acme.io; rm -rf ~" }
    expect(await ghCliToken(hostile, { localAuthorization: LOCAL_PERSON_RUN })).toBeNull()
    expect(mockExec).not.toHaveBeenCalled()
  })
})

describe("resolveGithubRepoAccess", () => {
  const person = { localAuthorization: LOCAL_PERSON_RUN } as const
  beforeEach(() => {
    mockExec.mockReset()
    mockReader.mockReset()
  })

  it("goes through a connected account and leaves the gh CLI alone", async () => {
    const fetch = jest.fn()
    mockReader.mockResolvedValue({ kind: "account", fetch })
    await expect(resolveGithubRepoAccess("acme/app", undefined, person)).resolves.toEqual({
      kind: "account",
      fetch,
    })
    expect(mockReader).toHaveBeenCalledWith("acme/app", GITHUB_DOT_COM, person)
    expect(mockExec).not.toHaveBeenCalled()
  })

  it("asks the gh CLI of the same host when nobody ever connected an account there", async () => {
    mockReader.mockResolvedValue({ kind: "none" })
    mockExec.mockResolvedValue({ ok: true, exitCode: 0, output: "ghp_cli" })
    await expect(resolveGithubRepoAccess("acme/app", GHES, person)).resolves.toEqual({
      kind: "token",
      token: "ghp_cli",
    })
    expect(mockExec).toHaveBeenCalledWith(
      expect.objectContaining({ command: "gh auth token --hostname ghe.acme.io" })
    )
  })

  it("never becomes whoever gh is signed in as when the connected account cannot be used", async () => {
    mockReader.mockResolvedValue({ kind: "unusable", cause: new Error("refused") })
    await expect(resolveGithubRepoAccess("acme/app", undefined, person)).resolves.toBeNull()
    mockReader.mockRejectedValue(new Error("keyring locked"))
    await expect(resolveGithubRepoAccess("acme/app", undefined, person)).rejects.toThrow("locked")
    expect(mockExec).not.toHaveBeenCalled()
  })
})

describe("createResolveOctokit", () => {
  const token = { kind: "token", token: "ghp_token" } as const

  it("returns null when there is no access", async () => {
    const build = jest.fn()
    const resolve = createResolveOctokit({ getAccess: async () => null, build })
    expect(await resolve("acme/app")).toBeNull()
    expect(build).not.toHaveBeenCalled()
  })

  it("builds a client for a token", async () => {
    const octo = { request: jest.fn() }
    const build = jest.fn(async () => octo)
    const resolve = createResolveOctokit({ getAccess: async () => token, build })
    expect(await resolve("acme/app")).toBe(octo)
    expect(build).toHaveBeenCalledWith({
      repoFullName: "acme/app",
      mode: "pat",
      pat: { token: "ghp_token" },
      host: GITHUB_DOT_COM,
    })
  })

  it("builds a client that sends through the connected account", async () => {
    const fetch = jest.fn()
    const build = jest.fn(async () => ({ request: jest.fn() }))
    await createResolveOctokit({ getAccess: async () => ({ kind: "account", fetch }), build })(
      "acme/app"
    )
    expect(build).toHaveBeenCalledWith({
      repoFullName: "acme/app",
      mode: "account",
      account: { fetch },
      host: GITHUB_DOT_COM,
    })
  })

  it("scopes both the credential and the client to an enterprise host", async () => {
    const getAccess = jest.fn(async () => token)
    const build = jest.fn(async () => ({ request: jest.fn() }))
    await createResolveOctokit({ getAccess, build })("acme/app", GHES)
    expect(getAccess).toHaveBeenCalledWith("acme/app", GHES, undefined)
    expect(build).toHaveBeenCalledWith(expect.objectContaining({ host: GHES }))
  })

  it("returns null when the credential or the client fails", async () => {
    const fail = async () => {
      throw new Error("boom")
    }
    const build = jest.fn()
    expect(await createResolveOctokit({ getAccess: fail, build })("acme/app")).toBeNull()
    expect(build).not.toHaveBeenCalled()
    expect(
      await createResolveOctokit({ getAccess: async () => token, build: fail })("acme/app")
    ).toBeNull()
  })
})

it("never executes gh auth token without Host admission", async () => {
  const { ghCliToken } = await import("./repository-access")
  const { runHeadlessExec } = await import("@/lib/terminal/headless-exec")
  jest.mocked(runHeadlessExec).mockClear()
  expect(await ghCliToken()).toBeNull()
  expect(runHeadlessExec).not.toHaveBeenCalled()
})

it("takes the concrete invocation identity without granting a shared resolver local authority", async () => {
  const getAccess = jest.fn(async (_repo, _host, context) =>
    context?.localAuthorization === LOCAL_PERSON_RUN
      ? ({ kind: "token", token: "pat" } as const)
      : null
  )
  const client = { request: jest.fn() }
  const resolve = createResolveOctokit({ getAccess, build: async () => client as never })
  expect(await resolve("acme/repo", undefined, { localAuthorization: LOCAL_PERSON_RUN })).toBe(
    client
  )
  expect(await resolve("acme/repo", undefined, { executionRunId: "squad-run" })).toBeNull()
  expect(getAccess).toHaveBeenLastCalledWith("acme/repo", GITHUB_DOT_COM, {
    executionRunId: "squad-run",
  })
  expect(await resolve("acme/repo")).toBeNull()
})
