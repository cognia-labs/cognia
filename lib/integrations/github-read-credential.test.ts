import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
jest.mock("@/lib/execution/personal-credential", () => {
  const actual = jest.requireActual("@/lib/execution/personal-credential")
  return {
    ...actual,
    admitPersonalCredential: jest.fn(actual.admitPersonalCredential),
  }
})
jest.mock("@/lib/db/integrations", () => ({ listAllIntegrationAccounts: jest.fn() }))
jest.mock("@/lib/plugin/auth/auth-provider-registry", () => ({ getProvider: jest.fn() }))
jest.mock("./github-auth", () => ({ githubHostForSession: jest.fn() }))

import { admitPersonalCredential } from "@/lib/execution/personal-credential"

import { listAllIntegrationAccounts } from "@/lib/db/integrations"
import { getProvider } from "@/lib/plugin/auth/auth-provider-registry"
import { githubHostForSession } from "./github-auth"
import { GITHUB_DOT_COM, parseGithubHost, type GithubHost } from "@/lib/github/host"
import type { IntegrationAccount } from "@cognia/plugin-contract/types/plugin/plugin-integration"
import {
  githubReadAccountsFor,
  resolveGithubAccountGitAccess,
  resolveGithubReadToken,
  type GithubReadCredentialDeps,
} from "./github-read-credential"

const GHES = parseGithubHost("https://ghe.acme.io") as GithubHost

function account(over: Partial<IntegrationAccount>): IntegrationAccount {
  return {
    id: "acc",
    pluginId: "github-delivery",
    integrationId: "github",
    providerId: "github-pat",
    authSessionId: "s-acc",
    remoteAccountId: "octocat",
    label: "octocat",
    enabled: true,
    health: "healthy",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...over,
  }
}

function deps(
  accounts: IntegrationAccount[],
  hosts: Record<string, GithubHost | undefined>,
  tokens: Record<string, string | null | Error> = {}
): GithubReadCredentialDeps & { resolveToken: jest.Mock } {
  return {
    listAccounts: async () => accounts,
    hostForSession: async (sessionId) => hosts[sessionId],
    resolveToken: jest.fn(async (candidate: IntegrationAccount) => {
      const value = tokens[candidate.id]
      if (value instanceof Error) throw value
      return value ?? null
    }),
  }
}

describe("githubReadAccountsFor", () => {
  it("keeps only enabled, non-revoked GitHub accounts on the repository's host", async () => {
    const accounts = [
      account({ id: "pat", authSessionId: "s1" }),
      account({ id: "off", authSessionId: "s2", enabled: false }),
      account({ id: "revoked", authSessionId: "s3", health: "revoked" }),
      account({ id: "ghes", authSessionId: "s4" }),
      account({ id: "lark", authSessionId: "s5", providerId: "lark-oauth" }),
      account({ id: "unknown-host", authSessionId: "s6" }),
    ]
    const d = deps(accounts, {
      s1: GITHUB_DOT_COM,
      s2: GITHUB_DOT_COM,
      s3: GITHUB_DOT_COM,
      s4: GHES,
      s5: GITHUB_DOT_COM,
    })
    expect(
      (
        await githubReadAccountsFor("acme/app", GITHUB_DOT_COM, d, {
          localAuthorization: LOCAL_PERSON_RUN,
        })
      ).map((a) => a.id)
    ).toEqual(["pat"])
    expect(
      (
        await githubReadAccountsFor("acme/app", GHES, d, { localAuthorization: LOCAL_PERSON_RUN })
      ).map((a) => a.id)
    ).toEqual(["ghes"])
  })

  it("ranks the owner's App install, then PATs, then other App installs", async () => {
    const accounts = [
      account({ id: "other-app", authSessionId: "s1", providerId: "github-app", label: "globex" }),
      account({ id: "pat", authSessionId: "s2" }),
      account({ id: "owner-app", authSessionId: "s3", providerId: "github-app", label: "ACME" }),
    ]
    const d = deps(accounts, { s1: GITHUB_DOT_COM, s2: GITHUB_DOT_COM, s3: GITHUB_DOT_COM })
    expect(
      (
        await githubReadAccountsFor("acme/app", GITHUB_DOT_COM, d, {
          localAuthorization: LOCAL_PERSON_RUN,
        })
      ).map((a) => a.id)
    ).toEqual(["owner-app", "pat", "other-app"])
  })

  it("answers an empty list when the account store cannot be read", async () => {
    const d: GithubReadCredentialDeps = {
      listAccounts: async () => {
        throw new Error("db closed")
      },
      hostForSession: async () => GITHUB_DOT_COM,
      resolveToken: async () => "t",
    }
    expect(
      await githubReadAccountsFor("acme/app", GITHUB_DOT_COM, d, {
        localAuthorization: LOCAL_PERSON_RUN,
      })
    ).toEqual([])
  })
})

describe("resolveGithubReadToken", () => {
  it("returns the first candidate's token", async () => {
    const d = deps(
      [account({ id: "pat", authSessionId: "s1" })],
      { s1: GITHUB_DOT_COM },
      {
        pat: "ghp_pat",
      }
    )
    expect(
      await resolveGithubReadToken("acme/app", GITHUB_DOT_COM, d, {
        localAuthorization: LOCAL_PERSON_RUN,
      })
    ).toBe("ghp_pat")
    expect(d.resolveToken).toHaveBeenCalledWith(
      expect.objectContaining({ id: "pat" }),
      GITHUB_DOT_COM
    )
  })

  it("moves past a candidate whose credential cannot be resolved", async () => {
    const d = deps(
      [
        account({ id: "broken", authSessionId: "s1", providerId: "github-app", label: "acme" }),
        account({ id: "pat", authSessionId: "s2" }),
      ],
      { s1: GITHUB_DOT_COM, s2: GITHUB_DOT_COM },
      { broken: new Error("token exchange 401"), pat: "ghp_pat" }
    )
    expect(
      await resolveGithubReadToken("acme/app", GITHUB_DOT_COM, d, {
        localAuthorization: LOCAL_PERSON_RUN,
      })
    ).toBe("ghp_pat")
  })

  it("never offers a github.com account's token to an enterprise host", async () => {
    const d = deps(
      [account({ id: "pat", authSessionId: "s1" })],
      { s1: GITHUB_DOT_COM },
      {
        pat: "ghp_pat",
      }
    )
    expect(
      await resolveGithubReadToken("acme/app", GHES, d, { localAuthorization: LOCAL_PERSON_RUN })
    ).toBeNull()
    expect(d.resolveToken).not.toHaveBeenCalled()
  })

  it("is null with no connected account", async () => {
    expect(
      await resolveGithubReadToken("acme/app", GITHUB_DOT_COM, deps([], {}), {
        localAuthorization: LOCAL_PERSON_RUN,
      })
    ).toBeNull()
  })
})

describe("resolveGithubAccountGitAccess", () => {
  it("returns the named account's own deployment and token", async () => {
    const ghes = account({ id: "ghes", authSessionId: "s-ghes" })
    await expect(
      resolveGithubAccountGitAccess(ghes, deps([], { "s-ghes": GHES }, { ghes: "ghe_token" }))
    ).resolves.toEqual({ host: GHES, token: "ghe_token" })
  })

  it("never guesses github.com for an account whose deployment is unknown", async () => {
    const lost = account({ id: "lost", authSessionId: "s-lost" })
    await expect(
      resolveGithubAccountGitAccess(lost, deps([], {}, { lost: "token" }))
    ).rejects.toThrow("deployment is unknown")
  })

  it("refuses a disabled, revoked, tokenless or non-GitHub account", async () => {
    const hosts = { "s-acc": GITHUB_DOT_COM }
    await expect(
      resolveGithubAccountGitAccess(account({ enabled: false }), deps([], hosts, { acc: "t" }))
    ).rejects.toThrow("disabled")
    await expect(
      resolveGithubAccountGitAccess(account({ health: "revoked" }), deps([], hosts, { acc: "t" }))
    ).rejects.toThrow("revoked")
    await expect(resolveGithubAccountGitAccess(account({}), deps([], hosts, {}))).rejects.toThrow(
      "no usable credential"
    )
    await expect(
      resolveGithubAccountGitAccess(account({ providerId: "gitlab-pat" }), deps([], hosts))
    ).rejects.toThrow("not a GitHub account")
  })
})

it("passes the connector identity and deployment to the host credential resolver", async () => {
  const resolveRequestCredential = jest.fn(async () => ({ accessToken: "scoped-token" }))
  jest
    .mocked(listAllIntegrationAccounts)
    .mockResolvedValue([account({ id: "work", authSessionId: "work-session" })])
  jest.mocked(githubHostForSession).mockResolvedValue(GHES)
  jest.mocked(getProvider).mockReturnValue({ resolveRequestCredential } as never)

  expect(
    await resolveGithubReadToken("acme/app", GHES, undefined, {
      localAuthorization: LOCAL_PERSON_RUN,
    })
  ).toBe("scoped-token")
  expect(resolveRequestCredential).toHaveBeenCalledWith("work-session", {
    connectorAccountId: "work",
    origin: "https://ghe.acme.io",
  })
})

it("refuses ambient PAT fallback but preserves App service tokens and explicit Bot bindings", async () => {
  const pat = account({ id: "personal" })
  const service = account({ id: "service", authSessionId: "s-service", providerId: "github-app" })
  const d = deps(
    [pat, service],
    { "s-acc": GITHUB_DOT_COM, "s-service": GITHUB_DOT_COM },
    { personal: "pat", service: "installation" }
  )
  expect(await resolveGithubReadToken("acme/repo", GITHUB_DOT_COM, d)).toBe("installation")
  expect(d.resolveToken).not.toHaveBeenCalledWith(pat, expect.anything())
  d.resolveToken.mockClear()
  expect(
    await resolveGithubReadToken("acme/repo", GITHUB_DOT_COM, {
      ...d,
      listAccounts: async () => [pat],
    })
  ).toBeNull()
  expect(d.resolveToken).not.toHaveBeenCalled()
  expect(await resolveGithubAccountGitAccess(pat, d)).toEqual({
    host: GITHUB_DOT_COM,
    token: "pat",
  })
})

it("does not admit or taint personal credentials when an App installation token resolves first", async () => {
  const admitMock = jest.mocked(admitPersonalCredential)
  admitMock.mockClear()
  const pat = account({ id: "personal", authSessionId: "s-pat" })
  const ownerApp = account({
    id: "owner-app",
    authSessionId: "s-app",
    providerId: "github-app",
    label: "acme",
  })
  const d = deps(
    [pat, ownerApp],
    { "s-pat": GITHUB_DOT_COM, "s-app": GITHUB_DOT_COM },
    { personal: "pat", "owner-app": "ghs_install" }
  )
  expect(
    await resolveGithubReadToken("acme/repo", GITHUB_DOT_COM, d, {
      localAuthorization: LOCAL_PERSON_RUN,
    })
  ).toBe("ghs_install")
  expect(admitMock).not.toHaveBeenCalled()
})
