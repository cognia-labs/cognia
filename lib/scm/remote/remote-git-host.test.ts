/**
 * The remote host against real Git: a temporary repository stands in for the
 * folder on the SSH host, and the channel runs Git there the way the SSH
 * workspace channel does (hooks off, the Host's identity fallback).
 */

import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { isSensitiveResourcePath } from "@/lib/task-workspace/run-changes"

import type { AgentChangeset, ChangesetReview } from "../types"
import {
  REMOTE_UNSUPPORTED_OPERATIONS,
  RemoteScmError,
  applyNumstat,
  createRemoteGitScmHost,
  parseCatFileBatch,
  parseNameStatus,
  sensitiveStatusFiles,
  type RemoteCaptureWorkspace,
  type RemoteGitChannel,
  type RemoteGitRunOptions,
} from "./remote-git-host"

jest.setTimeout(120_000)

const IDENTITY = {
  GIT_AUTHOR_NAME: "Cognia Agent",
  GIT_AUTHOR_EMAIL: "agent@cognia.invalid",
  GIT_COMMITTER_NAME: "Cognia Agent",
  GIT_COMMITTER_EMAIL: "agent@cognia.invalid",
}

function sh(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    env: { ...process.env, ...IDENTITY, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    encoding: "utf8",
  }).trim()
}

/** A channel over local Git: what the SSH exec would run, minus the network. */
function localChannel(
  root: string,
  intercept?: (args: readonly string[], options: RemoteGitRunOptions) => void
): RemoteGitChannel & { calls: string[][] } {
  const calls: string[][] = []
  return {
    remoteRoot: root,
    calls,
    async git(args, options = {}) {
      calls.push([...args])
      intercept?.(args, options)
      const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
        cwd: options.cwd ?? root,
        input: options.stdin,
        env: {
          ...process.env,
          ...IDENTITY,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_OPTIONAL_LOCKS: "0",
          ...(options.env ?? {}),
        },
        encoding: "utf8",
      })
      const exitCode = result.status ?? -1
      if (!(options.okExitCodes ?? [0]).includes(exitCode)) {
        throw new Error(`git ${args.join(" ")} exited ${exitCode}: ${result.stderr}`)
      }
      return { exitCode, stdout: result.stdout, stderr: result.stderr }
    },
  }
}

let root: string
let worktrees: Map<string, RemoteCaptureWorkspace>

function addWorktree(name: string, from = "main"): string {
  const path = `${root}/.git/cognia-worktrees/run1/${name}`
  sh(root, ["worktree", "add", "-q", "-b", `cognia/squad/run1/${name}`, path, from])
  worktrees.set(name, {
    workspaceId: name,
    executionRoot: path,
    defaultTargetRef: "refs/heads/main",
    runId: "run1",
    taskId: `task-${name}`,
    sessionId: "session-1",
    agentId: `agent-${name}`,
    agentKind: "agent-team",
    ownerRef: "run1",
  })
  return path
}

function host(
  channel: RemoteGitChannel = localChannel(root),
  ownerId: string | null = "desktop",
  now: () => number = Date.now
) {
  let next = 0
  return createRemoteGitScmHost(channel, {
    workspace: (id) => worktrees.get(id) ?? null,
    isSensitivePath: isSensitiveResourcePath,
    ownerId: async () => ownerId,
    now,
    newId: () => `id-${++next}`,
  })
}

function writeHolder(id: string, ownerId: string, heartbeatAt: number) {
  const ref = `refs/cognia/holders/integration/${id}`
  const oid = execFileSync("git", ["hash-object", "-w", "--stdin"], {
    cwd: root,
    input: JSON.stringify({ ownerId, holderId: "previous-process", heartbeatAt }),
    encoding: "utf8",
  }).trim()
  sh(root, ["update-ref", ref, oid])
}

function approve(changeset: AgentChangeset): ChangesetReview {
  return {
    headSha: changeset.headSha,
    verdict: "approve",
    reviewer: "deterministic",
    riskTier: "low",
    reasons: [],
    findings: [],
    requiresHumanApproval: false,
    recordedAt: 1,
  }
}

async function readyAndApproved(scm: ReturnType<typeof host>, changeset: AgentChangeset) {
  await scm.markChangesetReady(changeset.changesetId)
  return scm.recordChangesetReview(changeset.changesetId, approve(changeset))
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "cognia-remote-scm-")))
  worktrees = new Map()
  sh(root, ["init", "-q", "-b", "main"])
  writeFileSync(join(root, "a.txt"), "one\ntwo\nthree\n")
  writeFileSync(join(root, ".gitignore"), ".env\n")
  sh(root, ["add", "-A"])
  sh(root, ["commit", "-q", "-m", "base"])
  sh(root, ["branch", "integrated"])
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe("record parsing", () => {
  it("reads a cat-file batch by bytes, including non-ASCII and missing entries", () => {
    const body = '{"title":"héllo\\n"}'
    const size = new TextEncoder().encode(body).length
    expect(
      parseCatFileBatch(`abc blob ${size}\n${body}\nrefs/x missing\n`, ["refs/a", "refs/x"])
    ).toEqual([
      { name: "refs/a", oid: "abc", type: "blob", content: body },
      { name: "refs/x", oid: null, type: null, content: "" },
    ])
    expect(() => parseCatFileBatch("abc blob nope\n", ["refs/a"])).toThrow("header")
  })

  it("parses name-status, numstat and sensitive status entries", () => {
    const files = parseNameStatus(
      "M\u0000a.txt\u0000R100\u0000old.txt\u0000new.txt\u0000A\u0000b.bin\u0000"
    )
    applyNumstat(files, "1\t2\ta.txt\u00000\t0\t\u0000old.txt\u0000new.txt\u0000-\t-\tb.bin\u0000")
    expect([...files.values()]).toEqual([
      expect.objectContaining({ path: "a.txt", status: "modified", insertions: 1, deletions: 2 }),
      expect.objectContaining({
        path: "new.txt",
        oldPath: "old.txt",
        status: "renamed",
        insertions: 0,
      }),
      expect.objectContaining({ path: "b.bin", status: "added", binary: true, insertions: null }),
    ])
    expect(
      sensitiveStatusFiles(
        "?? .env\u0000 M src/a.ts\u0000!! keys/id_rsa\u0000",
        isSensitiveResourcePath
      )
    ).toEqual([
      expect.objectContaining({ path: ".env", status: "added", sensitive: true, excluded: true }),
      expect.objectContaining({ path: "keys/id_rsa", status: "added", excluded: true }),
    ])
  })
})

describe("createRemoteGitScmHost against real Git", () => {
  it("captures member worktrees, reviews, integrates into the run's branch and publishes by CAS", async () => {
    const one = addWorktree("t1")
    writeFileSync(join(one, "a.txt"), "one\ntwo\nthree\nfour\n")
    writeFileSync(join(one, "b.txt"), "new\n")
    writeFileSync(join(one, ".env"), "SECRET=1\n")
    const two = addWorktree("t2")
    writeFileSync(join(two, "c.txt"), "c\n")
    sh(two, ["add", "-A"])
    sh(two, ["commit", "-q", "-m", "member turn"])

    const scm = host()
    const first = await scm.captureChangeset({
      workspaceId: "t1",
      targetRef: "integrated",
      title: "t1: task",
    })
    expect(first).toMatchObject({
      changesetId: "id-1",
      state: "draft",
      targetRef: "refs/heads/integrated",
      repoCommonDir: `${root}/.git`,
      sourceRoot: root,
      ownerRef: "run1",
      changeRef: "refs/cognia/changesets/id-1",
      version: 1,
    })
    expect(first.files.map((file) => [file.path, file.status, file.excluded])).toEqual([
      [".env", "added", true],
      ["a.txt", "modified", false],
      ["b.txt", "added", false],
    ])
    expect(sh(root, ["rev-parse", "refs/cognia/changesets/id-1"])).toBe(first.headSha)
    expect(sh(root, ["show", `${first.headSha}:b.txt`])).toBe("new")
    expect(sh(root, ["ls-tree", "--name-only", first.headSha])).not.toContain(".env")
    expect(sh(root, ["log", "-1", "--format=%B", first.headSha])).toContain(
      "Cognia-Agent: agent-t1"
    )

    const second = await scm.captureChangeset({
      workspaceId: "t2",
      targetRef: "integrated",
      title: "t2: task",
      dependsOn: [first.changesetId],
    })
    expect(second.files.map((file) => file.path)).toEqual(["c.txt"])

    expect(await scm.changesetEligibility(first.changesetId)).toEqual({
      eligible: false,
      gaps: [{ kind: "missingReview" }],
    })
    await readyAndApproved(scm, first)
    await readyAndApproved(scm, second)
    expect((await scm.changesetEligibility(first.changesetId)).eligible).toBe(true)

    const analysis = await scm.analyzeIntegration(
      [second.changesetId, first.changesetId],
      "integrated"
    )
    expect(analysis).toMatchObject({
      order: [first.changesetId, second.changesetId],
      cycles: [],
      prediction: "overlapOnly",
      overlaps: [],
    })

    const prepared = await scm.prepareIntegration({
      changesetIds: analysis.order,
      targetRef: "integrated",
      strategy: "merge",
      onConflict: "skip",
    })
    expect(prepared.state).toBe("prepared")
    expect(prepared.items.map((item) => item.outcome)).toEqual(["merged", "merged"])
    expect(existsSync(prepared.worktreePath!)).toBe(true)
    expect((await scm.getChangeset(first.changesetId))?.state).toBe("integrating")

    await expect(
      scm.publishIntegration(prepared.integrationId, "deadbeef", [])
    ).rejects.toMatchObject({ code: "stale_candidate" })
    const published = await scm.publishIntegration(
      prepared.integrationId,
      prepared.candidateSha!,
      []
    )
    expect(published).toMatchObject({ state: "published", resultSha: prepared.candidateSha })
    expect(sh(root, ["rev-parse", "refs/heads/integrated"])).toBe(prepared.candidateSha)
    expect(sh(root, ["show", "integrated:c.txt"])).toBe("c")
    expect(existsSync(prepared.worktreePath!)).toBe(false)
    expect(await scm.getChangeset(first.changesetId)).toMatchObject({
      state: "merged",
      mergedSha: prepared.candidateSha,
    })
    expect(
      (await scm.listIntegrations({ states: ["published"] })).map((run) => run.integrationId)
    ).toEqual([prepared.integrationId])
    expect((await scm.listChangesets({ ownerRef: "run1" })).length).toBe(2)
    // The person's own checkout stayed where it was.
    expect(sh(root, ["status", "--porcelain"])).toBe("")
    expect(sh(root, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main")
  })

  it("refuses to move a checked-out target that has changes, and fast-forwards a clean one", async () => {
    const one = addWorktree("t1")
    writeFileSync(join(one, "d.txt"), "d\n")
    const scm = host()
    const changeset = await readyAndApproved(
      scm,
      await scm.captureChangeset({ workspaceId: "t1", title: "t1" })
    )
    const prepared = await scm.prepareIntegration({
      changesetIds: [changeset.changesetId],
      targetRef: "main",
      strategy: "merge",
      onConflict: "skip",
    })
    writeFileSync(join(root, "a.txt"), "dirty\n")
    await expect(
      scm.publishIntegration(prepared.integrationId, prepared.candidateSha!, [])
    ).rejects.toMatchObject({ code: "target_checked_out_dirty" })
    sh(root, ["checkout", "-q", "--", "a.txt"])
    await scm.publishIntegration(prepared.integrationId, prepared.candidateSha!, [])
    expect(sh(root, ["rev-parse", "HEAD"])).toBe(prepared.candidateSha)
    expect(sh(root, ["show", "HEAD:d.txt"])).toBe("d")
    expect(sh(root, ["status", "--porcelain"])).toBe("")
  })

  it("marks a run stale when the target moved, then rebuilds on the new tip", async () => {
    const one = addWorktree("t1")
    writeFileSync(join(one, "e.txt"), "e\n")
    const scm = host()
    const changeset = await readyAndApproved(
      scm,
      await scm.captureChangeset({ workspaceId: "t1", targetRef: "integrated", title: "t1" })
    )
    const prepared = await scm.prepareIntegration({
      changesetIds: [changeset.changesetId],
      targetRef: "integrated",
      strategy: "rebase",
      onConflict: "skip",
    })
    const other = addWorktree("other")
    writeFileSync(join(other, "z.txt"), "z\n")
    sh(other, ["add", "-A"])
    sh(other, ["commit", "-q", "-m", "elsewhere"])
    sh(root, ["update-ref", "refs/heads/integrated", sh(other, ["rev-parse", "HEAD"])])
    await expect(
      scm.publishIntegration(prepared.integrationId, prepared.candidateSha!, [])
    ).rejects.toMatchObject({ code: "target_moved", retryable: true })
    expect((await scm.getIntegration(prepared.integrationId))?.state).toBe("stale")
    expect((await scm.getChangeset(changeset.changesetId))?.state).toBe("queued")
    const rebuilt = await scm.rebuildIntegration(prepared.integrationId)
    expect(rebuilt).toMatchObject({ state: "prepared", attempt: 2 })
    await scm.publishIntegration(rebuilt.integrationId, rebuilt.candidateSha!, [])
    expect(sh(root, ["show", "integrated:z.txt"])).toBe("z")
    expect(sh(root, ["show", "integrated:e.txt"])).toBe("e")
  })

  it("records a conflicting changeset as conflicted and integrates the rest", async () => {
    const one = addWorktree("t1")
    writeFileSync(join(one, "a.txt"), "ONE\ntwo\nthree\n")
    const two = addWorktree("t2")
    writeFileSync(join(two, "a.txt"), "uno\ntwo\nthree\n")
    const scm = host()
    const a = await readyAndApproved(
      scm,
      await scm.captureChangeset({ workspaceId: "t1", targetRef: "integrated", title: "a" })
    )
    const b = await readyAndApproved(
      scm,
      await scm.captureChangeset({ workspaceId: "t2", targetRef: "integrated", title: "b" })
    )
    const analysis = await scm.analyzeIntegration([a.changesetId, b.changesetId], "integrated")
    expect(analysis.overlaps).toEqual([{ a: a.changesetId, b: b.changesetId, files: ["a.txt"] }])
    const run = await scm.prepareIntegration({
      changesetIds: analysis.order,
      targetRef: "integrated",
      strategy: "merge",
      onConflict: "skip",
    })
    expect(run.state).toBe("prepared")
    expect(run.items.map((item) => [item.outcome, item.conflictFiles])).toEqual([
      ["merged", []],
      ["conflicted", ["a.txt"]],
    ])
    expect((await scm.getChangeset(b.changesetId))?.state).toBe("conflicted")
    const aborted = await scm.abortIntegration(run.integrationId)
    expect(aborted.state).toBe("aborted")
    expect((await scm.getChangeset(a.changesetId))?.state).toBe("queued")
    expect(existsSync(run.worktreePath!)).toBe(false)
  })

  it("refuses captures the Host refuses", async () => {
    const scm = host()
    addWorktree("t1")
    await expect(scm.captureChangeset({ workspaceId: "t1", title: "none" })).rejects.toMatchObject({
      code: "nothing_to_capture",
    })
    await expect(scm.captureChangeset({ workspaceId: "nope", title: "x" })).rejects.toMatchObject({
      code: "invalid_workspace",
    })
    const leaky = addWorktree("t2")
    writeFileSync(join(leaky, "server.pem"), "key\n")
    sh(leaky, ["add", "-A"])
    sh(leaky, ["commit", "-q", "-m", "oops"])
    await expect(scm.captureChangeset({ workspaceId: "t2", title: "x" })).rejects.toMatchObject({
      code: "sensitive_history",
    })
    const detached = addWorktree("t3")
    writeFileSync(join(detached, "f.txt"), "f\n")
    worktrees.set("t3", { ...worktrees.get("t3")!, defaultTargetRef: null })
    await expect(scm.captureChangeset({ workspaceId: "t3", title: "x" })).rejects.toMatchObject({
      code: "target_required",
    })
    await expect(
      scm.captureChangeset({ workspaceId: "t3", title: "x", targetRef: "refs/tags/v1" })
    ).rejects.toMatchObject({ code: "invalid_target" })
  })

  it("re-captures a revised head and refuses a terminal one", async () => {
    const one = addWorktree("t1")
    writeFileSync(join(one, "g.txt"), "g\n")
    const scm = host()
    const first = await scm.captureChangeset({ workspaceId: "t1", title: "t1" })
    const same = await scm.captureChangeset({
      workspaceId: "t1",
      title: "t1",
      changesetId: first.changesetId,
    })
    expect(same).toEqual(first)
    writeFileSync(join(one, "g.txt"), "g2\n")
    const revised = await scm.captureChangeset({
      workspaceId: "t1",
      title: "t1 renamed",
      changesetId: first.changesetId,
    })
    expect(revised).toMatchObject({ version: 2, title: "t1 renamed", state: "draft" })
    expect(revised.headSha).not.toBe(first.headSha)
    expect(sh(root, ["rev-parse", revised.changeRef])).toBe(revised.headSha)
    const abandoned = await scm.abandonChangeset(first.changesetId)
    expect(abandoned.state).toBe("abandoned")
    expect(
      spawnSync("git", ["rev-parse", "-q", "--verify", revised.changeRef], { cwd: root }).status
    ).not.toBe(0)
    await expect(
      scm.captureChangeset({ workspaceId: "t1", title: "x", changesetId: first.changesetId })
    ).rejects.toMatchObject({ code: "changeset_state" })
    await expect(scm.markChangesetReady(first.changesetId)).rejects.toMatchObject({
      code: "illegal_transition",
    })
  })

  it("enforces head-bound reviews, checks and approvals", async () => {
    const one = addWorktree("t1")
    writeFileSync(join(one, "h.txt"), "h\n")
    const scm = host()
    const changeset = await scm.captureChangeset({ workspaceId: "t1", title: "t1" })
    await expect(
      scm.recordChangesetReview(changeset.changesetId, approve(changeset))
    ).rejects.toMatchObject({ code: "illegal_transition" })
    await scm.markChangesetReady(changeset.changesetId)
    await expect(
      scm.recordChangesetReview(changeset.changesetId, { ...approve(changeset), headSha: "old" })
    ).rejects.toMatchObject({ code: "stale_head" })
    const human = await scm.recordChangesetReview(changeset.changesetId, {
      ...approve(changeset),
      requiresHumanApproval: true,
    })
    expect(human.state).toBe("approved")
    expect((await scm.changesetEligibility(changeset.changesetId)).gaps).toEqual([
      { kind: "missingHumanApproval" },
    ])
    await expect(
      scm.approveChangeset(changeset.changesetId, changeset.headSha, " ")
    ).rejects.toMatchObject({ code: "invalid_input" })
    await scm.approveChangeset(changeset.changesetId, changeset.headSha, "user")
    const checked = await scm.recordChangesetCheck(changeset.changesetId, {
      headSha: changeset.headSha,
      profileId: "unit",
      outcome: "inconclusive",
      tier: null,
      reportDigest: null,
      logTail: "x".repeat(9000),
      ranAt: 1,
    })
    expect(checked.checks[0].logTail).toHaveLength(8000)
    expect((await scm.changesetEligibility(changeset.changesetId)).eligible).toBe(true)
  })

  it("retries a record write that lost a compare-and-swap", async () => {
    const one = addWorktree("t1")
    writeFileSync(join(one, "i.txt"), "i\n")
    let raced = false
    const channel = localChannel(root, (args) => {
      if (raced || args[0] !== "update-ref" || !args.includes("--stdin")) return
      const exists = spawnSync(
        "git",
        ["rev-parse", "-q", "--verify", "refs/cognia/records/changeset/id-1"],
        {
          cwd: root,
        }
      )
      if (exists.status !== 0) return
      const record = sh(root, ["cat-file", "-p", "refs/cognia/records/changeset/id-1"])
      if (!record.includes('"state":"draft"')) return
      raced = true
      // Someone else writes the same record between our read and our write.
      const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
        cwd: root,
        input: record.replace('"version":1', '"version":2'),
        encoding: "utf8",
      }).trim()
      sh(root, ["update-ref", "refs/cognia/records/changeset/id-1", blob])
    })
    const scm = host(channel)
    await scm.captureChangeset({ workspaceId: "t1", title: "t1" })
    const ready = await scm.markChangesetReady("id-1")
    expect(raced).toBe(true)
    expect(ready).toMatchObject({ state: "ready", version: 3 })
  })

  it("refuses every operation it does not offer with a typed code", async () => {
    const scm = host()
    for (const operation of REMOTE_UNSUPPORTED_OPERATIONS) {
      const call = scm[operation] as (...args: unknown[]) => Promise<unknown>
      const error = await call("x", "y", "z").catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(RemoteScmError)
      expect(error).toMatchObject({ code: "unsupported_on_remote" })
    }
    await expect(
      scm.prepareIntegration({
        changesetIds: ["x"],
        targetRef: "main",
        strategy: "merge",
        onConflict: "skip",
        provisioning: { cacheLinks: [] } as never,
      })
    ).rejects.toMatchObject({ code: "unsupported_on_remote" })
  })

  it("recovers runs a dropped connection left publishing or preparing", async () => {
    const one = addWorktree("t1")
    writeFileSync(join(one, "j.txt"), "j\n")
    const two = addWorktree("t2")
    writeFileSync(join(two, "k.txt"), "k\n")
    const scm = host()
    const a = await readyAndApproved(
      scm,
      await scm.captureChangeset({ workspaceId: "t1", targetRef: "integrated", title: "a" })
    )
    const run = await scm.prepareIntegration({
      changesetIds: [a.changesetId],
      targetRef: "integrated",
      strategy: "merge",
      onConflict: "skip",
    })
    // The ref moved, then the connection dropped before the records did.
    const stored = sh(root, [
      "cat-file",
      "-p",
      `refs/cognia/records/integration/${run.integrationId}`,
    ])
    const publishing = execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: root,
      input: stored.replace('"state":"prepared"', '"state":"publishing"'),
      encoding: "utf8",
    }).trim()
    sh(root, ["update-ref", `refs/cognia/records/integration/${run.integrationId}`, publishing])
    sh(root, ["update-ref", "refs/heads/integrated", run.candidateSha!])

    const b = await readyAndApproved(
      scm,
      await scm.captureChangeset({ workspaceId: "t2", targetRef: "integrated", title: "b" })
    )
    const second = await scm.prepareIntegration({
      changesetIds: [b.changesetId],
      targetRef: "integrated",
      strategy: "merge",
      onConflict: "skip",
    })
    const secondStored = sh(root, [
      "cat-file",
      "-p",
      `refs/cognia/records/integration/${second.integrationId}`,
    ])
    const preparing = execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: root,
      input: secondStored.replace('"state":"prepared"', '"state":"preparing"'),
      encoding: "utf8",
    }).trim()
    sh(root, ["update-ref", `refs/cognia/records/integration/${second.integrationId}`, preparing])

    // No owner, a foreign owner and a recent heartbeat are all inconclusive.
    await expect(scm.recoverIntegrations()).resolves.toEqual([])
    writeHolder(run.integrationId, "other", 1)
    writeHolder(second.integrationId, "desktop", Date.now())
    await expect(scm.recoverIntegrations()).resolves.toEqual([])
    expect(existsSync(second.worktreePath!)).toBe(true)

    writeHolder(run.integrationId, "desktop", 1)
    writeHolder(second.integrationId, "desktop", 1)
    await expect(host(localChannel(root), null).recoverIntegrations()).resolves.toEqual([])
    // A heartbeat arrives between the scan and the record transaction.
    const racing = host(
      localChannel(root, (args) => {
        if (args[0] === "for-each-ref" && args.includes("refs/cognia/records/integration/")) {
          writeHolder(run.integrationId, "desktop", Date.now())
          writeHolder(second.integrationId, "desktop", Date.now())
        }
      })
    )
    await expect(racing.recoverIntegrations()).resolves.toEqual([])
    expect(existsSync(second.worktreePath!)).toBe(true)
    expect((await scm.getChangeset(b.changesetId))?.state).toBe("integrating")

    writeHolder(run.integrationId, "desktop", 1)
    writeHolder(second.integrationId, "desktop", 1)
    const recovered = await host().recoverIntegrations()
    expect(recovered.map((entry) => [entry.integrationId, entry.state])).toEqual([
      [run.integrationId, "published"],
      [second.integrationId, "interrupted"],
    ])
    expect((await scm.getChangeset(a.changesetId))?.state).toBe("merged")
    expect((await scm.getChangeset(b.changesetId))?.state).toBe("queued")
    expect(existsSync(second.worktreePath!)).toBe(false)
  })

  it.each(["update", "verification", "offline"])(
    "resolves an ambiguous publish after a lost %s response",
    async (loss) => {
      const path = addWorktree("t1")
      writeFileSync(join(path, "publish.txt"), "published\n")
      const channel = localChannel(root)
      const scm = host(channel, "desktop", () => 1)
      const change = await readyAndApproved(
        scm,
        await scm.captureChangeset({ workspaceId: "t1", targetRef: "integrated", title: "a" })
      )
      const run = await scm.prepareIntegration({
        changesetIds: [change.changesetId],
        targetRef: "integrated",
        strategy: "merge",
        onConflict: "skip",
      })
      const git = channel.git
      let moved = false
      let verificationLost = false
      channel.git = async (args, options) => {
        const result = await git(args, options)
        if (args[0] === "update-ref" && args.includes("refs/heads/integrated")) {
          moved = true
          if (loss !== "verification") throw new Error("lost update response")
        } else if (
          moved &&
          args[0] === "rev-parse" &&
          args.includes("refs/heads/integrated^{commit}") &&
          (loss === "offline" || (loss === "verification" && !verificationLost))
        ) {
          verificationLost = true
          throw new Error("lost verification response")
        }
        return result
      }
      const publish = scm.publishIntegration(run.integrationId, run.candidateSha!, [])
      if (loss === "offline") {
        await expect(publish).rejects.toThrow("lost update response")
        expect((await scm.getIntegration(run.integrationId))?.state).toBe("publishing")
        expect(existsSync(run.worktreePath!)).toBe(true)
        await expect(host().recoverIntegrations()).resolves.toEqual([
          expect.objectContaining({ integrationId: run.integrationId, state: "published" }),
        ])
      } else {
        await expect(publish).resolves.toMatchObject({ state: "published" })
      }
      expect(sh(root, ["rev-parse", "integrated"])).toBe(run.candidateSha)
      expect((await scm.getChangeset(change.changesetId))?.state).toBe("merged")
      expect(existsSync(run.worktreePath!)).toBe(false)
    }
  )

  it("protects a paused publisher and recovers it after a failed final record write", async () => {
    const path = addWorktree("t1")
    writeFileSync(join(path, "hello.txt"), "hello\n")
    const channel = localChannel(root)
    const scm = host(channel, "desktop", () => 1)
    const change = await readyAndApproved(
      scm,
      await scm.captureChangeset({ workspaceId: "t1", targetRef: "integrated", title: "a" })
    )
    const run = await scm.prepareIntegration({
      changesetIds: [change.changesetId],
      targetRef: "integrated",
      strategy: "merge",
      onConflict: "skip",
    })
    const git = channel.git
    let moved = false
    channel.git = async (args, options) => {
      if (args[0] === "update-ref" && args.includes("refs/heads/integrated")) {
        await expect(host().recoverIntegrations()).resolves.toEqual([])
        expect(existsSync(run.worktreePath!)).toBe(true)
        moved = true
      } else if (moved && args[0] === "update-ref" && args.includes("--stdin")) {
        throw new Error("lost final record write")
      }
      return git(args, options)
    }
    await expect(scm.publishIntegration(run.integrationId, run.candidateSha!, [])).rejects.toThrow(
      "lost final record write"
    )
    expect(sh(root, ["rev-parse", "integrated"])).toBe(run.candidateSha)
    await expect(host().recoverIntegrations()).resolves.toEqual([
      expect.objectContaining({ integrationId: run.integrationId, state: "published" }),
    ])
    expect((await scm.getChangeset(change.changesetId))?.state).toBe("merged")
    expect(existsSync(run.worktreePath!)).toBe(false)
    expect(sh(root, ["for-each-ref", "refs/cognia/holders/integration/"])).toBe("")
  })
})
