/**
 * @jest-environment node
 */
import path from "node:path"

import { FakeTeamFilesServer } from "@/lib/team-files/testing/fake-team-files-server"
import type { LogtoSession } from "@/lib/logto/client"

import { parseArgv } from "../cli/args"
import type { LogtoSessionFs } from "../config/logto-session"
import { connectTeamFiles } from "./connection"

const ORG = "org_acme00000000000000000"
const HOME = "/home/u/.cognia"
const CONFIG = path.join(HOME, "config.json")
const ACCOUNT_DIR = path.join(HOME, "accounts", "local_acct_a")
const ISSUER = "https://logto.test/oidc"

function jwt(claims: Record<string, unknown>): string {
  return `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`
}

function memFs(seed: Record<string, string> = {}): LogtoSessionFs {
  const store = new Map(Object.entries(seed))
  return {
    read: (file) => store.get(file) ?? null,
    write: (file, content) => {
      store.set(file, content)
    },
    remove: (file) => {
      store.delete(file)
    },
    mkdirp: () => undefined,
    listDirs: () => [],
  }
}

const accessToken = jwt({ sub: "usr_ann", aud: "https://collab.test" })
const session: LogtoSession = {
  issuer: ISSUER,
  clientId: "cli",
  resource: "https://collab.test",
  accessToken,
  refreshToken: "rt",
  expiresAt: Date.now() + 3_600_000,
  scopes: [],
}
const person = { issuer: ISSUER, subject: "usr_ann", userId: "usr_ann", boundAt: 1 }

function signedIn(): LogtoSessionFs {
  return memFs({
    [path.join(ACCOUNT_DIR, "logto.json")]: JSON.stringify(session),
    [path.join(ACCOUNT_DIR, "person.json")]: JSON.stringify(person),
  })
}

function setup() {
  const server = new FakeTeamFilesServer({
    orgId: ORG,
    workspaces: [
      { id: "ws_design", name: "Design" },
      { id: "ws_ops", name: "Ops" },
    ],
  })
  server.acceptedAccessTokens.add(accessToken)
  return server
}

const files = (...rest: string[]) => parseArgv(["files", "ls", ...rest])

describe("connectTeamFiles", () => {
  it("needs a server and an org", async () => {
    const none = await connectTeamFiles(files(), { env: {}, home: HOME, readFile: () => null })
    expect(none).toEqual({ ok: false, problem: { kind: "no-server" } })
    const noOrg = await connectTeamFiles(files(), {
      env: { COGNIA_COLLAB_URL: "https://collab.test" },
      home: HOME,
      readFile: () => null,
    })
    expect(noOrg).toEqual({ ok: false, problem: { kind: "no-org" } })
  })

  it("reports a malformed collab config or org id", async () => {
    const broken = await connectTeamFiles(files(), {
      env: {},
      home: HOME,
      readFile: (file) => (file === CONFIG ? '{"collab": {"url": 3}}' : null),
    })
    expect(broken).toMatchObject({ ok: false, problem: { kind: "bad-config" } })
    const badOrg = await connectTeamFiles(files("--server", "https://c.test", "--org", "acme"), {
      env: {},
      home: HOME,
      readFile: () => null,
    })
    expect(badOrg).toMatchObject({ ok: false, problem: { kind: "bad-config" } })
  })

  it("lets flags beat the env and the env beat the config file", async () => {
    const server = setup()
    const token = server.issueToken("ws_design", "read")
    const result = await connectTeamFiles(files("--server", "https://flag.test"), {
      env: {
        COGNIA_COLLAB_URL: "https://env.test",
        COGNIA_COLLAB_ORG_ID: ORG,
        COGNIA_TEAM_FILES_TOKEN: token.secret,
      },
      home: HOME,
      readFile: (file) =>
        file === CONFIG
          ? JSON.stringify({ collab: { url: "https://file.test", orgId: "org_x" } })
          : null,
      fetchImpl: server.fetch as typeof fetch,
    })
    expect(result).toMatchObject({
      ok: true,
      connection: { serverUrl: "https://flag.test", orgId: ORG },
    })
  })

  it("acts as an access token: its one workspace, named by the server", async () => {
    const server = setup()
    const token = server.issueToken("ws_ops", "read_write", "ci")
    const result = await connectTeamFiles(files(), {
      env: {
        COGNIA_COLLAB_URL: "https://collab.test",
        COGNIA_COLLAB_ORG_ID: ORG,
        COGNIA_TEAM_FILES_TOKEN: ` ${token.secret}\n`,
      },
      home: HOME,
      readFile: () => null,
      fetchImpl: server.fetch as typeof fetch,
    })
    if (!result.ok) throw new Error(JSON.stringify(result.problem))
    expect(result.connection.mode).toBe("token")
    expect(await result.connection.workspaces()).toEqual([{ id: "ws_ops", name: "Ops" }])
    expect(await result.connection.tokenSelf()).toMatchObject({ effectiveScope: "read_write" })
    // Asked once and remembered.
    expect(server.requests.filter((r) => r.endsWith("/team-files/token"))).toHaveLength(1)
  })

  it("reads --token-file over the env, and refuses what is not a token", async () => {
    const server = setup()
    const token = server.issueToken("ws_ops", "read")
    const tokenFile = path.resolve("ci.token")
    const ok = await connectTeamFiles(files("--token-file", "ci.token"), {
      env: {
        COGNIA_COLLAB_URL: "https://c.test",
        COGNIA_COLLAB_ORG_ID: ORG,
        COGNIA_TEAM_FILES_TOKEN: "nope",
      },
      home: HOME,
      readFile: (file) => (file === tokenFile ? `${token.secret}\n` : null),
      fetchImpl: server.fetch as typeof fetch,
    })
    expect(ok).toMatchObject({ ok: true, connection: { mode: "token" } })
    const missing = await connectTeamFiles(files("--token-file", "gone.token"), {
      env: { COGNIA_COLLAB_URL: "https://c.test", COGNIA_COLLAB_ORG_ID: ORG },
      home: HOME,
      readFile: () => null,
    })
    expect(missing).toMatchObject({ ok: false, problem: { kind: "bad-token" } })
    const wrong = await connectTeamFiles(files(), {
      env: {
        COGNIA_COLLAB_URL: "https://c.test",
        COGNIA_COLLAB_ORG_ID: ORG,
        COGNIA_TEAM_FILES_TOKEN: "abc",
      },
      home: HOME,
      readFile: () => null,
    })
    expect(wrong).toMatchObject({ ok: false, problem: { kind: "bad-token" } })
  })

  it("acts as the account's person through the collaboration grant", async () => {
    const server = setup()
    server.seed("ws_design", "a.txt", new Uint8Array([1]))
    const result = await connectTeamFiles(files(), {
      env: { COGNIA_COLLAB_URL: "https://collab.test", COGNIA_COLLAB_ORG_ID: ORG },
      home: HOME,
      readFile: () => null,
      sessionFs: signedIn(),
      fetchImpl: server.collabFetch as typeof fetch,
    })
    if (!result.ok) throw new Error(JSON.stringify(result.problem))
    expect(result.connection).toMatchObject({ mode: "person", localAccountId: "local_acct_a" })
    expect((await result.connection.workspaces()).map((w) => w.name)).toEqual(["Design", "Ops"])
    const page = await result.connection.client.list("ws_design")
    expect(page.items.map((item) => item.path)).toEqual(["a.txt"])
    await expect(result.connection.tokenSelf()).rejects.toMatchObject({ reason: "token_required" })
  })

  it("turns a refused workspace listing into a team-files refusal", async () => {
    const server = setup()
    const result = await connectTeamFiles(files(), {
      env: { COGNIA_COLLAB_URL: "https://collab.test", COGNIA_COLLAB_ORG_ID: ORG },
      home: HOME,
      readFile: () => null,
      sessionFs: signedIn(),
      fetchImpl: server.collabFetch as typeof fetch,
    })
    if (!result.ok) throw new Error("expected a connection")
    server.acceptedAccessTokens.clear()
    await expect(result.connection.workspaces()).rejects.toMatchObject({
      name: "TeamFilesError",
      kind: "unauthorized",
    })
  })

  it("says who must sign in when the account has no person or no session", async () => {
    const env = { COGNIA_COLLAB_URL: "https://collab.test", COGNIA_COLLAB_ORG_ID: ORG }
    const unbound = await connectTeamFiles(files(), {
      env,
      home: HOME,
      readFile: () => null,
      sessionFs: memFs(),
    })
    expect(unbound).toEqual({
      ok: false,
      problem: { kind: "not-signed-in", localAccountId: "local_acct_a" },
    })
    const signedOut = await connectTeamFiles(files("--account", "local_acct_b"), {
      env,
      home: HOME,
      readFile: () => null,
      sessionFs: memFs({
        [path.join(HOME, "accounts", "local_acct_b", "person.json")]: JSON.stringify(person),
      }),
    })
    expect(signedOut).toEqual({
      ok: false,
      problem: { kind: "not-signed-in", localAccountId: "local_acct_b" },
    })
  })

  it("reports an unreadable binding and an invalid account", async () => {
    const env = { COGNIA_COLLAB_URL: "https://collab.test", COGNIA_COLLAB_ORG_ID: ORG }
    const unreadable = await connectTeamFiles(files(), {
      env,
      home: HOME,
      readFile: () => null,
      sessionFs: memFs({ [path.join(ACCOUNT_DIR, "person.json")]: "{" }),
    })
    expect(unreadable).toMatchObject({ ok: false, problem: { kind: "bad-account" } })
    const invalid = await connectTeamFiles(files("--account", " x "), {
      env,
      home: HOME,
      readFile: () => null,
    })
    expect(invalid).toMatchObject({ ok: false, problem: { kind: "bad-account" } })
  })
})
