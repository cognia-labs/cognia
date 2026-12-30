/** Backups written as a connected GitHub user: the account signs every request (ADR-0287). */
import { getGithubBackupToken, provideGithubBackupAccounts } from "@/lib/data/destinations/config"
import {
  uploadSnapshotToGithub,
  verifyGithubBackupDestination,
} from "@/lib/data/destinations/github"
import type { BackupHttpFn } from "@/lib/data/destinations/http"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { parseGithubHost } from "@/lib/github/host"
import { openGithubBackupAccount } from "./github-backup"
import { connectGithubToken } from "./github-connection"
import {
  classic,
  connectScriptedApp,
  fineGrained,
  githubUser,
  installGithubHost,
  installGithubPlugin,
  scriptedGithub,
  scriptedGithubApp,
} from "./github-test-support"

const own = fineGrained("own")
const team = fineGrained("team")
const credentialContext = { localAuthorization: LOCAL_PERSON_RUN } as const
const restoreDb = setupDbTestFixture({ seeded: false })
let host: ReturnType<typeof installGithubHost>
let github: ReturnType<typeof scriptedGithub>
let ref: string
let withdraw: () => void
beforeEach(async () => {
  await restoreDb()
  withdraw = provideGithubBackupAccounts(openGithubBackupAccount)
  host = installGithubHost()
  installGithubPlugin()
  github = scriptedGithub({ [own]: githubUser(42, "octo"), [team]: githubUser(42, "octo") })
  ref = (await connectGithubToken({ token: own }, { fetch: github.fetch })).connectionRef
  await connectGithubToken(
    { token: team, reach: { kind: "owner", owner: "acme" } },
    { fetch: github.fetch }
  )
  github.requests.length = 0
})
afterEach(() => {
  withdraw()
  host.dispose()
})

const http: BackupHttpFn = async ({ url, method, headers }) => {
  const response = await github.fetch(url, { method, headers })
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers.entries()),
    body: await response.text(),
  }
}
const credential = (sessionId = ref) =>
  ({ kind: "auth-session", providerId: "github-pat", sessionId }) as const
const config = (owner: string) => ({
  owner,
  repo: "vault",
  repoFullName: `${owner}/vault`,
  path: "backups",
  credential: credential(),
})
const verify = (owner: string) =>
  verifyGithubBackupDestination({ config: config(owner), http, credentialContext })
const upload = (owner: string) =>
  uploadSnapshotToGithub(
    "{}",
    { filename: "cognia-backup.enc.cbk", exportedAt: "2026-08-16T02:00:00.000Z", sizeBytes: 2 },
    { config: config(owner), http, credentialContext }
  )
const keysOf = async () => (await getDb().authConnections.get(ref))!.keys!

it("uses the token for the backup repository's owner, for every request", async () => {
  github.answer = ({ method }) =>
    method === "PUT"
      ? { status: 201, body: { commit: { sha: "c1" } } }
      : { body: { private: true, default_branch: "main" } }
  await expect(upload("acme")).resolves.toMatchObject({ ok: true, commitSha: "c1" })
  expect(new Set(github.requests.map((request) => request.token))).toEqual(new Set([team]))
  expect(github.requests.filter((request) => request.method === "PUT")).toHaveLength(2)
})

it("has no token for an owner nobody gave one for, and sends nothing", async () => {
  await expect(upload("globex")).resolves.toMatchObject({ ok: false, code: "no-token" })
  expect(github.requests).toEqual([])
})

it("ends a refused token for everything else, and does not try it again", async () => {
  github.answer = () => ({ status: 401, body: { message: "Bad credentials" } })
  await expect(verify("acme")).resolves.toMatchObject({ ok: false, error: "Bad credentials" })
  expect((await keysOf()).map((key) => key.status)).toEqual(["valid", "rejected"])
  await expect(verify("acme")).resolves.toMatchObject({ ok: false, code: "no-token" })
  expect(github.requests).toHaveLength(1)
})

it("waits when GitHub asked this person to, and says until when", async () => {
  github.answer = () => ({ status: 403, headers: { "retry-after": "60" }, body: {} })
  await verify("acme")
  await expect(verify("octo")).resolves.toMatchObject({
    ok: false,
    error: expect.stringContaining("asked this account to wait until"),
  })
  expect(github.requests).toHaveLength(1)
})

it("writes as a GitHub App with tokens for the backup repository alone", async () => {
  const app = scriptedGithubApp({
    42: { owner: "acme", permissions: { contents: "write", issues: "write" } },
  })
  app.answer = ({ method }) =>
    method === "PUT"
      ? { status: 201, body: { commit: { sha: "c1" } } }
      : { body: { private: true, default_branch: "main" } }
  host.dispose()
  host = installGithubHost({ fetch: app.fetch as typeof fetch })
  installGithubPlugin()
  const { connectionId } = await connectScriptedApp(app)
  const send: BackupHttpFn = async ({ url, method, headers }) => {
    const response = await app.fetch(url, { method, headers })
    return { status: response.status, headers: {}, body: await response.text() }
  }
  // Nobody has to be there: the key belongs to no person.
  await expect(
    uploadSnapshotToGithub(
      "{}",
      { filename: "cognia-backup.enc.cbk", exportedAt: "2026-08-16T02:00:00.000Z", sizeBytes: 2 },
      {
        config: {
          ...config("acme"),
          credential: { ...credential(connectionId!), providerId: "github-app" },
        },
        http: send,
      }
    )
  ).resolves.toMatchObject({ ok: true, commitSha: "c1" })
  expect(app.issued.map(({ repositories }) => repositories)).toEqual(
    app.issued.map(() => ["vault"])
  )
  expect(app.issued.some(({ permissions }) => permissions?.contents === "write")).toBe(true)
  expect(app.issued.some(({ permissions }) => permissions?.issues)).toBe(false)
})

it("needs the person's own authority", async () => {
  await expect(getGithubBackupToken(credential(), undefined, "acme/vault")).rejects.toMatchObject({
    name: "PersonalCredentialRefusedError",
  })
  await expect(getGithubBackupToken(credential(), credentialContext, "acme/vault")).resolves.toBe(
    team
  )
})

it("never offers another deployment's account, or one that is gone, to github.com", async () => {
  const enterprise = classic("ghes")
  github.users[enterprise] = githubUser(7, "worker")
  const connected = await connectGithubToken(
    { token: enterprise, host: parseGithubHost("https://ghe.acme.io")! },
    { fetch: github.fetch }
  )
  for (const session of [connected.connectionRef, "session-from-an-earlier-version"])
    await expect(
      getGithubBackupToken(credential(session), credentialContext, "acme/vault")
    ).resolves.toBeNull()
})

it("has no account to offer once integrations stopped", async () => {
  withdraw()
  await expect(
    getGithubBackupToken(credential(), credentialContext, "acme/vault")
  ).resolves.toBeNull()
})
