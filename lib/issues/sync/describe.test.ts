import { GithubSignInNeededError, MissingGithubCredentialError } from "@/lib/issues/sync-runner"
import type { RunWorkspaceIssueSyncResult } from "./runner"
import type { IssueSyncBinding, ReconcileOutcome } from "./types"
import { summarizeSync, summarizeSyncParts, syncSummaryMessage } from "./describe"

const binding: IssueSyncBinding = {
  providerId: "github",
  projectId: "w1",
  issueProjectId: "p1",
  projectKey: "MERC",
  resource: { kind: "github-repo", repoFullName: "o/r", addedAt: 1 },
  key: "o/r",
}

function outcome(over: Partial<ReconcileOutcome> = {}): ReconcileOutcome {
  return {
    binding,
    status: "completed",
    pages: 1,
    tombstoned: 0,
    created: 0,
    updated: 0,
    pushed: 0,
    queued: 0,
    refused: 0,
    conflicts: 0,
    linked: 0,
    cycles: 0,
    notModified: false,
    truncated: false,
    ...over,
  }
}

function result(over: Partial<RunWorkspaceIssueSyncResult> = {}): RunWorkspaceIssueSyncResult {
  return {
    bindingCount: 1,
    mirror: { repoCount: 0, results: [], failures: [] },
    outcomes: [],
    failures: [],
    unowned: [],
    ...over,
  }
}

describe("summarizeSync", () => {
  it("names the four quiet outcomes", () => {
    expect(summarizeSync(result({ bindingCount: 0 }))).toEqual({ kind: "no-bindings" })
    expect(summarizeSync(result({ outcomes: [outcome()] }))).toEqual({ kind: "up-to-date" })
    expect(
      summarizeSync(
        result({
          mirror: {
            repoCount: 1,
            results: [],
            failures: [{ repoFullName: "o/r", error: new MissingGithubCredentialError("o/r") }],
          },
        })
      )
    ).toEqual({ kind: "no-credential" })
    expect(summarizeSync(result({ failures: [{ binding, error: new Error("boom") }] }))).toEqual({
      kind: "failed",
      names: ["o/r"],
      parts: [],
      scope: { completed: 0, total: 1, held: [], unowned: [] },
    })
  })

  it("asks for a new sign-in when a connected account was refused", () => {
    const failures = [
      { binding, error: new GithubSignInNeededError("o/r") },
      { binding, error: new MissingGithubCredentialError("o/s") },
    ]
    expect(summarizeSync(result({ failures }))).toEqual({ kind: "sign-in-again" })
    // Beside work that did finish, the failure still says what to do about it.
    expect(
      summarizeSync(result({ bindingCount: 3, outcomes: [outcome()], failures }))
    ).toMatchObject({ kind: "failed", credentialProblem: "sign-in-again" })
    // Another failure among them has another reason, so no single remedy is named.
    expect(
      summarizeSync(result({ failures: [...failures, { binding, error: new Error("boom") }] }))
    ).not.toHaveProperty("credentialProblem")
  })

  it("lists only the non-zero counts, in reading order", () => {
    const summary = summarizeSync(
      result({
        bindingCount: 3,
        outcomes: [
          outcome({ created: 2, conflicts: 1 }),
          outcome({ pushed: 3, queued: 1, refused: 2 }),
        ],
        mirror: {
          repoCount: 1,
          results: [
            {
              repoFullName: "o/m",
              status: "completed",
              written: 4,
              removed: 0,
              notModified: false,
              truncated: false,
            },
          ],
          failures: [],
        },
      })
    )
    expect(summary).toEqual({
      kind: "changed",
      parts: [
        { part: "imported", count: 2 },
        { part: "pushed", count: 3 },
        { part: "conflicts", count: 1 },
        { part: "queued", count: 1 },
        { part: "refused", count: 2 },
        { part: "written", count: 4 },
      ],
    })
    expect(summarizeSyncParts(result())).toEqual([])
  })
})

describe("syncSummaryMessage", () => {
  const t = (key: string, values?: Record<string, string | number>) =>
    values ? `${key}:${JSON.stringify(values)}` : key
  it("joins the parts with the locale's joiner and maps kinds to levels", () => {
    expect(
      syncSummaryMessage(
        {
          kind: "changed",
          parts: [
            { part: "imported", count: 2 },
            { part: "pushed", count: 1 },
          ],
        },
        t
      )
    ).toEqual({
      level: "success",
      message: 'sync.parts.imported:{"count":2}sync.joinersync.parts.pushed:{"count":1}',
    })
    expect(syncSummaryMessage({ kind: "up-to-date" }, t)).toEqual({
      level: "success",
      message: "sync.upToDate",
    })
    expect(syncSummaryMessage({ kind: "no-bindings" }, t)).toEqual({
      level: "info",
      message: "sync.noBindings",
    })
    expect(syncSummaryMessage({ kind: "no-credential" }, t)).toEqual({
      level: "error",
      message: "sync.noCredential",
    })
    expect(syncSummaryMessage({ kind: "sign-in-again" }, t)).toEqual({
      level: "error",
      message: "sync.signInAgain",
    })
    expect(
      syncSummaryMessage(
        {
          kind: "failed",
          names: ["a", "b"],
          parts: [],
          scope: { completed: 0, total: 2, held: [], unowned: [] },
        },
        t
      )
    ).toEqual({
      level: "error",
      message: 'sync.failedBindings:{"names":"a, b"}',
    })
  })
})

describe("a sync that did not finish", () => {
  const t = (key: string, values?: Record<string, string | number>) =>
    key === "sync.sentenceJoiner" ? " | " : values ? `${key}:${JSON.stringify(values)}` : key
  const say = (over: Partial<RunWorkspaceIssueSyncResult>) =>
    syncSummaryMessage(summarizeSync(result(over)), t)

  it.each([
    ["deferred-offline", "offline"],
    ["busy", "busy"],
    ["cancelled", "cancelled"],
  ] as const)("says %s, never up to date", (status, reason) => {
    expect(say({ outcomes: [outcome({ status })] })).toEqual({
      level: "info",
      message: `sync.held.${reason}:{"count":1}`,
    })
    const mirrored = {
      repoFullName: "o/m",
      status,
      written: 0,
      removed: 0,
      notModified: false,
      truncated: false,
    }
    expect(say({ mirror: { repoCount: 1, results: [mirrored], failures: [] } }).message).toBe(
      `sync.held.${reason}:{"count":1}`
    )
  })

  it("counts a binding that ended without an outcome, and one with more to read", () => {
    expect(say({ bindingCount: 1 }).message).toBe('sync.held.cancelled:{"count":1}')
    expect(say({ outcomes: [outcome({ truncated: true })] }).message).toBe(
      'sync.held.unfinished:{"count":1}'
    )
  })

  it("states how much of a mixed run was synced, and why the rest was not", () => {
    const changes = JSON.stringify('sync.parts.updated:{"count":1}')
    expect(
      say({ bindingCount: 2, outcomes: [outcome({ updated: 1 }), outcome({ status: "busy" })] })
    ).toEqual({
      level: "info",
      message: `sync.partialChanged:{"completed":1,"total":2,"changes":${changes}} | sync.held.busy:{"count":1}`,
    })
    expect(
      say({
        bindingCount: 2,
        outcomes: [outcome()],
        failures: [{ binding, error: new MissingGithubCredentialError("o/r") }],
      })
    ).toEqual({
      level: "error",
      message: 'sync.partial:{"completed":1,"total":2} | sync.noCredential',
    })
  })

  it("names the workspace that syncs a remote bound here too", () => {
    const unowned = {
      label: "o/r",
      issueProjectId: "p2",
      projectId: "w2",
      owner: { id: "p1", projectId: "w1", name: "Mercury" },
      workspaceName: "Home",
    }
    expect(say({ bindingCount: 0, unowned: [unowned] })).toEqual({
      level: "info",
      message: 'sync.ownedByWorkspace:{"name":"o/r","workspace":"Home","project":"Mercury"}',
    })
    expect(
      say({ bindingCount: 0, unowned: [{ ...unowned, workspaceName: undefined }] }).message
    ).toBe('sync.ownedByProject:{"name":"o/r","project":"Mercury"}')
  })
})
