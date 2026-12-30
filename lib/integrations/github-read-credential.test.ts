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
} from "./github-read-credential"
import { GithubAccountUnverified, needsGithubSignIn } from "./github-request"
import {
  accountRow,
  classic,
  connectScriptedApp,
  fineGrained,
  githubUser,
  installGithubHost,
  installGithubPlugin,
  scriptedGithub,
  scriptedGithubApp,
} from "./github-test-support"

jest.mock("@/lib/execution/personal-credential", () => {
  const actual = jest.requireActual("@/lib/execution/personal-credential")
  return { ...actual, admitPersonalCredential: jest.fn(actual.admitPersonalCredential) }
})

const GHES = parseGithubHost("https://ghe.acme.io") as GithubHost
const person: PersonalCredentialContext = { localAuthorization: LOCAL_PERSON_RUN }
const restoreDb = setupDbTestFixture({ seeded: false })
let host: ReturnType<typeof installGithubHost>
let github: ReturnType<typeof scriptedGithub>
let apps: ReturnType<typeof scriptedGithubApp>
const ids: Record<string, number> = { octo: 1, hubot: 2 }
beforeEach(async () => {
  await restoreDb()
  apps = scriptedGithubApp({
    1: { owner: "acme", permissions: { contents: "read" } },
    2: { owner: "globex" },
  })
  host = installGithubHost({ fetch: apps.fetch as typeof fetch })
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
const install = (installationId: "1" | "2") => connectScriptedApp(apps, { installationId })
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
    await getDb().integrationAccounts.update((await install("1")).id, { installation: "revoked" })
    const read = () => githubReadAccountsFor("acme/app", GITHUB_DOT_COM, {}, person)
    expect(names(await read())).toEqual(["octo"])
    await getDb().integrationAccounts.update(account.id, { enabled: false })
    expect(await read()).toEqual([])
  })

  it("puts the owner's App first and the best fitting person next", async () => {
    await connect("octo", fineGrained("octo-acme"), { owner: "acme" })
    await connect("hubot", classic("hubot"))
    // A person may call the account what they like; the installation's owner counts.
    await getDb().integrationAccounts.update((await install("1")).id, { label: "Work" })
    await install("2")
    const order = async (repo: string) =>
      names(await githubReadAccountsFor(repo, GITHUB_DOT_COM, {}, person))
    expect(await order("Acme/app")).toEqual(["Work", "octo", "hubot", "globex"])
    // For anyone else's repository a classic token goes before one that can only be lent.
    const [first, ...others] = await order("elsewhere/app")
    expect([first, others.pop()]).toEqual(["hubot", "octo"])
    expect(others.sort()).toEqual(["Work", "globex"])
  })

  it("keeps people out of a run that may not act for them", async () => {
    await connect("octo", classic("octo"))
    await install("1")
    expect(names(await githubReadAccountsFor("acme/app"))).toEqual(["acme"])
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

  it.each(["github-pat", "github-app"])(
    "waits for a %s account not moved yet",
    async (providerId) => {
      await getDb().integrationAccounts.add(
        accountRow("old", { providerId, authSessionId: "s-old", label: "typed" })
      )
      const reader = await resolveGithubReader("acme/app", GITHUB_DOT_COM, person, {
        hostForSession: async () => GITHUB_DOT_COM,
      })
      expect(reader).toEqual({ kind: "unusable", cause: expect.any(GithubAccountUnverified) })
    }
  )

  it.each([
    ["lost its token", async () => undefined],
    [
      "sits behind a locked store",
      async () => {
        throw new Error("locked")
      },
    ],
  ])("does not call an account that %s nobody's", async (_why, hostForSession) => {
    const reader = (listed: IntegrationAccountRow) =>
      resolveGithubReader("acme/app", GITHUB_DOT_COM, person, {
        listAccounts: async () => [listed],
        hostForSession,
      })
    for (const providerId of ["github-pat", "github-app"])
      await expect(reader(accountRow("old", { providerId }))).resolves.toEqual({
        kind: "unusable",
        cause: expect.any(GithubAccountUnverified),
      })
    await expect(reader(accountRow("a", { connectionId: "c" }))).resolves.toEqual({
      kind: "unusable",
    })
  })

  it("moves past an App whose installation token cannot be had", async () => {
    await connect("octo", classic("octo"))
    await install("1")
    apps.asApp = ({ url }) => (url.endsWith("/access_tokens") ? { status: 500 } : undefined)
    const reader = await resolveGithubReader("acme/app", GITHUB_DOT_COM, person)
    expect(reader).toMatchObject({ kind: "account", account: { label: "octo" } })
  })

  it("does not move to a person when the owner's App has a refused key", async () => {
    await connect("octo", classic("octo"))
    await install("1")
    apps.asApp = () => ({ status: 401, body: { message: "Bad credentials" } })
    const reader = () => resolveGithubReader("acme/app", GITHUB_DOT_COM, person)
    const unusable = { kind: "unusable", cause: expect.any(ConnectionKeyUnavailable) }
    await expect(reader()).resolves.toEqual(unusable)
    const asked = apps.appRequests.length
    await expect(reader()).resolves.toEqual(unusable)
    expect(apps.appRequests).toHaveLength(asked)
    // Another owner's repository has nothing to do with that App.
    await expect(
      resolveGithubReader("elsewhere/app", GITHUB_DOT_COM, person)
    ).resolves.toMatchObject({ kind: "account", account: { label: "octo" } })
  })

  it("asks for nobody's admission when the App already reads the repository", async () => {
    await connect("octo", classic("octo"))
    const { id } = await install("1")
    jest.mocked(admitPersonalCredential).mockClear()
    const reader = await resolveGithubReader("acme/app")
    expect(reader).toMatchObject({ kind: "account", account: { id } })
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

  it("clones as an App with a token for that repository alone", async () => {
    const { token } = await resolveGithubAccountGitAccess(await install("1"), "acme/app", {})
    expect(apps.issued).toEqual([
      {
        token,
        installationId: "1",
        repositories: ["app"],
        permissions: { contents: "read", metadata: "read" },
      },
    ])
  })

  it.each([
    [{ enabled: false }, "disabled"],
    [{ installation: "revoked" as const }, "revoked"],
    [{ providerId: "gitlab-pat" }, "not a GitHub account"],
    [{ connectionId: undefined }, "has not been checked"],
  ])("refuses %j", async (over, reason) => {
    const account = { ...(await install("1")), ...over }
    await expect(resolveGithubAccountGitAccess(account, "acme/app", {})).rejects.toThrow(reason)
    expect(apps.issued).toEqual([])
  })
})
