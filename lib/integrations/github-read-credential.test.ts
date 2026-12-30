import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import {
  admitPersonalCredential,
  type PersonalCredentialContext,
} from "@/lib/execution/personal-credential"
import { GITHUB_DOT_COM, parseGithubHost, type GithubHost } from "@/lib/github/host"
import { ConnectionKeyUnavailable } from "@/lib/plugin/auth/connection-keys"
import { connectGithubToken, refuseGithubToken } from "./github-connection"
import {
  githubReadAccountsFor,
  resolveGithubAccountGitAccess,
  resolveGithubReader,
  type GithubReadCredentialDeps,
} from "./github-read-credential"
import { GithubAccountUnverified, needsGithubSignIn } from "./github-request"
import {
  classic,
  fineGrained,
  githubUser,
  installGithubHost,
  installGithubPlugin,
  scriptedGithub,
} from "./github-test-support"

jest.mock("@/lib/execution/personal-credential", () => {
  const actual = jest.requireActual("@/lib/execution/personal-credential")
  return { ...actual, admitPersonalCredential: jest.fn(actual.admitPersonalCredential) }
})

const GHES = parseGithubHost("https://ghe.acme.io") as GithubHost
const person: PersonalCredentialContext = { localAuthorization: LOCAL_PERSON_RUN }
const app = (over: Partial<IntegrationAccountRow>): IntegrationAccountRow => ({
  id: "app",
  pluginId: "github-delivery",
  integrationId: "github",
  providerId: "github-app",
  authSessionId: "s-app",
  remoteAccountId: "1",
  label: "acme",
  enabled: true,
  health: "healthy",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...over,
})

const restoreDb = setupDbTestFixture({ seeded: false })
let host: ReturnType<typeof installGithubHost>
let github: ReturnType<typeof scriptedGithub>
const ids: Record<string, number> = { octo: 1, hubot: 2 }
beforeEach(async () => {
  await restoreDb()
  host = installGithubHost()
  installGithubPlugin()
  github = scriptedGithub({})
})
afterEach(() => {
  host.dispose()
  jest.restoreAllMocks()
})

async function connect(
  login: string,
  token: string,
  options: { owner?: string; host?: GithubHost } = {}
) {
  github.users[token] = githubUser(ids[login], login)
  const connected = await connectGithubToken(
    {
      token,
      ...(options.host ? { host: options.host } : {}),
      ...(options.owner ? { reach: { kind: "owner", owner: options.owner } } : {}),
    },
    { fetch: github.fetch }
  )
  return { ...connected, account: (await getDb().integrationAccounts.get(connected.account.id))! }
}
const refuse = async (ref: string) => {
  const key = (await getDb().authConnections.get(ref))!.keys![0]
  await refuseGithubToken(ref, { id: key.id, revision: key.revision })
}
/** App accounts have sessions of their own; these tests only need where they live. */
const withApps = (
  apps: IntegrationAccountRow[],
  hosts: Record<string, GithubHost> = {}
): Partial<GithubReadCredentialDeps> => ({
  listAccounts: async () => [...apps, ...(await getDb().integrationAccounts.toArray())],
  hostForSession: async (session) => {
    if (session.startsWith("s-")) return hosts[session] ?? GITHUB_DOT_COM
    const row = await getDb().authConnections.get(session)
    return row && parseGithubHost(row.issuer)
  },
})
const names = (accounts: IntegrationAccountRow[]) => accounts.map((account) => account.label)

describe("githubReadAccountsFor", () => {
  it("offers only accounts of the repository's own deployment", async () => {
    await connect("octo", classic("octo"))
    await connect("hubot", classic("hubot"), { host: GHES })
    expect(names(await githubReadAccountsFor("acme/app", GITHUB_DOT_COM, {}, person))).toEqual([
      "octo",
    ])
    expect(names(await githubReadAccountsFor("acme/app", GHES, {}, person))).toEqual(["hubot"])
  })

  it("leaves out disabled accounts and revoked App installations, but not a refused person", async () => {
    const { account, connectionRef } = await connect("octo", classic("octo"))
    await refuse(connectionRef)
    const apps = withApps([app({ health: "revoked" })])
    expect(names(await githubReadAccountsFor("acme/app", GITHUB_DOT_COM, apps, person))).toEqual([
      "octo",
    ])
    await getDb().integrationAccounts.update(account.id, { enabled: false })
    expect(await githubReadAccountsFor("acme/app", GITHUB_DOT_COM, apps, person)).toEqual([])
  })

  it("puts the owner's App first and the best fitting person next", async () => {
    await connect("octo", fineGrained("octo-acme"), { owner: "acme" })
    await connect("hubot", classic("hubot"))
    const apps = withApps([
      app({ id: "other", authSessionId: "s-other", label: "globex" }),
      app({ label: "ACME" }),
    ])
    const order = async (repo: string) =>
      names(await githubReadAccountsFor(repo, GITHUB_DOT_COM, apps, person))
    expect(await order("acme/app")).toEqual(["ACME", "octo", "hubot", "globex"])
    // For anyone else's repository a classic token goes before one that can only be lent.
    expect(await order("elsewhere/app")).toEqual(["hubot", "globex", "ACME", "octo"])
  })

  it("keeps people out of a run that may not act for them", async () => {
    await connect("octo", classic("octo"))
    expect(
      names(await githubReadAccountsFor("acme/app", GITHUB_DOT_COM, withApps([app({})])))
    ).toEqual(["acme"])
  })
})

describe("resolveGithubReader", () => {
  it("says that nobody ever connected an account on this deployment", async () => {
    await connect("octo", classic("octo"))
    await expect(resolveGithubReader("acme/app", GHES, person)).resolves.toEqual({ kind: "none" })
  })

  it("signs every request with the token that fits the repository", async () => {
    await connect("octo", fineGrained("octo-own"))
    await connect("octo", fineGrained("octo-acme"), { owner: "acme" })
    jest.spyOn(globalThis, "fetch").mockImplementation(github.fetch as never)
    github.requests.length = 0
    const reader = await resolveGithubReader("acme/app", GITHUB_DOT_COM, person)
    if (reader.kind !== "account") throw new Error(reader.kind)
    expect(reader.account.label).toBe("octo")
    await reader.fetch("https://api.github.com/repos/acme/app")
    expect(github.requests.map((request) => request.token)).toEqual([fineGrained("octo-acme")])
  })

  it("does not move to somebody else when the fitting account was refused", async () => {
    const { connectionRef } = await connect("octo", fineGrained("octo-acme"), { owner: "acme" })
    await connect("hubot", classic("hubot"))
    await refuse(connectionRef)
    const reader = await resolveGithubReader("acme/app", GITHUB_DOT_COM, person)
    expect(reader).toEqual({ kind: "unusable", cause: expect.any(ConnectionKeyUnavailable) })
    expect(needsGithubSignIn((reader as { cause: unknown }).cause)).toBe(true)
  })

  it("waits for an account that GitHub was not asked about yet", async () => {
    await getDb().integrationAccounts.add(
      app({ id: "old", providerId: "github-pat", authSessionId: "s-old", label: "typed" })
    )
    const reader = await resolveGithubReader("acme/app", GITHUB_DOT_COM, person, withApps([]))
    expect(reader).toEqual({ kind: "unusable", cause: expect.any(GithubAccountUnverified) })
  })

  it.each([
    ["lost its token", async () => undefined],
    [
      "sits behind a locked store",
      async () => {
        throw new Error("locked")
      },
    ],
  ])("does not call an account that %s nobody's", async (_why, hostForSession) => {
    const old = app({ id: "old", providerId: "github-pat", label: "typed" })
    const reader = (listed: IntegrationAccountRow) =>
      resolveGithubReader("acme/app", GITHUB_DOT_COM, person, {
        listAccounts: async () => [listed],
        hostForSession,
      })
    await expect(reader(old)).resolves.toEqual({
      kind: "unusable",
      cause: expect.any(GithubAccountUnverified),
    })
    await expect(reader(app({}))).resolves.toEqual({ kind: "unusable" })
  })

  it("moves past an App whose installation token cannot be had", async () => {
    await connect("octo", classic("octo"))
    const { openGithubCredential } =
      jest.requireActual<typeof import("./github-request")>("./github-request")
    const reader = await resolveGithubReader("acme/app", GITHUB_DOT_COM, person, {
      ...withApps([app({})]),
      open: async (account, ...rest) => {
        if (account.providerId === "github-app") throw new Error("token exchange failed")
        return openGithubCredential(account, ...rest)
      },
    })
    expect(reader).toMatchObject({ kind: "account", account: { label: "octo" } })
  })

  it("asks for nobody's admission when the App already reads the repository", async () => {
    await connect("octo", classic("octo"))
    jest.mocked(admitPersonalCredential).mockClear()
    const reader = await resolveGithubReader("acme/app", GITHUB_DOT_COM, undefined, {
      ...withApps([app({})]),
      open: async () => ({ token: "ghs_installation", host: GITHUB_DOT_COM }),
    })
    expect(reader).toMatchObject({ kind: "account", account: { id: "app" } })
    expect(admitPersonalCredential).not.toHaveBeenCalled()
  })

  it("uses only the account the caller accepts", async () => {
    await connect("octo", classic("octo"))
    const { connectionRef } = await connect("hubot", classic("hubot"))
    const reader = await resolveGithubReader("acme/app", GITHUB_DOT_COM, person, {
      accept: (account) => account.connectionId === connectionRef,
    })
    expect(reader).toMatchObject({ kind: "account", account: { label: "hubot" } })
  })

  it("has no use for a person's account in a run that may not act for them", async () => {
    await connect("octo", classic("octo"))
    await expect(resolveGithubReader("acme/app")).resolves.toEqual({
      kind: "unusable",
      cause: undefined,
    })
  })
})

describe("resolveGithubAccountGitAccess", () => {
  it("returns the named account's own deployment and the owner's token", async () => {
    const { account } = await connect("hubot", classic("hubot"), { host: GHES })
    await expect(
      resolveGithubAccountGitAccess(account, "acme/app", { credentialContext: person })
    ).resolves.toMatchObject({ host: { id: "ghe.acme.io" }, token: classic("hubot") })
  })

  it("never clones with a token GitHub refused", async () => {
    const { account, connectionRef } = await connect("octo", classic("octo"))
    await refuse(connectionRef)
    await expect(
      resolveGithubAccountGitAccess(account, "acme/app", { credentialContext: person })
    ).rejects.toThrow("was refused")
  })

  it.each([
    [{ enabled: false }, "disabled"],
    [{ health: "revoked" as const }, "revoked"],
    [{ providerId: "gitlab-pat" }, "not a GitHub account"],
    [{}, "deployment is unknown"],
  ])("refuses %j", async (over, reason) => {
    await expect(resolveGithubAccountGitAccess(app(over), "acme/app", {})).rejects.toThrow(reason)
  })
})
