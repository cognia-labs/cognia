/** @jest-environment jsdom */
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import type { AppSettings } from "@cognia/agent-config-types"

const settingsState: { current: Partial<AppSettings> } = { current: {} }
jest.mock("@/lib/db/settings", () => ({
  getSettings: async () => settingsState.current,
  saveSettings: async (
    input: Partial<AppSettings> | ((current: AppSettings) => Partial<AppSettings>)
  ) => {
    const patch = typeof input === "function" ? input(settingsState.current as AppSettings) : input
    settingsState.current = { ...settingsState.current, ...patch }
    return settingsState.current
  },
}))
jest.mock("@cognia/logging", () => {
  const stub = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }
  return {
    ...jest.requireActual("@cognia/logging"),
    loggers: { ...jest.requireActual("@cognia/logging").loggers, export: stub, scheduler: stub },
    createLogger: () => stub,
  }
})

import { __setBackupDestinationSecretStoreForTesting, setGithubBackupToken } from "./config"
import {
  fetchGithubRepoInfo,
  uploadSnapshotToGithub,
  verifyGithubBackupDestination,
} from "./github"
import type { BackupHttpFn, BackupHttpRequest } from "./http"

class MemoryStore {
  data = new Map<string, string>()
  async save(k: string, v: string) {
    this.data.set(k, v)
  }
  async load(k: string) {
    return this.data.get(k) ?? null
  }
  async delete(k: string) {
    this.data.delete(k)
  }
}

const OWNED = `-owner-${"a".repeat(64)}.enc.cbk`
const meta = {
  filename: `cognia-backup-2026-08-16T02-00-00-000Z${OWNED}`,
  exportedAt: "2026-08-16T02:00:00.000Z",
  sizeBytes: 3,
}
const config = {
  owner: "octo",
  repo: "vault",
  repoFullName: "octo/vault",
  path: "cognia-backups",
  credential: { kind: "keyring" as const },
}

/** Scripted GitHub API: records every request and answers by (method, path). */
function makeGithub(
  options: { isPrivate?: boolean; existingLatestSha?: string; entries?: unknown[] } = {}
) {
  const calls: BackupHttpRequest[] = []
  const http: BackupHttpFn = async (request) => {
    calls.push(request)
    const url = new URL(request.url)
    if (request.method === "GET" && url.pathname === "/repos/octo/vault") {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          private: options.isPrivate ?? true,
          default_branch: "main",
          full_name: "octo/vault",
        }),
      }
    }
    if (
      request.method === "GET" &&
      url.pathname === "/repos/octo/vault/contents/cognia-backups/latest.enc.cbk"
    ) {
      return options.existingLatestSha
        ? { status: 200, headers: {}, body: JSON.stringify({ sha: options.existingLatestSha }) }
        : { status: 404, headers: {}, body: "{}" }
    }
    if (request.method === "GET" && url.pathname === "/repos/octo/vault/contents/cognia-backups") {
      return { status: 200, headers: {}, body: JSON.stringify(options.entries ?? []) }
    }
    if (request.method === "GET" && url.pathname.startsWith("/repos/octo/vault/contents/")) {
      return { status: 404, headers: {}, body: "{}" }
    }
    if (request.method === "PUT") {
      return { status: 201, headers: {}, body: JSON.stringify({ commit: { sha: "c0ffee" } }) }
    }
    if (request.method === "DELETE") {
      return { status: 200, headers: {}, body: "{}" }
    }
    return { status: 500, headers: {}, body: "unexpected" }
  }
  return { http, calls }
}

beforeEach(() => {
  __setBackupDestinationSecretStoreForTesting(new MemoryStore())
  settingsState.current = {
    backupAutoSchedule: { enabled: false, intervalDays: 7, retainCount: 2 },
    backupDestinations: { github: { enabled: true, repo: "octo/vault" } },
  }
})
afterAll(() => __setBackupDestinationSecretStoreForTesting(null))

describe("uploadSnapshotToGithub", () => {
  it("sends no snapshot after ownership changes during a preceding request", async () => {
    let current = true
    const http = jest.fn(async () => {
      current = false
      return { status: 200, headers: {}, body: "{}" }
    })
    await expect(
      uploadSnapshotToGithub("encrypted", meta, {
        config,
        token: "t",
        http,
        assertActive: () => {
          if (!current) throw new Error("owner changed")
        },
      })
    ).rejects.toThrow("owner changed")
    expect(http).toHaveBeenCalledTimes(1)
  })
  it("refuses when not configured or without a token", async () => {
    settingsState.current = { backupDestinations: {} }
    expect(
      await uploadSnapshotToGithub("b", meta, {
        credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
        http: makeGithub().http,
      })
    ).toMatchObject({
      ok: false,
      code: "not-configured",
    })
    settingsState.current = {
      backupDestinations: { github: { enabled: true, repo: "octo/vault" } },
    }
    expect(
      await uploadSnapshotToGithub("b", meta, {
        credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
        http: makeGithub().http,
      })
    ).toMatchObject({
      ok: false,
      code: "no-token",
    })
  })

  it("refuses public repositories before writing anything", async () => {
    const gh = makeGithub({ isPrivate: false })
    const result = await uploadSnapshotToGithub("b", meta, { http: gh.http, token: "t", config })
    expect(result).toMatchObject({ ok: false, code: "public-repo" })
    expect(gh.calls.filter((c) => c.method === "PUT")).toHaveLength(0)
  })

  it("commits the snapshot + latest pointer, prunes its own beyond retainCount, stamps lastSyncAt", async () => {
    const gh = makeGithub({
      existingLatestSha: "old-sha",
      entries: [
        {
          type: "file",
          name: `cognia-backup-2026-08-10T00-00-00-000Z${OWNED}`,
          path: "cognia-backups/a",
          sha: "1",
        },
        {
          type: "file",
          name: `cognia-backup-2026-08-12T00-00-00-000Z${OWNED}`,
          path: "cognia-backups/b",
          sha: "2",
        },
        {
          type: "file",
          name: meta.filename,
          path: "cognia-backups/c",
          sha: "3",
        },
        { type: "file", name: "latest.enc.cbk", path: "cognia-backups/latest.enc.cbk", sha: "4" },
        {
          type: "file",
          name: `cognia-backup-2026-08-01T00-00-00-000Z${OWNED.replace(/a{64}/, "b".repeat(64))}`,
          path: "cognia-backups/other-device",
          sha: "5",
        },
        {
          type: "file",
          name: "cognia-backup-user-kept.enc.cbk",
          path: "cognia-backups/kept",
          sha: "6",
        },
        {
          type: "dir",
          name: `cognia-backup-2026-08-02T00-00-00-000Z${OWNED}`,
          path: "x",
          sha: "7",
        },
      ],
    })
    const result = await uploadSnapshotToGithub("body", meta, {
      http: gh.http,
      token: "t",
      config,
      now: () => Date.UTC(2026, 7, 16, 2, 0, 5),
    })
    expect(result).toEqual({
      ok: true,
      remotePath: `octo/vault:cognia-backups/${meta.filename}`,
      commitSha: "c0ffee",
    })
    const puts = gh.calls.filter((c) => c.method === "PUT")
    expect(puts.map((c) => new URL(c.url).pathname)).toEqual([
      `/repos/octo/vault/contents/cognia-backups/${meta.filename}`,
      "/repos/octo/vault/contents/cognia-backups/latest.enc.cbk",
    ])
    const latestBody = JSON.parse(puts[1].body ?? "{}")
    expect(latestBody).toMatchObject({ sha: "old-sha", branch: "main" })
    expect(Buffer.from(latestBody.content, "base64").toString("utf8")).toBe("body")
    // retainCount 2 → the oldest of the three this device wrote is pruned.
    const deletes = gh.calls.filter((c) => c.method === "DELETE")
    expect(deletes.map((c) => new URL(c.url).pathname)).toEqual([
      "/repos/octo/vault/contents/cognia-backups/a",
    ])
    expect(settingsState.current.backupDestinations?.github?.lastSyncAt).toBe(
      "2026-08-16T02:00:05.000Z"
    )
    expect(settingsState.current.backupDestinations?.github?.lastVerifiedVisibility).toBe("private")
  })

  it("marks a GitHub PUT without acknowledgement as uncertain", async () => {
    const github = makeGithub()
    const http: BackupHttpFn = async (request) => {
      if (request.method === "PUT") throw new Error("acknowledgement lost")
      return github.http(request)
    }
    await expect(
      uploadSnapshotToGithub("b", meta, { http, token: "t", config })
    ).resolves.toMatchObject({
      ok: false,
      uploadUncertain: true,
      error: "acknowledgement lost",
    })
  })

  it("surfaces API failures with the GitHub message", async () => {
    const http: BackupHttpFn = async (request) =>
      request.method === "GET" && new URL(request.url).pathname === "/repos/octo/vault"
        ? {
            status: 200,
            headers: {},
            body: JSON.stringify({ private: true, default_branch: "main" }),
          }
        : { status: 422, headers: {}, body: JSON.stringify({ message: "Invalid request" }) }
    expect(await uploadSnapshotToGithub("b", meta, { http, token: "t", config })).toEqual({
      ok: false,
      code: "http",
      error: "Invalid request",
    })
    const failingRepo: BackupHttpFn = async () => ({
      status: 404,
      headers: {},
      body: JSON.stringify({ message: "Not Found" }),
    })
    expect(
      await uploadSnapshotToGithub("b", meta, { http: failingRepo, token: "t", config })
    ).toEqual({
      ok: false,
      code: "http",
      error: "Not Found",
    })
    const throwing: BackupHttpFn = async () => {
      throw new Error("offline")
    }
    expect(await uploadSnapshotToGithub("b", meta, { http: throwing, token: "t", config })).toEqual(
      {
        ok: false,
        code: "http",
        error: "offline",
      }
    )
  })

  it("verifyGithubBackupDestination records visibility and rejects public repos", async () => {
    expect(await verifyGithubBackupDestination({ http: makeGithub().http, token: "t" })).toEqual({
      ok: true,
      defaultBranch: "main",
    })
    expect(settingsState.current.backupDestinations?.github?.lastVerifiedVisibility).toBe("private")
    expect(
      await verifyGithubBackupDestination({
        http: makeGithub({ isPrivate: false }).http,
        token: "t",
      })
    ).toMatchObject({ ok: false, code: "public-repo" })
    expect(settingsState.current.backupDestinations?.github?.lastVerifiedVisibility).toBe("public")
    expect(
      await verifyGithubBackupDestination({
        credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
        http: makeGithub().http,
      })
    ).toMatchObject({
      code: "no-token",
    })
    settingsState.current = { backupDestinations: {} }
    expect(
      await verifyGithubBackupDestination({
        credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
        http: makeGithub().http,
      })
    ).toMatchObject({
      code: "not-configured",
    })
  })

  it("fetchGithubRepoInfo maps unexpected bodies", async () => {
    const weird: BackupHttpFn = async () => ({
      status: 200,
      headers: {},
      body: JSON.stringify({ nope: 1 }),
    })
    expect(await fetchGithubRepoInfo(config, "t", weird)).toMatchObject({
      ok: false,
      error: /Unexpected/,
    })
    const plain: BackupHttpFn = async () => ({ status: 503, headers: {}, body: "" })
    expect(await fetchGithubRepoInfo(config, "t", plain)).toMatchObject({ ok: false, status: 503 })
  })
})

it("keeps stored backup PATs out of unproven verification/upload and admits the Host UI", async () => {
  await setGithubBackupToken("private-pat")
  const api = makeGithub()
  await expect(verifyGithubBackupDestination({ config, http: api.http })).rejects.toMatchObject({
    name: "PersonalCredentialRefusedError",
  })
  await expect(
    uploadSnapshotToGithub("ciphertext", meta, { config, http: api.http })
  ).rejects.toMatchObject({ name: "PersonalCredentialRefusedError" })
  expect(api.calls).toHaveLength(0)
  const credentialContext = { localAuthorization: LOCAL_PERSON_RUN } as const
  await expect(
    verifyGithubBackupDestination({ config, http: api.http, credentialContext })
  ).resolves.toMatchObject({ ok: true })
  await expect(
    uploadSnapshotToGithub("ciphertext", meta, { config, http: api.http, credentialContext })
  ).resolves.toMatchObject({ ok: true })
})

it("S2 rechecks the exact producer before backup HTTP", async () => {
  const api = makeGithub()
  const result = await uploadSnapshotToGithub("ciphertext", meta, {
    config,
    token: "token",
    http: api.http,
    credentialContext: { personalEgressBlocked: true },
  })
  expect(result.ok).toBe(false)
  expect(api.calls).toHaveLength(0)
})

it("keeps GitHub snapshots when the interval is withdrawn while listing", async () => {
  const github = makeGithub({
    entries: ["01", "02"].map((day) => ({
      type: "file",
      name: `cognia-backup-2026-08-${day}T00-00-00-000Z${OWNED}`,
      path: `cognia-backups/${day}`,
      sha: day,
    })),
  })
  let enabled = true
  const result = await uploadSnapshotToGithub("body", meta, {
    config,
    token: "t",
    http: async (request) => {
      if (request.method === "GET" && new URL(request.url).pathname.endsWith("/cognia-backups"))
        enabled = false
      return github.http(request)
    },
    intervalPermit: () => enabled,
  })
  expect(result.ok).toBe(true)
  expect(enabled).toBe(false)
  expect(github.calls.some((call) => call.method === "DELETE")).toBe(false)
})

it.each(["snapshot", "pointer", "receipt"])(
  "binds the GitHub interval target through %s",
  async (phase) => {
    const github = makeGithub()
    const replacement = { enabled: true, repo: "octo/replacement" }
    const result = await uploadSnapshotToGithub("body", meta, {
      token: "t",
      http: async (request) => {
        const path = new URL(request.url).pathname
        if (
          request.method === "GET" &&
          path.endsWith(
            phase === "pointer"
              ? "latest.enc.cbk"
              : phase === "receipt"
                ? "/cognia-backups"
                : meta.filename
          )
        )
          settingsState.current.backupDestinations = { github: replacement }
        return github.http(request)
      },
      intervalPermit: (settings) =>
        settings.backupDestinations?.github?.repo === config.repoFullName,
    })
    expect(github.calls.filter((call) => call.method === "PUT")).toHaveLength(
      phase === "snapshot" ? 0 : phase === "pointer" ? 1 : 2
    )
    expect(settingsState.current.backupDestinations?.github).toEqual({
      enabled: true,
      repo: "octo/replacement",
    })
    expect(result.ok).toBe(phase === "receipt")
    if (phase === "pointer") expect(result).toMatchObject({ uploadUncertain: true })
    else expect(result).not.toHaveProperty("uploadUncertain")
  }
)

it("T038 preserves GitHub snapshots if retention increases while admitting the deletion", async () => {
  const github = makeGithub({
    entries: ["01", "02"].map((day) => ({
      type: "file",
      name: "cognia-backup-2026-08-" + day + "T00-00-00-000Z" + OWNED,
      path: "cognia-backups/" + day,
      sha: day,
    })),
  })
  let listing = false
  let afterListing = 0
  const result = await uploadSnapshotToGithub("body", meta, {
    config,
    token: "t",
    http: async (request) => {
      if (request.method === "GET" && new URL(request.url).pathname.endsWith("/cognia-backups"))
        listing = true
      return github.http(request)
    },
    assertActive: () => {
      if (listing && ++afterListing === 2)
        settingsState.current.backupAutoSchedule!.retainCount = 10
    },
    intervalPermit: () => true,
  })
  expect(result.ok).toBe(true)
  expect(settingsState.current.backupAutoSchedule?.retainCount).toBe(10)
  expect(github.calls.some((request) => request.method === "DELETE")).toBe(false)
})
