/**
 * @jest-environment jsdom
 */
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { HOST_BACKGROUND } from "@/lib/plugin/core/invocation-identity"

const mockAfterCycleRead = jest.fn()
const mockAfterLabelRead = jest.fn()
jest.mock("@/lib/db/labels", () => {
  const actual = jest.requireActual("@/lib/db/labels")
  return {
    ...actual,
    listLabels: async (...args: unknown[]) => {
      const rows = await actual.listLabels(...args)
      await mockAfterLabelRead()
      return rows
    },
  }
})
jest.mock("@/lib/db/issue-cycles", () => {
  const actual = jest.requireActual("@/lib/db/issue-cycles")
  return {
    ...actual,
    listIssueCycles: async (...args: unknown[]) => {
      const rows = await actual.listIssueCycles(...args)
      mockAfterCycleRead()
      return rows
    },
  }
})

import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createIssueProject } from "@/lib/db/issue-projects"
import {
  createIssue,
  getIssue,
  getIssueByExternalKey,
  linkIssueExternal,
  linkIssueToGithub,
  setIssueAssignee,
  setIssueCycle,
  setIssueDueDate,
  updateIssue,
} from "@/lib/db/issues"
import { listIssueEvents, __resetIssueEventClockForTesting } from "@/lib/db/issue-events"
import { createIssueCycle, listIssueCycles } from "@/lib/db/issue-cycles"
import { listLabels } from "@/lib/db/labels"
import { getDb } from "@/lib/db/schema"
import { tombstoneAuthConnection, type AuthConnectionRow } from "@/lib/db/auth-connections"
import { captureIssueSyncSource } from "./kept-copy-source"
import { ExternalSyncRateLimited } from "@/lib/external-services/sync/types"
import { claimSyncLease } from "@/lib/db/sync-leases"
import { purgePluginExternalServices } from "@/lib/external-services/lifecycle"
import { createLarkTaskSyncProvider } from "./providers/lark-task"
import { createGithubSyncProvider, type GithubSyncProviderDeps } from "./providers/github"
import type { IssueActor, IssueProject } from "@cognia/plugin-contract/types/issues/index"
import type { AuthConnectionRef } from "@cognia/plugin-contract/types/plugin/plugin-auth"
import {
  issueSyncTarget,
  pushIdempotencyKey,
  reconcileBinding,
  tombstoneIssueSyncRefs,
  triageOnImport,
} from "./engine"
import { remoteAssigneeActor } from "./apply"
import {
  listWaitingRemoteChanges,
  listWorkspaceSyncConflicts,
  resolveSyncConflict,
} from "./conflicts"
import { lastLocalChangeAt } from "./field-clock"
import { pendingInboundOf } from "./ref-meta"
import {
  IssueSyncPushError,
  type IssueSyncBinding,
  type IssueSyncProvider,
  type PullResult,
  type PushOutcome,
  type RemoteIssue,
  type RemotePatch,
  type PullPage,
} from "./types"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(async () => {
  mockAfterCycleRead.mockReset()
  mockAfterLabelRead.mockReset()
  await dbFixture.restore()
  __resetIssueEventClockForTesting()
})
afterAll(dbFixture.dispose)

const HUMAN: IssueActor = { kind: "human" }

it("stops cycle/import writes when disposed during local reads after a pull", async () => {
  const controller = new AbortController()
  mockAfterCycleRead.mockImplementationOnce(() => controller.abort())
  const { provider } = fake({
    pull: {
      items: [remote()],
      notModified: false,
      cycles: [{ externalId: "cycle", kind: "cycle", name: "Remote cycle" }],
    },
  })
  await expect(
    reconcileBinding(binding(), provider, { signal: controller.signal })
  ).resolves.toMatchObject({ status: "cancelled" })
  expect(await getDb().issueCycles.count()).toBe(0)
  expect(await getDb().issues.count()).toBe(0)
})

let container: IssueProject
beforeEach(async () => {
  container = await createIssueProject({ projectId: "w1", name: "Mercury", key: "MERC" })
})

function binding(over: Partial<IssueSyncBinding> = {}): IssueSyncBinding {
  return {
    providerId: "fake",
    projectId: "w1",
    issueProjectId: container.id,
    projectKey: "MERC",
    resource: { kind: "github-repo", repoFullName: "o/r", addedAt: 1 },
    key: "o/r",
    ...over,
  }
}

it("refuses an engine write if the captured source disconnects during local field reads", async () => {
  const connection = {
    id: "engine-source",
    identityKey: "engine-person",
    providerId: "github",
    revision: 1,
    status: "connected",
  } as AuthConnectionRow
  await getDb().authConnections.put(connection)
  const b = binding()
  await getDb().issueProjects.update(container.id, { resources: [b.resource] })
  await captureIssueSyncSource(b, connection.id)
  const push = jest.fn(async () => ({ status: "applied" as const }))
  const provider: IssueSyncProvider = {
    id: "fake",
    label: "Fake",
    pullFields: ["title"],
    pushFields: ["title"],
    resolveBindings: () => [b],
    pull: async () => ({ items: [remote()], notModified: false }),
    push,
  }
  await reconcileBinding(b, provider)
  const issue = (await getDb().issues.toArray())[0]
  await updateIssue(issue.id, { title: "Local edit" }, HUMAN)
  mockAfterLabelRead.mockImplementationOnce(async () => {
    await getDb().authConnections.put(tombstoneAuthConnection(connection, "tombstoned"))
  })
  await reconcileBinding(b, provider)
  expect(push).not.toHaveBeenCalled()
  expect((await getIssue(issue.id))?.title).toBe("Local edit")
})

function remote(over: Partial<RemoteIssue> = {}): RemoteIssue {
  return {
    externalId: "o/r#1",
    url: "https://x/1",
    label: "o/r#1",
    title: "Remote title",
    description: "Remote body",
    status: "todo",
    assigneeLabel: "octocat",
    labels: ["bug"],
    cycleExternalId: null,
    remoteUpdatedAt: 1_000,
    ...over,
  }
}

interface FakeOptions {
  pull?: PullResult
  push?: (patch: RemotePatch) => PushOutcome
  pushFields?: IssueSyncProvider["pushFields"]
}

function fake(options: FakeOptions = {}) {
  const pushes: Array<{
    externalId: string
    patch: RemotePatch
    key: string
    editedBy?: "person" | "automation"
  }> = []
  const pulls: Array<{ since?: number; full?: boolean }> = []
  const provider: IssueSyncProvider = {
    id: "fake",
    label: "Fake",
    pullFields: ["title", "description", "status", "assignee", "labels", "dueDate", "cycle"],
    pushFields: options.pushFields ?? ["title", "description", "status", "labels", "dueDate"],
    resolveBindings: () => [],
    pull: async (_b, opts) => {
      pulls.push(opts)
      return options.pull ?? { items: [], notModified: true }
    },
    push: async (_b, ref, patch, _issue, context) => {
      pushes.push({
        externalId: ref.externalId,
        patch,
        key: context.idempotencyKey,
        ...(context.editedBy ? { editedBy: context.editedBy } : {}),
      })
      return options.push ? options.push(patch) : { status: "applied", remoteUpdatedAt: 5_000 }
    },
  }
  return { provider, pushes, pulls }
}

it("authoritative departures affect only the exact binding and emit one transition", async () => {
  const { provider } = fake({ pull: { items: [remote()], notModified: false } })
  await reconcileBinding(binding(), provider)
  const issue = (await getIssueByExternalKey("fake", "o/r#1"))!
  expect(await tombstoneIssueSyncRefs(binding({ key: "other/repo" }), ["o/r#1"])).toBe(0)
  expect(await tombstoneIssueSyncRefs(binding({ issueProjectId: "other" }), ["o/r#1"])).toBe(0)
  expect(await tombstoneIssueSyncRefs(binding(), ["o/r#1"], { now: () => 1234 })).toBe(1)
  expect(await tombstoneIssueSyncRefs(binding(), ["o/r#1"], { now: () => 5678 })).toBe(0)
  expect((await getIssue(issue.id))?.externalRefs?.[0].departedAt).toBe(1234)
  expect(
    (await listIssueEvents({ issueId: issue.id })).filter(
      (event) => event.kind === "external_departed"
    )
  ).toHaveLength(1)
})

it("a push finishing after an authoritative departure cannot erase its remote version", async () => {
  const { provider } = fake({ pull: { items: [remote()], notModified: false } })
  await reconcileBinding(binding(), provider, { now: () => 2000 })
  const issue = (await getIssueByExternalKey("fake", "o/r#1"))!
  await updateIssue(issue.id, { title: "Local edit" }, HUMAN)
  provider.pullPage = async () => ({ items: [], cursor: "1000" })
  let entered!: () => void
  let release!: () => void
  const pushing = new Promise<void>((resolve) => {
    entered = resolve
  })
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  provider.push = async () => {
    entered()
    await gate
    return { status: "applied", remoteUpdatedAt: 5000 }
  }
  const run = reconcileBinding(binding(), provider)
  await pushing
  try {
    await tombstoneIssueSyncRefs(binding(), ["o/r#1"], { departedRemoteAt: 3000, now: () => 4000 })
  } finally {
    release()
  }
  expect((await run).status).toBe("completed")
  expect((await getIssue(issue.id))?.externalRefs?.[0]).toMatchObject({
    departedAt: 4000,
    meta: { departedRemoteAt: 3000 },
  })
  provider.pullPage = async () => ({ items: [remote({ remoteUpdatedAt: 3000 })], cursor: "3000" })
  await reconcileBinding(binding(), provider)
  expect((await getIssue(issue.id))?.externalRefs?.[0].departedAt).toBe(4000)
  expect(
    (await listIssueEvents({ issueId: issue.id })).filter(
      (event) => event.kind === "external_returned"
    )
  ).toHaveLength(0)
})

describe("reconcileBinding: import", () => {
  it("creates a local issue per unknown remote item, with labels, assignee and the ref", async () => {
    const { provider } = fake({ pull: { items: [remote()], notModified: false } })
    const outcome = await reconcileBinding(binding(), provider, { now: () => 2_000 })
    expect(outcome).toMatchObject({ created: 1, updated: 0, pushed: 0, conflicts: 0 })

    const issue = (await getIssueByExternalKey("fake", "o/r#1"))!
    expect(issue).toMatchObject({
      title: "Remote title",
      description: "Remote body",
      status: "todo",
      issueProjectId: container.id,
      // Named by the provider, so it is neither "Me" nor a workspace member.
      assignee: { kind: "human", id: "fake:octocat", label: "octocat" },
      createdBy: { kind: "agent", id: "sync:fake" },
    })
    const labels = await listLabels("issue")
    expect(labels.some((row) => row.name === "bug")).toBe(true)
    expect(issue.labelIds).toHaveLength(1)
    expect(issue.externalRefs).toEqual([
      {
        provider: "fake",
        externalId: "o/r#1",
        url: "https://x/1",
        label: "o/r#1",
        syncedAt: 2_000,
        remoteUpdatedAt: 1_000,
        meta: { binding: "o/r", "observed:assignee": "octocat", "observed:cycle": "" },
      },
    ])
    expect((await getDb().externalSyncCursors.get(issueSyncTarget(binding()).key))?.cursor).toBe(
      "1000"
    )
  })

  it("is idempotent: a second pass with the same remote changes nothing", async () => {
    const { provider } = fake({ pull: { items: [remote()], notModified: false } })
    await reconcileBinding(binding(), provider, { now: () => 2_000 })
    const outcome = await reconcileBinding(binding(), provider, { now: () => 3_000 })
    expect(outcome).toMatchObject({ created: 0, updated: 0, pushed: 0, conflicts: 0 })
    expect((await getDb().issues.toArray()).length).toBe(1)
  })

  it("passes the watermark to the provider and skips it on a full pass", async () => {
    const { provider, pulls } = fake({ pull: { items: [remote()], notModified: false } })
    await reconcileBinding(binding(), provider)
    await reconcileBinding(binding(), provider)
    await reconcileBinding(binding(), provider, { full: true })
    expect(pulls[0]).toEqual({
      full: true,
      signal: expect.any(AbortSignal),
      credentialContext: HOST_BACKGROUND,
    })
    expect(pulls[1]).toEqual({
      since: 1_000,
      signal: expect.any(AbortSignal),
      credentialContext: HOST_BACKGROUND,
    })
    expect(pulls[2]).toEqual({
      full: true,
      signal: expect.any(AbortSignal),
      credentialContext: HOST_BACKGROUND,
    })
  })
})

describe("triage on import", () => {
  const triaging = () =>
    binding({
      resource: {
        kind: "github-repo",
        repoFullName: "o/r",
        addedAt: 1,
        sync: { mode: "import", triageNewIssues: true },
      },
    })

  it("files open, unassigned new items into triage when the binding opted in", async () => {
    const { provider } = fake({
      pull: {
        items: [
          remote({ externalId: "o/r#1", assigneeLabel: undefined }),
          remote({ externalId: "o/r#2" }),
          remote({ externalId: "o/r#3", assigneeLabel: undefined, status: "done" }),
        ],
        notModified: false,
      },
    })
    await reconcileBinding(triaging(), provider, { now: () => 2_000 })
    expect((await getIssueByExternalKey("fake", "o/r#1"))!.triage).toBe("pending")
    expect((await getIssueByExternalKey("fake", "o/r#2"))!.triage).toBeUndefined()
    expect((await getIssueByExternalKey("fake", "o/r#3"))!.triage).toBeUndefined()
  })

  it("leaves imports alone without the opt-in", () => {
    const open = { status: "todo" as const, assigneeLabel: undefined }
    expect(triageOnImport(triaging(), open)).toBe(true)
    expect(triageOnImport(binding(), open)).toBe(false)
    expect(
      triageOnImport(
        binding({ resource: { kind: "workspace-root", rootId: "r", addedAt: 1 } as never }),
        open
      )
    ).toBe(false)
  })
})

describe("pushIdempotencyKey", () => {
  const generation = {
    syncedAt: 2_000,
    changedAt: new Map([["title", 3_000] as const]),
    retry: 0,
  }

  it("is the same for the same edit, whatever the patch's key order", () => {
    const key = pushIdempotencyKey("i1", { title: "B", dueDate: 9 }, generation)
    expect(key).toMatch(/^issue-sync:i1:[0-9a-f]+$/)
    expect(pushIdempotencyKey("i1", { dueDate: 9, title: "B" }, generation)).toBe(key)
    // A clock entry for a field the patch does not carry is not part of it.
    expect(
      pushIdempotencyKey(
        "i1",
        { title: "B", dueDate: 9 },
        { ...generation, changedAt: new Map([...generation.changedAt, ["status", 4_000] as const]) }
      )
    ).toBe(key)
  })

  it("differs for a new edit carrying the same values, a new sync point or a retry", () => {
    const key = pushIdempotencyKey("i1", { title: "B" }, generation)
    expect(
      pushIdempotencyKey(
        "i1",
        { title: "B" },
        { ...generation, changedAt: new Map([["title", 5_000]]) }
      )
    ).not.toBe(key)
    expect(pushIdempotencyKey("i1", { title: "B" }, { ...generation, syncedAt: 4_000 })).not.toBe(
      key
    )
    expect(pushIdempotencyKey("i1", { title: "B" }, { ...generation, retry: 1 })).not.toBe(key)
    expect(pushIdempotencyKey("i1", { title: "C" }, generation)).not.toBe(key)
    expect(pushIdempotencyKey("i2", { title: "B" }, generation)).not.toBe(key)
  })
})

describe("reconcileBinding: field reconciliation", () => {
  async function importOne(): Promise<string> {
    const { provider } = fake({ pull: { items: [remote()], notModified: false } })
    await reconcileBinding(binding(), provider, { now: () => 2_000 })
    return (await getIssueByExternalKey("fake", "o/r#1"))!.id
  }

  it("applies a remote-only change and records synced_in", async () => {
    const id = await importOne()
    const { provider } = fake({
      pull: {
        items: [remote({ title: "Renamed remotely", remoteUpdatedAt: 3_000 })],
        notModified: false,
      },
    })
    // The ref is stamped no earlier than the newest event it examined, so a
    // fixed `now` must sit after the wall clock the events were written at.
    const T = Date.now() + 100_000
    const outcome = await reconcileBinding(binding(), provider, { now: () => T })
    expect(outcome).toMatchObject({ updated: 1, conflicts: 0, pushed: 0 })
    const issue = (await getIssue(id))!
    expect(issue.title).toBe("Renamed remotely")
    const kinds = (await listIssueEvents({ issueId: id })).map((e) => e.kind)
    expect(kinds).toContain("synced_in")
    expect(issue.externalRefs?.[0]).toMatchObject({ syncedAt: T, remoteUpdatedAt: 3_000 })
  })

  it("pushes a local-only change and advances the ref", async () => {
    const id = await importOne()
    await updateIssue(id, { title: "Renamed locally" }, HUMAN)
    await setIssueDueDate(id, 9_999, HUMAN)
    const { provider, pushes } = fake({ pull: { items: [remote()], notModified: false } })
    const T = Date.now() + 100_000
    const outcome = await reconcileBinding(binding(), provider, { now: () => T })
    expect(outcome).toMatchObject({ pushed: 1, conflicts: 0, updated: 0 })
    expect(pushes).toHaveLength(1)
    expect(pushes[0].patch).toEqual({ title: "Renamed locally", dueDate: 9_999 })
    expect(pushes[0].key).toBe(
      pushIdempotencyKey(id, pushes[0].patch, {
        syncedAt: 2_000,
        changedAt: lastLocalChangeAt(await listIssueEvents({ issueId: id }), 2_000),
        retry: 0,
      })
    )
    // A person made every edit it carries (ADR-0239).
    expect(pushes[0].editedBy).toBe("person")
    const issue = (await getIssue(id))!
    expect(issue.title).toBe("Renamed locally")
    expect(issue.externalRefs?.[0]).toMatchObject({ syncedAt: T, remoteUpdatedAt: 5_000 })
  })

  it("says an agent's edit was made by automation, even beside a person's (ADR-0239)", async () => {
    const id = await importOne()
    await updateIssue(id, { title: "Renamed by a person" }, HUMAN)
    await setIssueDueDate(id, 9_999, { kind: "agent", id: "agent-1" })
    const { provider, pushes } = fake({ pull: { items: [], notModified: true } })
    await reconcileBinding(binding(), provider, { now: () => Date.now() + 100_000 })
    expect(pushes[0].patch).toEqual({ title: "Renamed by a person", dueDate: 9_999 })
    expect(pushes[0].editedBy).toBe("automation")
  })

  it("hands a local assignee change to a provider that pushes assignees", async () => {
    const id = await importOne()
    await setIssueAssignee(id, remoteAssigneeActor("fake", "hubot"), HUMAN)
    const { provider, pushes } = fake({
      pull: { items: [], notModified: true },
      pushFields: ["title", "assignee"],
    })
    await reconcileBinding(binding(), provider, { now: () => Date.now() + 100_000 })
    expect(pushes[0].patch).toEqual({ assignee: "hubot" })
  })

  it("hands an unassignment to the provider as null", async () => {
    const id = await importOne()
    await setIssueAssignee(id, null, HUMAN)
    const { provider, pushes } = fake({
      pull: { items: [], notModified: true },
      pushFields: ["assignee"],
    })
    await reconcileBinding(binding(), provider, { now: () => Date.now() + 100_000 })
    expect(pushes[0].patch).toEqual({ assignee: null })
  })

  it("pushes local edits on rows an incremental pull did not mention", async () => {
    const id = await importOne()
    await updateIssue(id, { title: "Edited while remote was quiet" }, HUMAN)
    const { provider, pushes } = fake({ pull: { items: [], notModified: true } })
    const outcome = await reconcileBinding(binding(), provider, { now: () => 6_000 })
    expect(outcome.pushed).toBe(1)
    expect(pushes[0].patch).toEqual({ title: "Edited while remote was quiet" })
  })

  it("resolves a two-sided change by the newer side and records the conflict", async () => {
    const id = await importOne()
    // Local edit at ~now (well after 2_000), remote edit at 3_000: local is newer.
    await updateIssue(id, { title: "Local wins" }, HUMAN)
    const { provider, pushes } = fake({
      pull: {
        items: [remote({ title: "Remote loses", remoteUpdatedAt: 3_000 })],
        notModified: false,
      },
    })
    const outcome = await reconcileBinding(binding(), provider, { now: () => Date.now() + 10 })
    expect(outcome.conflicts).toBe(1)
    expect(outcome.pushed).toBe(1)
    expect((await getIssue(id))!.title).toBe("Local wins")
    expect(pushes[0].patch).toEqual({ title: "Local wins" })
    const conflict = (await listIssueEvents({ issueId: id })).find(
      (e) => e.kind === "sync_conflict"
    )!
    expect(conflict.payload).toMatchObject({
      kind: "sync_conflict",
      provider: "fake",
      field: "title",
      winner: "local",
      localValue: "Local wins",
      remoteValue: "Remote loses",
    })
  })

  it("lets a newer remote win a two-sided change", async () => {
    const id = await importOne()
    await updateIssue(id, { title: "Local loses" }, HUMAN)
    const { provider, pushes } = fake({
      pull: {
        items: [remote({ title: "Remote wins", remoteUpdatedAt: Date.now() + 60_000 })],
        notModified: false,
      },
    })
    const outcome = await reconcileBinding(binding(), provider)
    expect(outcome.conflicts).toBe(1)
    expect(pushes).toHaveLength(0)
    expect((await getIssue(id))!.title).toBe("Remote wins")
  })

  it("leaves the ref alone when a push is queued behind approval", async () => {
    const id = await importOne()
    await updateIssue(id, { title: "Pending" }, HUMAN)
    const { provider, pushes } = fake({
      pull: { items: [remote()], notModified: false },
      push: () => ({ status: "queued", jobId: "job-1" }),
    })
    const outcome = await reconcileBinding(binding(), provider, { now: () => 7_000 })
    expect(outcome).toMatchObject({ queued: 1, pushed: 0 })
    expect((await getIssue(id))!.externalRefs?.[0].syncedAt).toBe(2_000)
    // The next pass re-sends the same edit under the same key, so the broker
    // finds the waiting job instead of queueing a second one.
    await reconcileBinding(binding(), provider, { now: () => 8_000 })
    expect(pushes).toHaveLength(2)
    expect(pushes[1].key).toBe(pushes[0].key)
  })

  it("fails the pass on a write that failed for good, then sends the edit as a new write", async () => {
    const id = await importOne()
    await updateIssue(id, { title: "Lost in delivery" }, HUMAN)
    let attempts = 0
    const { provider, pushes } = fake({
      push: () => {
        attempts += 1
        if (attempts === 1)
          throw new IssueSyncPushError("failed", { id: "job-1", status: "deadlettered" })
        return { status: "applied", remoteUpdatedAt: 6_000 }
      },
    })
    await expect(reconcileBinding(binding(), provider)).resolves.toMatchObject({
      status: "failed",
      errorCode: "sync-failed",
      queued: 0,
      pushed: 0,
    })
    const ref = (await getIssue(id))!.externalRefs![0]
    expect(ref.syncedAt).toBe(2_000)
    expect(ref.meta).toMatchObject({ binding: "o/r", pushRetry: 1 })
    // The core backs off; nothing is sent meanwhile.
    await expect(reconcileBinding(binding(), provider)).resolves.toMatchObject({
      status: "backoff",
    })
    expect(pushes).toHaveLength(1)
    const T = Date.now() + 120_000
    await expect(reconcileBinding(binding(), provider, { now: () => T })).resolves.toMatchObject({
      status: "completed",
      pushed: 1,
    })
    // Same edit, new key: the dead job is not replayed.
    expect(pushes).toHaveLength(2)
    expect(pushes[1].patch).toEqual({ title: "Lost in delivery" })
    expect(pushes[1].key).not.toBe(pushes[0].key)
    expect((await getIssue(id))!.externalRefs![0]).toMatchObject({
      syncedAt: T,
      remoteUpdatedAt: 6_000,
      meta: { binding: "o/r" },
    })
    expect((await getIssue(id))!.externalRefs![0].meta).not.toHaveProperty("pushRetry")
  })

  it("reports a refused write as refused, keeps the edit unsent and replays the decision", async () => {
    const id = await importOne()
    await updateIssue(id, { title: "Not for GitHub" }, { kind: "agent", id: "agent-1" })
    const { provider, pushes } = fake({
      push: () => {
        throw new IssueSyncPushError("refused", { id: "job-1", status: "cancelled" })
      },
    })
    await expect(reconcileBinding(binding(), provider)).resolves.toMatchObject({
      status: "completed",
      refused: 1,
      queued: 0,
      pushed: 0,
    })
    expect((await getIssue(id))!.externalRefs![0]).toMatchObject({
      syncedAt: 2_000,
      meta: { binding: "o/r" },
    })
    // No backoff and no new write: the same edit replays the person's answer.
    await expect(reconcileBinding(binding(), provider)).resolves.toMatchObject({
      status: "completed",
      refused: 1,
    })
    expect(pushes).toHaveLength(2)
    expect(pushes[1].key).toBe(pushes[0].key)
    expect((await getIssue(id))!.title).toBe("Not for GitHub")
    // A new edit of the field is a new write, which asks again.
    await updateIssue(id, { title: "Second try" }, HUMAN)
    await reconcileBinding(binding(), provider)
    expect(pushes[2].key).not.toBe(pushes[0].key)
  })

  it("sends an edit back to a value pushed before as a new write (A -> B -> A -> B)", async () => {
    const { provider } = fake({ pull: { items: [remote({ title: "A" })], notModified: false } })
    await reconcileBinding(binding(), provider, { now: () => 2_000 })
    const issue = (await getIssueByExternalKey("fake", "o/r#1"))!
    // The broker replays a known key's first result, as the integration
    // runner does (`findIntegrationActionJobByIdempotencyKey`).
    const { provider: outbound, pushes } = fake()
    const push = outbound.push!
    const delivered = new Set<string>()
    let remoteTitle = "A"
    outbound.push = async (...args) => {
      await push(...args)
      const [, , patch, , context] = args
      if (!delivered.has(context.idempotencyKey)) {
        delivered.add(context.idempotencyKey)
        remoteTitle = patch.title!
      }
      return { status: "applied", remoteUpdatedAt: Date.now() }
    }
    const clock = jest.spyOn(Date, "now")
    try {
      for (const [index, title] of ["B", "A", "B"].entries()) {
        const at = 3_000 + index * 1_000
        clock.mockReturnValue(at)
        await updateIssue(issue.id, { title }, HUMAN)
        const result = await reconcileBinding(binding(), outbound, { now: () => at + 1 })
        expect(result.pushed).toBe(1)
      }
    } finally {
      clock.mockRestore()
    }
    expect(pushes.map((entry) => entry.patch.title)).toEqual(["B", "A", "B"])
    expect(new Set(pushes.map((entry) => entry.key)).size).toBe(3)
    expect(remoteTitle).toBe("B")
    expect((await getIssue(issue.id))?.title).toBe("B")
  })

  it("records the local side as kept when the board refuses a newer remote value", async () => {
    const id = await importOne()
    const { moveIssue } = await import("@/lib/db/issues")
    const { claimIssueRun } = await import("@/lib/db/issue-runs")
    await moveIssue({ id, to: "in_progress", by: HUMAN })
    await claimIssueRun({
      issueId: id,
      projectId: "w1",
      adapterId: "agent-task",
      kind: "agent-task",
      by: HUMAN,
      status: "running",
      targetId: "engine",
    })
    const { provider, pushes } = fake({
      pull: {
        items: [remote({ status: "done", remoteUpdatedAt: Date.now() + 60_000 })],
        notModified: false,
      },
    })
    const outcome = await reconcileBinding(binding(), provider)
    expect(outcome).toMatchObject({ conflicts: 1, updated: 0 })
    expect((await getIssue(id))!.status).toBe("in_progress")
    const conflict = (await listIssueEvents({ issueId: id })).find(
      (e) => e.kind === "sync_conflict"
    )!
    // "remote" here would let a person's "keep remote" close it unwritten.
    expect(conflict.payload).toMatchObject({
      field: "status",
      winner: "local",
      localValue: "in_progress",
      remoteValue: "done",
    })
    expect(pushes.filter((entry) => entry.patch.status !== undefined)).toHaveLength(0)
  })

  it("compares a coarse remote status by category, so a started issue stays started", async () => {
    const id = await importOne()
    const { moveIssue } = await import("@/lib/db/issues")
    await moveIssue({ id, to: "in_progress", by: HUMAN })
    const { provider, pushes } = fake({
      pull: {
        items: [remote({ status: "todo", coarseStatus: true, remoteUpdatedAt: 3_000 })],
        notModified: false,
      },
    })
    const T = Date.now() + 100_000
    const outcome = await reconcileBinding(binding(), provider, { now: () => T })
    expect(outcome.conflicts).toBe(0)
    expect((await getIssue(id))!.status).toBe("in_progress")
    // The local move is a status change in the same category, so nothing pushes either.
    expect(pushes).toHaveLength(0)
    // A remote close is a category change and still lands.
    const closed = fake({
      pull: {
        items: [remote({ status: "done", coarseStatus: true, remoteUpdatedAt: T + 1 })],
        notModified: false,
      },
    })
    await reconcileBinding(binding(), closed.provider, { now: () => T + 2 })
    expect((await getIssue(id))!.status).toBe("done")
  })

  it("never pushes a field the provider does not accept", async () => {
    const id = await importOne()
    await updateIssue(id, { priority: "urgent" }, HUMAN)
    const { provider, pushes } = fake({ pull: { items: [remote()], notModified: false } })
    await reconcileBinding(binding(), provider)
    expect(pushes).toHaveLength(0)
  })

  it("does not import into another workspace's container and ignores foreign locals", async () => {
    const other = await createIssueProject({ projectId: "w2", name: "Venus", key: "VEN" })
    await createIssue({
      projectId: "w2",
      issueProjectId: other.id,
      title: "foreign",
      createdBy: HUMAN,
      externalRefs: [{ provider: "fake", externalId: "o/r#1" }],
    })
    const { provider } = fake({ pull: { items: [remote()], notModified: false } })
    const outcome = await reconcileBinding(binding(), provider)
    expect(outcome).toMatchObject({ created: 0, updated: 0 })
  })
})

describe("reconcileBinding: an edit during a push", () => {
  it("sends the value and stamps the watermark from one read, so the later edit goes next", async () => {
    const { provider } = fake({
      pull: {
        items: [remote(), remote({ externalId: "o/r#2", title: "Second" })],
        notModified: false,
      },
    })
    await reconcileBinding(binding(), provider, { now: () => 2_000 })
    const first = (await getIssueByExternalKey("fake", "o/r#1"))!
    const second = (await getIssueByExternalKey("fake", "o/r#2"))!
    await updateIssue(first.id, { title: "First edit" }, HUMAN)
    await updateIssue(second.id, { title: "Old edit" }, HUMAN)

    const { provider: outbound, pushes } = fake()
    const push = outbound.push!
    outbound.push = async (...args) => {
      const outcome = await push(...args)
      if (pushes.length === 1)
        await updateIssue(
          pushes[0].externalId === "o/r#1" ? second.id : first.id,
          { title: "Edited in flight" },
          HUMAN
        )
      return outcome
    }
    await reconcileBinding(binding(), outbound)
    await reconcileBinding(binding(), outbound)
    const other = pushes[0].externalId === "o/r#1" ? "o/r#2" : "o/r#1"
    expect(pushes.filter((entry) => entry.externalId === other).at(-1)?.patch.title).toBe(
      "Edited in flight"
    )
    // And everything is sent: a third pass is quiet.
    const sent = pushes.length
    await reconcileBinding(binding(), outbound)
    expect(pushes).toHaveLength(sent)
  })

  it("opens no issue when nothing changed on either side", async () => {
    const { provider } = fake({ pull: { items: [remote()], notModified: false } })
    await reconcileBinding(binding(), provider)
    const quiet = fake()
    const reads = jest.spyOn(getDb().issues, "get")
    try {
      await reconcileBinding(binding(), quiet.provider)
      expect(reads).not.toHaveBeenCalled()
    } finally {
      reads.mockRestore()
    }
    expect(quiet.pushes).toEqual([])
  })
})

describe("reconcileBinding: values only this board has", () => {
  const BOT: IssueActor = { kind: "agent", id: "bot", label: "Bot" }
  const milestone = (n: number) => ({
    externalId: `m/${n}`,
    kind: "milestone" as const,
    name: `M${n}`,
  })
  /** The remote item, planned and assigned as `over` says, with both sides writable. */
  const pass = (over: Partial<RemoteIssue>) =>
    fake({
      pull: { items: [remote(over)], cycles: [milestone(1), milestone(2)], notModified: false },
      pushFields: ["title", "assignee", "cycle"],
    })
  const imported = async (over: Partial<RemoteIssue> = {}) => {
    await reconcileBinding(binding(), pass(over).provider)
    return (await getIssueByExternalKey("fake", "o/r#1"))!.id
  }
  const later = () => Date.now() + 60_000

  it("keeps an agent while the remote assignee stays the same, and never sends it", async () => {
    const id = await imported()
    await setIssueAssignee(id, BOT, HUMAN)
    const first = pass({})
    await reconcileBinding(binding(), first.provider)
    // Another field moving on the remote does not make the assignee new.
    const second = pass({ title: "Renamed", remoteUpdatedAt: later() })
    const outcome = await reconcileBinding(binding(), second.provider)
    expect(outcome).toMatchObject({ updated: 1, conflicts: 0 })
    expect(await getIssue(id)).toMatchObject({ title: "Renamed", assignee: BOT })
    expect([...first.pushes, ...second.pushes]).toEqual([])
  })

  it.each([
    ["Me", { kind: "human", label: "Me" }],
    ["an agent with no label", { kind: "agent", id: "bot" }],
    ["a workspace member", { kind: "human", id: "usr_1", label: "octocat" }],
  ] as Array<[string, IssueActor]>)(
    "leaves the remote assignee alone for %s",
    async (_n, actor) => {
      const id = await imported()
      await setIssueAssignee(id, actor, HUMAN)
      const { provider, pushes } = fake({ pushFields: ["assignee"] })
      await reconcileBinding(binding(), provider)
      expect(pushes).toEqual([])
      expect((await getIssue(id))?.assignee).toEqual(actor)
    }
  )

  it("records a remote reassignment over an agent, and restores the agent on demand", async () => {
    const id = await imported()
    await setIssueAssignee(id, BOT, HUMAN)
    const moved = { assigneeLabel: "hubot", remoteUpdatedAt: later() }
    expect((await reconcileBinding(binding(), pass(moved).provider)).conflicts).toBe(1)
    expect((await getIssue(id))?.assignee).toEqual(remoteAssigneeActor("fake", "hubot"))
    const [conflict] = await listWorkspaceSyncConflicts("w1")
    expect(conflict).toMatchObject({ field: "assignee", winner: "remote", localValue: BOT })
    expect(await resolveSyncConflict(conflict, "local", HUMAN)).toEqual({ status: "resolved" })
    expect((await getIssue(id))?.assignee).toEqual(BOT)
    const after = pass(moved)
    await reconcileBinding(binding(), after.provider)
    expect((await getIssue(id))?.assignee).toEqual(BOT)
    expect(after.pushes).toEqual([])
  })

  it("tells a local cycle, an explicit clear and a mapped milestone apart", async () => {
    const id = await imported({ cycleExternalId: "m/1" })
    const local = await createIssueCycle({ projectId: "w1", kind: "cycle", name: "Sprint" })
    await setIssueCycle(id, local.id, HUMAN)
    const kept = pass({ cycleExternalId: "m/1", title: "Renamed", remoteUpdatedAt: later() })
    await reconcileBinding(binding(), kept.provider)
    expect(kept.pushes).toEqual([])
    expect((await getIssue(id))?.cycleId).toBe(local.id)

    await setIssueCycle(id, null, HUMAN)
    const cleared = fake({ pushFields: ["cycle"] })
    await reconcileBinding(binding(), cleared.provider)
    expect(cleared.pushes.map((entry) => entry.patch)).toEqual([{ cycleExternalId: null }])

    const second = (await listIssueCycles({ projectId: "w1" })).find((row) => row.name === "M2")!
    await setIssueCycle(id, second.id, HUMAN)
    const mapped = fake({ pushFields: ["cycle"] })
    await reconcileBinding(binding(), mapped.provider)
    expect(mapped.pushes.map((entry) => entry.patch)).toEqual([{ cycleExternalId: "m/2" }])
  })

  it("puts a local milestone back when a person keeps it, and sends it", async () => {
    const id = await imported({ cycleExternalId: null })
    const cycles = await listIssueCycles({ projectId: "w1" })
    const m1 = cycles.find((row) => row.name === "M1")!
    await setIssueCycle(id, m1.id, HUMAN)
    const moved = { cycleExternalId: "m/2", remoteUpdatedAt: later() }
    await reconcileBinding(binding(), pass(moved).provider)
    const [conflict] = await listWorkspaceSyncConflicts("w1")
    expect(await resolveSyncConflict(conflict, "local", HUMAN)).toEqual({ status: "resolved" })
    expect((await getIssue(id))?.cycleId).toBe(m1.id)
    const after = pass(moved)
    await reconcileBinding(binding(), after.provider)
    expect(after.pushes.map((entry) => entry.patch)).toEqual([{ cycleExternalId: "m/1" }])
  })

  it("holds a milestone it has no row for instead of clearing, and takes it once known", async () => {
    const id = await imported({ cycleExternalId: "m/1" })
    const before = (await getIssue(id))!.cycleId
    const moved = { cycleExternalId: "m/9", remoteUpdatedAt: later() }
    await reconcileBinding(binding(), pass(moved).provider)
    expect((await getIssue(id))?.cycleId).toBe(before)
    expect(await listWaitingRemoteChanges("w1")).toMatchObject([
      { issueId: id, field: "cycle", value: "m/9", reason: "cycle-not-found" },
    ])
    const known = fake({
      pull: { items: [remote(moved)], cycles: [milestone(9)], notModified: false },
    })
    await reconcileBinding(binding(), known.provider)
    const m9 = (await listIssueCycles({ projectId: "w1" })).find((row) => row.name === "M9")!
    expect((await getIssue(id))?.cycleId).toBe(m9.id)
    expect(await listWaitingRemoteChanges("w1")).toEqual([])
  })
})

describe("reconcileBinding: a remote Done the board refuses", () => {
  const closed = () =>
    remote({ status: "done", coarseStatus: true, remoteUpdatedAt: Date.now() - 1 })
  async function heldIssue() {
    const { provider } = fake({
      pull: { items: [remote({ coarseStatus: true })], notModified: false },
    })
    await reconcileBinding(binding(), provider)
    const id = (await getIssueByExternalKey("fake", "o/r#1"))!.id
    const { holdIssueCompletion } = await import("@/lib/db/issues")
    await holdIssueCompletion(id, { rootRunId: "root-1", profile: "code" })
    await new Promise((resolve) => setTimeout(resolve, 5))
    await reconcileBinding(
      binding(),
      fake({ pull: { items: [closed()], notModified: false } }).provider
    )
    return id
  }
  const release = async (id: string) =>
    (await import("@/lib/db/issues")).releaseIssueCompletionHold(id, "root-1")

  it("lists it, keeps a run's own column moves off the remote, and applies it once allowed", async () => {
    const id = await heldIssue()
    expect((await getIssue(id))?.status).toBe("todo")
    expect(await listWaitingRemoteChanges("w1")).toMatchObject([
      {
        issueId: id,
        provider: "fake",
        field: "status",
        value: "done",
        reason: "acceptance-required",
      },
    ])
    const { moveIssue } = await import("@/lib/db/issues")
    await moveIssue({ id, to: "in_review", by: { kind: "agent", id: "a" } })

    const readItems = jest.fn(async () => [closed()])
    const quiet = () => ({ ...fake().provider, readItems })
    const { provider, pushes } = fake()
    await reconcileBinding(binding(), { ...provider, readItems: async () => [] })
    expect(pushes).toEqual([])
    await reconcileBinding(binding(), {
      ...quiet(),
      pull: undefined as never,
      pullPage: async () => ({ items: [], cursor: "1" }),
    })
    expect(readItems).toHaveBeenCalledTimes(1)
    expect((await getIssue(id))?.status).toBe("in_review")

    await release(id)
    await reconcileBinding(binding(), {
      ...quiet(),
      pullPage: async () => ({ items: [], cursor: "1" }),
    })
    expect((await getIssue(id))?.status).toBe("done")
    expect(await listWaitingRemoteChanges("w1")).toEqual([])
    // Judged on what the remote says now, once: nothing is asked for again.
    readItems.mockClear()
    await reconcileBinding(binding(), {
      ...quiet(),
      pullPage: async () => ({ items: [], cursor: "1" }),
    })
    expect(readItems).not.toHaveBeenCalled()
  })

  it("re-reads the container of a provider that cannot read one item", async () => {
    const id = await heldIssue()
    await release(id)
    const { provider, pulls } = fake({ pull: { items: [closed()], notModified: false } })
    await reconcileBinding(binding(), provider)
    expect(pulls).toMatchObject([{ full: true }])
    expect((await getIssue(id))?.status).toBe("done")
    await reconcileBinding(binding(), provider)
    expect(pulls[1].full).toBeUndefined()
  })

  it("lets a person's later decision stand, and sends it", async () => {
    const id = await heldIssue()
    const { moveIssue } = await import("@/lib/db/issues")
    await moveIssue({ id, to: "in_progress", by: HUMAN })
    const { provider, pushes } = fake({ pull: { items: [closed()], notModified: false } })
    expect((await reconcileBinding(binding(), provider)).conflicts).toBe(1)
    expect(pushes.map((entry) => entry.patch)).toEqual([{ status: "in_progress" }])
    expect(pendingInboundOf((await getIssue(id))!.externalRefs![0])).toEqual([])
  })
})

describe("reconcileBinding: cycles and links", () => {
  it("keeps equal external cycle identities separate across workspaces and bindings", async () => {
    const first = fake({
      pull: {
        items: [],
        notModified: false,
        cycles: [{ externalId: "shared", kind: "milestone", name: "First" }],
      },
    })
    await reconcileBinding(binding(), first.provider)
    const other = await createIssueProject({ projectId: "w2", name: "Other", key: "OTHER" })
    const second = fake({
      pull: {
        items: [],
        notModified: false,
        cycles: [{ externalId: "shared", kind: "milestone", name: "Second" }],
      },
    })
    await reconcileBinding(
      binding({ projectId: "w2", issueProjectId: other.id, key: "o/other" }),
      second.provider
    )
    await reconcileBinding(
      binding({ projectId: "w2", issueProjectId: other.id, key: "o/other" }),
      second.provider
    )
    expect((await listIssueCycles({ projectId: "w1" })).map((c) => c.name)).toEqual(["First"])
    expect((await listIssueCycles({ projectId: "w2" })).map((c) => c.name)).toEqual(["Second"])
  })

  it("upgrades a legacy cycle ref in place without breaking existing issue references", async () => {
    const old = await createIssueCycle({
      projectId: "w1",
      issueProjectId: container.id,
      kind: "milestone",
      name: "Old",
      externalRefs: [{ provider: "fake", externalId: "milestone/3", meta: { binding: "o/r" } }],
    })
    const local = await createIssue({
      projectId: "w1",
      issueProjectId: container.id,
      title: "Already planned",
      createdBy: HUMAN,
    })
    await setIssueCycle(local.id, old.id, HUMAN)
    const { provider } = fake({
      pull: {
        items: [remote({ cycleExternalId: "milestone/github.com/o/r/3" })],
        cycles: [
          {
            externalId: "milestone/github.com/o/r/3",
            legacyExternalIds: ["milestone/3"],
            kind: "milestone",
            name: "New",
          },
        ],
        notModified: false,
      },
    })
    await reconcileBinding(binding(), provider)
    const cycles = await listIssueCycles({ projectId: "w1" })
    expect(cycles).toHaveLength(1)
    expect(cycles[0]).toMatchObject({
      id: old.id,
      name: "New",
      externalKeys: ["fake:milestone/github.com/o/r/3"],
    })
    expect((await getIssueByExternalKey("fake", "o/r#1"))!.cycleId).toBe(old.id)
    expect((await getIssue(local.id))!.cycleId).toBe(old.id)
  })

  it("does not migrate a legacy ref belonging to another binding in the same container", async () => {
    const old = await createIssueCycle({
      projectId: "w1",
      issueProjectId: container.id,
      kind: "milestone",
      name: "Other",
      externalRefs: [{ provider: "fake", externalId: "milestone/3", meta: { binding: "o/other" } }],
    })
    const { provider } = fake({
      pull: {
        items: [],
        cycles: [
          {
            externalId: "milestone/github.com/o/r/3",
            legacyExternalIds: ["milestone/3"],
            kind: "milestone",
            name: "This repository",
          },
        ],
        notModified: false,
      },
    })
    await reconcileBinding(binding(), provider)
    const cycles = await listIssueCycles({ projectId: "w1" })
    expect(cycles).toHaveLength(2)
    expect(cycles.find((cycle) => cycle.id === old.id)).toMatchObject({
      name: "Other",
      externalKeys: ["fake:milestone/3"],
    })
  })

  it("does not consume pending changes when the provider rejects unsupported planning writes", async () => {
    const initial = fake({ pull: { items: [remote()], notModified: false } })
    await reconcileBinding(binding(), initial.provider, { now: () => 2000 })
    const local = (await getIssueByExternalKey("fake", "o/r#1"))!
    const cycle = await createIssueCycle({
      projectId: "w1",
      issueProjectId: container.id,
      kind: "cycle",
      name: "Iteration",
      externalRefs: [{ provider: "fake", externalId: "iteration/new", meta: { binding: "o/r" } }],
    })
    await setIssueCycle(local.id, cycle.id, HUMAN)
    const failing = fake({
      pushFields: ["cycle"],
      push: () => {
        throw new Error("iteration writes unsupported")
      },
    })
    await expect(reconcileBinding(binding(), failing.provider)).resolves.toMatchObject({
      status: "failed",
      errorCode: "sync-failed",
    })
    const after = (await getIssue(local.id))!
    expect(after.externalRefs![0].syncedAt).toBe(local.externalRefs![0].syncedAt)
    expect(after.cycleId).toBe(cycle.id)
    await expect(reconcileBinding(binding(), failing.provider)).resolves.toMatchObject({
      status: "backoff",
      errorCode: "sync-failed",
    })
    expect(failing.pushes).toHaveLength(1)
    await expect(
      reconcileBinding(binding(), failing.provider, { now: () => Date.now() + 60_000 })
    ).resolves.toMatchObject({ status: "failed" })
    expect(failing.pushes).toHaveLength(2)
    expect(failing.pushes[0].key).toBe(failing.pushes[1].key)
  })

  it("upserts remote cycles and plans imported issues into them", async () => {
    const { provider } = fake({
      pull: {
        items: [remote({ cycleExternalId: "milestone/3" })],
        cycles: [{ externalId: "milestone/3", kind: "milestone", name: "v1.0", status: "active" }],
        notModified: false,
      },
    })
    await reconcileBinding(binding(), provider)
    const cycles = await listIssueCycles({ projectId: "w1" })
    expect(cycles).toHaveLength(1)
    expect(cycles[0]).toMatchObject({
      name: "v1.0",
      kind: "milestone",
      issueProjectId: container.id,
    })
    expect((await getIssueByExternalKey("fake", "o/r#1"))!.cycleId).toBe(cycles[0].id)

    const renamed = fake({
      pull: {
        items: [],
        cycles: [
          { externalId: "milestone/3", kind: "milestone", name: "v1.1", status: "completed" },
        ],
        notModified: false,
      },
    })
    await reconcileBinding(binding(), renamed.provider)
    const after = await listIssueCycles({ projectId: "w1" })
    expect(after).toHaveLength(1)
    expect(after[0]).toMatchObject({ name: "v1.1", status: "completed" })
  })

  it("attaches link refs to the issues a pull request names, by identifier or remote id", async () => {
    const local = await createIssue({
      projectId: "w1",
      issueProjectId: container.id,
      title: "Local only",
      createdBy: HUMAN,
    })
    const { provider } = fake({
      pull: {
        items: [remote()],
        links: [
          {
            provider: "github-pr",
            externalId: "o/r#7",
            url: "https://x/pull/7",
            label: "PR #7",
            mentionsIdentifiers: [local.identifier],
            mentionsExternalIds: ["o/r#1"],
          },
        ],
        notModified: false,
      },
    })
    const outcome = await reconcileBinding(binding(), provider)
    expect(outcome.linked).toBe(2)
    expect((await getIssue(local.id))!.externalKeys).toContain("github-pr:o/r#7")
    expect((await getIssueByExternalKey("fake", "o/r#1"))!.externalKeys).toContain(
      "github-pr:o/r#7"
    )
    // Linking again is a no-op.
    expect((await reconcileBinding(binding(), provider)).linked).toBe(0)
  })

  it("never links a pull request onto, or records its state on, another workspace's issue", async () => {
    // The mentioned remote issue is mirrored only in workspace w2.
    const otherContainer = await createIssueProject({ projectId: "w2", name: "Venus", key: "VEN" })
    const foreign = await createIssue({
      projectId: "w2",
      issueProjectId: otherContainer.id,
      title: "Mirrored elsewhere",
      createdBy: HUMAN,
      externalRefs: [{ provider: "fake", externalId: "o/r#5" }],
    })
    const { provider } = fake({
      pull: {
        items: [],
        links: [
          {
            provider: "github-pr",
            externalId: "o/r#11",
            url: "https://x/pull/11",
            label: "PR #11",
            mentionsIdentifiers: [],
            mentionsExternalIds: ["o/r#5"],
            prState: "open",
            ciState: "failing",
          },
        ],
        notModified: false,
      },
    })
    const outcome = await reconcileBinding(binding(), provider)
    expect(outcome.linked).toBe(0)
    expect((await getIssue(foreign.id))!.externalKeys).not.toContain("github-pr:o/r#11")
    const kinds = (await listIssueEvents({ issueId: foreign.id })).map((event) => event.kind)
    expect(kinds).not.toContain("pr_state_changed")
    expect(kinds).not.toContain("pr_checks_changed")
  })

  it("records a pull request's state on every issue carrying it, including run-made links", async () => {
    const named = await createIssue({
      projectId: "w1",
      issueProjectId: container.id,
      title: "Named in the PR",
      createdBy: HUMAN,
    })
    // Linked by the run that opened the PR; the PR text never names it.
    const opener = await createIssue({
      projectId: "w1",
      issueProjectId: container.id,
      title: "Opened by a run",
      createdBy: HUMAN,
    })
    await linkIssueExternal(
      opener.id,
      { provider: "github-pr", externalId: "o/r#8", url: "https://x/pull/8" },
      HUMAN
    )
    const pass = (prState: "open" | "merged") =>
      fake({
        pull: {
          items: [],
          links: [
            {
              provider: "github-pr",
              externalId: "o/r#8",
              url: "https://x/pull/8",
              label: "PR #8",
              mentionsIdentifiers: [named.identifier],
              mentionsExternalIds: [],
              prState,
            },
          ],
          notModified: false,
        },
      }).provider
    await reconcileBinding(binding(), pass("open"))
    await reconcileBinding(binding(), pass("open"))
    await reconcileBinding(binding(), pass("merged"))
    for (const id of [named.id, opener.id]) {
      const states = (await listIssueEvents({ issueId: id }))
        .filter((event) => event.kind === "pr_state_changed")
        .map((event) => (event.payload as { to: string }).to)
      expect(states).toEqual(["open", "merged"])
    }
  })

  it("records a linked pull request's CI once per change beside its state", async () => {
    const named = await createIssue({
      projectId: "w1",
      issueProjectId: container.id,
      title: "Waiting on CI",
      createdBy: HUMAN,
    })
    const pass = (ciState?: "pending" | "passing") =>
      fake({
        pull: {
          items: [],
          links: [
            {
              provider: "github-pr",
              externalId: "o/r#9",
              mentionsIdentifiers: [named.identifier],
              mentionsExternalIds: [],
              prState: "open",
              ...(ciState ? { ciState } : {}),
            },
          ],
          notModified: false,
        },
      }).provider
    await reconcileBinding(binding(), pass("pending"))
    await reconcileBinding(binding(), pass("pending"))
    // A pass whose CI read failed changes nothing.
    await reconcileBinding(binding(), pass())
    await reconcileBinding(binding(), pass("passing"))
    const checks = (await listIssueEvents({ issueId: named.id }))
      .filter((event) => event.kind === "pr_checks_changed")
      .map((event) => (event.payload as { to: string }).to)
    expect(checks).toEqual(["pending", "passing"])
  })
})

describe("observing linked pull requests", () => {
  const linkedIssue = async (externalId: string) => {
    const issue = await createIssue({
      projectId: "w1",
      issueProjectId: container.id,
      title: "Opened by a run",
      createdBy: HUMAN,
    })
    await linkIssueExternal(issue.id, { provider: "github-pr", externalId }, HUMAN)
    return issue.id
  }

  it("records a merge the pull never listed, once, and stops asking", async () => {
    const id = await linkedIssue("o/r#8")
    const read = jest.fn(async (_b: unknown, ids: readonly string[]) =>
      ids.map((externalId) => ({
        provider: "github-pr",
        externalId,
        mentionsIdentifiers: [],
        mentionsExternalIds: [],
        prState: "merged" as const,
      }))
    )
    const provider = { ...fake().provider, observeLinks: { provider: "github-pr", read } }
    await reconcileBinding(binding(), provider)
    await reconcileBinding(binding(), provider)
    expect(read.mock.calls.map(([, ids]) => ids)).toEqual([["o/r#8"]])
    expect(
      (await listIssueEvents({ issueId: id })).filter((event) => event.kind === "pr_state_changed")
    ).toHaveLength(1)
  })

  it("asks only for what the pull did not read, unsettled checks first", async () => {
    await linkedIssue("o/r#1")
    const settled = await linkedIssue("o/r#2")
    await linkedIssue("o/r#3")
    const { recordIssuePullRequestChecks } = await import("@/lib/db/issues")
    await recordIssuePullRequestChecks(settled, "o/r#2", "passing", HUMAN, "sha")
    const read = jest.fn(async (_b: unknown, _ids: readonly string[]) => [])
    const { provider } = fake({
      pull: {
        items: [],
        notModified: false,
        links: [
          {
            provider: "github-pr",
            externalId: "o/r#1",
            mentionsIdentifiers: [],
            mentionsExternalIds: [],
            prState: "open",
            headSha: "h",
            checksRead: true,
          },
        ],
      },
    })
    await reconcileBinding(binding(), {
      ...provider,
      observeLinks: { provider: "github-pr", read },
    })
    expect(read.mock.calls.map(([, ids]) => ids)).toEqual([["o/r#3", "o/r#2"]])
  })
})

// Stored checkpoints, rather than the newest ref touched by an incomplete pass.
describe("incremental core", () => {
  it("resumes page two after failure even though page one already touched a newer ref", async () => {
    const { provider } = fake()
    let fail = true
    const fetch = jest.fn(async ({ page }: { page?: string }): Promise<PullPage> => {
      if (!page) return { items: [remote({ remoteUpdatedAt: 10_000 })], nextPage: "second" }
      if (fail) throw new Error("page two unavailable")
      return { items: [remote({ externalId: "o/r#2", remoteUpdatedAt: 500 })], cursor: "10000" }
    })
    provider.pullPage = (_binding, input) => fetch(input)
    expect(await reconcileBinding(binding(), provider, { now: () => 20_000 })).toMatchObject({
      status: "failed",
      pages: 1,
    })
    expect((await getIssueByExternalKey("fake", "o/r#1"))?.externalRefs?.[0].remoteUpdatedAt).toBe(
      10_000
    )
    expect(
      (await getDb().externalSyncCursors.get(issueSyncTarget(binding()).key))?.cursor
    ).toBeUndefined()
    fail = false
    expect(await reconcileBinding(binding(), provider, { now: () => 100_000 })).toMatchObject({
      status: "completed",
      pages: 2,
      created: 1,
    })
    expect(fetch.mock.calls.map(([input]) => input.page)).toEqual([undefined, "second", "second"])
    expect(await getIssueByExternalKey("fake", "o/r#2")).toBeDefined()
    expect((await getDb().externalSyncCursors.get(issueSyncTarget(binding()).key))?.cursor).toBe(
      "10000"
    )
  })

  it("does not seed a first scan from old refs or advance a truncated legacy cursor", async () => {
    await createIssue({
      projectId: "w1",
      issueProjectId: container.id,
      title: "Old gap",
      createdBy: HUMAN,
      externalRefs: [
        { provider: "fake", externalId: "old", remoteUpdatedAt: 99_999, meta: { binding: "o/r" } },
      ],
    })
    const { provider, pulls } = fake({
      pull: { items: [remote()], notModified: false, truncated: true },
    })
    expect(await reconcileBinding(binding(), provider)).toMatchObject({
      status: "completed",
      truncated: true,
    })
    expect(pulls[0]).toMatchObject({ full: true })
    expect(pulls[0].since).toBeUndefined()
    const key = issueSyncTarget(binding()).key
    expect((await getDb().externalSyncCursors.get(key))?.cursor).toBe("0")
    await getDb().externalSyncCursors.update(key, { cursor: "500" })
    await reconcileBinding(binding(), provider)
    expect(pulls[1]).toMatchObject({ since: 500 })
    expect((await getDb().externalSyncCursors.get(key))?.cursor).toBe("500")
  })

  it("keeps departed issues, emits one event per transition and excludes them from pushes", async () => {
    const { provider, pushes } = fake()
    Object.assign(provider, { completeFullScan: true, fullScanOnly: true })
    let items = [remote()]
    provider.pullPage = async () => ({ items, cursor: "full" })
    await reconcileBinding(binding(), provider, { now: () => 2000 })
    const issue = (await getIssueByExternalKey("fake", "o/r#1"))!
    await updateIssue(issue.id, { title: "Keep my copy" }, HUMAN)
    items = []
    expect(await reconcileBinding(binding(), provider, { now: () => 3000 })).toMatchObject({
      status: "completed",
      tombstoned: 1,
    })
    await reconcileBinding(binding(), provider, { now: () => 4000 })
    expect(pushes).toEqual([])
    expect((await getIssue(issue.id))?.externalRefs?.[0].departedAt).toBe(3000)
    expect(
      (await listIssueEvents({ issueId: issue.id })).filter(
        (event) => event.kind === "external_departed"
      )
    ).toHaveLength(1)
    items = [remote()]
    await reconcileBinding(binding(), provider, { now: () => 5000 })
    expect((await getIssue(issue.id))?.externalRefs?.[0].departedAt).toBeUndefined()
    expect(
      (await listIssueEvents({ issueId: issue.id })).filter(
        (event) => event.kind === "external_returned"
      )
    ).toHaveLength(1)
    expect((await getIssue(issue.id))?.title).toBe("Keep my copy")
  })

  it("tombstones explicit deletions but never infers absence without completeFullScan", async () => {
    const { provider } = fake({ pull: { items: [remote()], notModified: false } })
    await reconcileBinding(binding(), provider)
    const issue = (await getIssueByExternalKey("fake", "o/r#1"))!
    provider.pullPage = async () => ({ items: [], cursor: "next" })
    await reconcileBinding(binding(), provider, { full: true })
    expect((await getIssue(issue.id))?.externalRefs?.[0].departedAt).toBeUndefined()
    provider.pullPage = async () => ({ items: [], deleted: ["o/r#1"], cursor: "deleted" })
    expect(await reconcileBinding(binding(), provider)).toMatchObject({
      status: "completed",
      tombstoned: 1,
    })
  })

  it("honours 429 retryAfter even for fullScanOnly and sends no local edits during backoff", async () => {
    const { provider, pushes } = fake({ pull: { items: [remote()], notModified: false } })
    await reconcileBinding(binding(), provider, { now: () => 1000 })
    const issue = (await getIssueByExternalKey("fake", "o/r#1"))!
    await updateIssue(issue.id, { title: "Wait for retry" }, HUMAN)
    Object.assign(provider, { fullScanOnly: true })
    provider.pullPage = jest.fn(async () => {
      throw new ExternalSyncRateLimited(123_000)
    })
    expect(await reconcileBinding(binding(), provider, { now: () => 2000 })).toMatchObject({
      status: "backoff",
      errorCode: "rate-limited",
    })
    const key = issueSyncTarget(binding()).key
    expect((await getDb().externalSyncCursors.get(key))?.backoffUntil).toBe(125_000)
    expect(await reconcileBinding(binding(), provider, { now: () => 124_999 })).toMatchObject({
      status: "backoff",
    })
    expect(provider.pullPage).toHaveBeenCalledTimes(1)
    expect(pushes).toEqual([])
    provider.pullPage = async () => ({ items: [], cursor: "next" })
    expect(await reconcileBinding(binding(), provider, { now: () => 125_000 })).toMatchObject({
      status: "completed",
      pushed: 1,
    })
  })

  it("returns busy when another context holds its connection lease", async () => {
    const { provider, pushes } = fake()
    const pull = jest.spyOn(provider, "pull")
    provider.prepare = async () => ({ provider, connectionRef: "connection" as AuthConnectionRef })
    const key = issueSyncTarget(binding()).key
    await getDb().authConnections.put({ id: "connection", status: "connected" } as never)
    expect(await claimSyncLease("connection", `sync:${key}`, "other-tab", 30_000)).not.toBeNull()
    expect(await reconcileBinding(binding(), provider)).toMatchObject({ status: "busy" })
    expect(pull).not.toHaveBeenCalled()
    expect(pushes).toEqual([])
  })

  it("keeps the named lock through the final local-edits pass", async () => {
    const { provider } = fake({ pull: { items: [remote()], notModified: false } })
    await reconcileBinding(binding(), provider, { now: () => 1000 })
    const issue = (await getIssueByExternalKey("fake", "o/r#1"))!
    await updateIssue(issue.id, { title: "Push once" }, HUMAN)
    provider.pull = async () => ({ items: [], notModified: true })
    let finish!: () => void
    let started!: () => void
    const ready = new Promise<void>((resolve) => {
      started = resolve
    })
    provider.push = async () => {
      started()
      await new Promise<void>((resolve) => {
        finish = resolve
      })
      return { status: "applied" }
    }
    const first = reconcileBinding(binding(), provider)
    await ready
    expect(await reconcileBinding(binding(), provider)).toMatchObject({ status: "busy" })
    finish()
    expect(await first).toMatchObject({ status: "completed", pushed: 1 })
  })

  it("purges only plugin-owned cursor state, retaining user-kept issues", async () => {
    const { provider } = fake({ pull: { items: [remote()], notModified: false } })
    const pluginBinding = binding({ providerId: "plugin:tracker/business" })
    await reconcileBinding(pluginBinding, provider)
    expect((await getDb().externalSyncCursors.get(issueSyncTarget(pluginBinding).key))?.owner).toBe(
      "plugin:tracker"
    )
    // Targets are local-container + binding-key; exercise distinct Host state too.
    const hostBinding = binding({ key: "another" })
    await reconcileBinding(hostBinding, provider)
    await purgePluginExternalServices("tracker")
    expect(
      await getDb().externalSyncCursors.get(issueSyncTarget(pluginBinding).key)
    ).toBeUndefined()
    expect(await getDb().externalSyncCursors.get(issueSyncTarget(hostBinding).key)).toBeDefined()
    expect(await getIssueByExternalKey(pluginBinding.providerId, "o/r#1")).toBeDefined()
  })
})

it("uses the Lark full listing, including done tasks, to detect departure and return on every pass", async () => {
  let includeDone = true
  const pages: string[] = []
  const provider = createLarkTaskSyncProvider({
    withApi: async (_adapter, fn) =>
      fn({
        get: async <T>(path: string): Promise<T> => {
          if (path.includes("/sections?")) return { items: [] } as T
          if (path.includes("/tasklists/tl/tasks?")) {
            pages.push(path)
            return (
              path.includes("page_token=second")
                ? { items: [{ guid: "done" }] }
                : {
                    items: [{ guid: "open" }],
                    ...(includeDone ? { has_more: true, page_token: "second" } : {}),
                  }
            ) as T
          }
          return {
            task: {
              guid: path.includes("/done?") ? "done" : "open",
              summary: "Kept task",
              completed_at: path.includes("/done?") ? "1000" : "0",
              tasklists: [{ tasklist_guid: "tl" }],
              updated_at: "1000",
            },
          } as T
        },
        post: async () => {
          throw new Error("Unexpected write")
        },
      }),
  })
  const b = binding({
    providerId: "lark-task",
    key: "adapter:tl",
    resource: {
      kind: "lark-tasklist",
      adapterId: "adapter",
      tasklistGuid: "tl",
      name: "Tasks",
      addedAt: 1,
    },
  })
  expect(await reconcileBinding(b, provider)).toMatchObject({
    status: "completed",
    created: 2,
    pages: 2,
  })
  const done = (await getIssueByExternalKey("lark-task", "done"))!
  expect(done.status).toBe("done")
  includeDone = false
  expect(await reconcileBinding(b, provider)).toMatchObject({ status: "completed", tombstoned: 1 })
  expect((await getIssue(done.id))?.externalRefs?.[0].departedAt).toBeDefined()
  includeDone = true
  expect(await reconcileBinding(b, provider)).toMatchObject({ status: "completed", pages: 2 })
  expect((await getIssue(done.id))?.externalRefs?.[0].departedAt).toBeUndefined()
  expect(pages.some((path) => path.includes("page_token=second"))).toBe(true)
})

it("defers offline before credential resolution and binds the actual connection on recovery", async () => {
  await getDb().authConnections.put({ id: "resolved-online", status: "connected" } as never)
  const { provider } = fake({ pull: { items: [remote()], notModified: false } })
  provider.prepare = jest.fn(async () => ({
    provider,
    connectionRef: "resolved-online" as AuthConnectionRef,
  }))
  const pull = jest.spyOn(provider, "pull")
  const offline = jest.spyOn(navigator, "onLine", "get").mockReturnValue(false)
  try {
    expect(await reconcileBinding(binding(), provider)).toMatchObject({
      status: "deferred-offline",
    })
    expect(provider.prepare).not.toHaveBeenCalled()
    expect(pull).not.toHaveBeenCalled()
  } finally {
    offline.mockRestore()
  }
  expect(await reconcileBinding(binding(), provider)).toMatchObject({
    status: "completed",
    created: 1,
  })
  expect(
    (await getDb().externalSyncCursors.get(issueSyncTarget(binding()).key))?.connectionRef
  ).toBe("resolved-online")
})

it("carries a plugin binding's connection into its target before any cursor exists", () => {
  const bound = {
    ...binding(),
    providerId: "plugin:reader/issues",
    connectionRef: "host-ref" as AuthConnectionRef,
  }
  expect(issueSyncTarget(bound)).toMatchObject({
    owner: "plugin:reader",
    connectionRef: "host-ref",
  })
})

function mutableGithubRows(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    number: i + 1,
    title: `Remote ${i + 1}`,
    state: "open",
    html_url: `https://github.com/o/r/issues/${i + 1}`,
    created_at: new Date(1000 + i).toISOString(),
    updated_at: new Date(2000 + i * 2000).toISOString(),
  }))
}

function mutableGithubProvider(
  rows: ReturnType<typeof mutableGithubRows>,
  beforeRead?: (read: number) => void,
  deps: GithubSyncProviderDeps = {}
) {
  const requests: Record<string, unknown>[] = []
  const confirmations: number[] = []
  const provider = createGithubSyncProvider({
    ...deps,
    resolveOctokitOrNull: async () => ({
      request: async (route, params = {}) => {
        if (route.endsWith("/issues/{issue_number}")) {
          confirmations.push(Number(params.issue_number))
          const row = rows.find((item) => item.number === params.issue_number)
          return { status: row ? 200 : 404, headers: {}, data: row ? { ...row } : {} }
        }
        if (!route.endsWith("/issues")) return { status: 200, headers: {}, data: [] }
        requests.push(params)
        beforeRead?.(requests.length)
        const since = typeof params.since === "string" ? Date.parse(params.since) : -Infinity
        const sorted = rows
          .filter((row) => Date.parse(row.updated_at) > since)
          .sort((a, b) =>
            params.sort === "updated"
              ? Date.parse(a.updated_at) - Date.parse(b.updated_at) || a.number - b.number
              : a.number - b.number
          )
        const offset = (Number(params.page) - 1) * Number(params.per_page)
        const next = offset + Number(params.per_page) < sorted.length
        return {
          status: 200,
          headers: next
            ? {
                link: `<https://api.github.com/repos/o/r/issues?page=${Number(params.page) + 1}>; rel="next"`,
              }
            : {},
          data: sorted.slice(offset, offset + Number(params.per_page)).map((row) => ({ ...row })),
        }
      },
    }),
  })
  return { provider, requests, confirmations }
}

it("does not skip the first unread GitHub item when a page-one push changes updated_at", async () => {
  const rows = mutableGithubRows(101)
  const local = await createIssue({
    projectId: "w1",
    issueProjectId: container.id,
    title: "Remote 1",
    status: "todo",
    createdBy: HUMAN,
    externalRefs: [
      {
        provider: "github",
        externalId: "o/r#1",
        syncedAt: 1000,
        remoteUpdatedAt: 2000,
        meta: { binding: "o/r" },
      },
    ],
  })
  await updateIssue(local.id, { title: "Local edit" }, HUMAN)
  const { provider } = mutableGithubProvider(rows, undefined, {
    resolveAccount: async () => ({ id: "account" }) as never,
    execute: async () => {
      rows[0].updated_at = new Date(Date.now()).toISOString()
      rows[0].title = "Local edit"
      return { status: "succeeded" } as never
    },
  })
  expect(await reconcileBinding(binding({ providerId: "github" }), provider)).toMatchObject({
    status: "completed",
    pages: 2,
    pushed: 1,
    created: 100,
  })
  expect(await getIssueByExternalKey("github", "o/r#101")).toBeDefined()
  expect((await getIssue(local.id))?.title).toBe("Local edit")
})

it("re-reads an item updated on an already-consumed GitHub page before committing the cursor", async () => {
  const rows = mutableGithubRows(201)
  const { provider } = mutableGithubProvider(rows, (read) => {
    if (read !== 2) return
    rows[0].title = "Updated during scan"
    rows[0].updated_at = new Date(Date.parse(rows[149].updated_at) + 500).toISOString()
  })
  expect(await reconcileBinding(binding({ providerId: "github" }), provider)).toMatchObject({
    status: "completed",
    created: 201,
  })
  expect((await getIssueByExternalKey("github", "o/r#1"))?.title).toBe("Updated during scan")
  expect(
    (await getDb().externalSyncCursors.get(issueSyncTarget(binding({ providerId: "github" })).key))
      ?.cursor
  ).toBe(String(Date.parse(rows[200].updated_at)))
})

it("deleting a consumed GitHub item neither hides nor falsely tombstones unread live items", async () => {
  const b = binding({ providerId: "github" })
  for (const number of [101, 999])
    await createIssue({
      projectId: "w1",
      issueProjectId: container.id,
      title: `Previously linked ${number}`,
      createdBy: HUMAN,
      externalRefs: [{ provider: "github", externalId: `o/r#${number}`, meta: { binding: b.key } }],
    })
  const rows = mutableGithubRows(201)
  const { provider } = mutableGithubProvider(rows, (read) => {
    if (read === 2) rows.splice(0, 1)
  })
  expect(await reconcileBinding(b, provider)).toMatchObject({ status: "completed", tombstoned: 1 })
  for (const row of rows)
    expect(
      (await getIssueByExternalKey("github", `o/r#${row.number}`))?.externalRefs?.[0]
    ).toMatchObject({ meta: { binding: b.key } })
  expect(
    (await getIssueByExternalKey("github", "o/r#101"))?.externalRefs?.[0].departedAt
  ).toBeUndefined()
  const departed = (await getDb().issues.toArray()).flatMap((issue) =>
    (issue.externalRefs ?? [])
      .filter((ref) => ref.departedAt !== undefined)
      .map((ref) => ref.externalId)
  )
  expect(departed).toEqual(["o/r#999"])
})

it("pages identical GitHub timestamps without repeating a core page token", async () => {
  const rows = mutableGithubRows(201).map((row) => ({
    ...row,
    updated_at: new Date(20_000).toISOString(),
  }))
  const { provider, requests } = mutableGithubProvider(rows)
  expect(await reconcileBinding(binding({ providerId: "github" }), provider)).toMatchObject({
    status: "completed",
    pages: 4,
    created: 201,
    tombstoned: 0,
  })
  expect(requests.map((request) => request.page)).toEqual([1, 1, 2, 3])
  expect(requests.map((request) => request.since)).toEqual([
    new Date(0).toISOString(),
    ...Array(3).fill(new Date(19_000).toISOString()),
  ])
})

it("does not tombstone a live item when deletion shifts an equal-timestamp boundary", async () => {
  const b = binding({ providerId: "github" })
  for (const number of [101, 999])
    await createIssue({
      projectId: "w1",
      issueProjectId: container.id,
      title: `Previously linked ${number}`,
      createdBy: HUMAN,
      externalRefs: [{ provider: "github", externalId: `o/r#${number}`, meta: { binding: b.key } }],
    })
  const rows = mutableGithubRows(202).map((row, index) => ({
    ...row,
    updated_at: new Date(index < 201 ? 20_000 : 40_000).toISOString(),
  }))
  const { provider, confirmations } = mutableGithubProvider(rows, (read) => {
    if (read === 3) rows.splice(0, 1)
  })
  const outcome = await reconcileBinding(b, provider)
  expect(outcome.status).toBe("completed")
  expect((await getDb().externalSyncCursors.get(issueSyncTarget(b).key))?.cursor).toBe("20000")
  expect(
    (await getIssueByExternalKey("github", "o/r#101"))?.externalRefs?.[0].departedAt
  ).toBeUndefined()
  expect(outcome.tombstoned).toBe(1)
  expect(confirmations.sort((a, b) => a - b)).toEqual([101, 999])
  expect(await reconcileBinding(b, provider)).toMatchObject({ status: "completed", tombstoned: 0 })
  expect(await getIssueByExternalKey("github", "o/r#101")).toMatchObject({
    title: "Remote 101",
    externalRefs: [expect.objectContaining({ remoteUpdatedAt: 20_000 })],
  })
})

it("shares the departure-verification budget across pages and the full-scan sweep", async () => {
  const b = binding()
  const ids = Array.from({ length: 60 }, (_, index) => `o/r#${index + 1}`)
  for (const externalId of ids)
    await createIssue({
      projectId: b.projectId,
      issueProjectId: b.issueProjectId,
      title: externalId,
      createdBy: HUMAN,
      externalRefs: [{ provider: b.providerId, externalId, meta: { binding: b.key } }],
    })
  const provider: IssueSyncProvider = {
    ...fake({ pushFields: [] }).provider,
    completeFullScan: true,
    pullPage: async (_binding, options) =>
      options.page
        ? { items: [], cursor: "1" }
        : { items: [], deleted: ids.slice(0, 20), nextPage: "terminal" },
  }
  const confirm = jest.fn(async (_binding: IssueSyncBinding, checked: string[]) => checked)
  provider.confirmDeparted = confirm
  expect(await reconcileBinding(b, provider)).toMatchObject({ status: "completed", tombstoned: 50 })
  expect(confirm.mock.calls.map(([, checked]) => checked.length)).toEqual([20, 30])
  expect(new Set(confirm.mock.calls.flatMap(([, checked]) => checked)).size).toBe(50)
  const active = (await getDb().issues.toArray()).filter(
    (issue) => issue.externalRefs?.[0]?.departedAt === undefined
  )
  expect(active).toHaveLength(10)
  confirm.mockClear()
  expect(await reconcileBinding(b, provider, { full: true })).toMatchObject({
    status: "completed",
    tombstoned: 10,
  })
  expect(confirm.mock.calls.flatMap(([, checked]) => checked)).toHaveLength(10)
})

it.each([
  [new Error("verification failed"), "failed"],
  [new ExternalSyncRateLimited(7000), "backoff"],
] as const)(
  "does not tombstone any ref when departure verification rejects: %s",
  async (error, status) => {
    const b = binding()
    const local = await createIssue({
      projectId: b.projectId,
      issueProjectId: b.issueProjectId,
      title: "Keep",
      createdBy: HUMAN,
      externalRefs: [{ provider: b.providerId, externalId: "o/r#1", meta: { binding: b.key } }],
    })
    const provider: IssueSyncProvider = {
      ...fake({ pushFields: [] }).provider,
      completeFullScan: true,
      pullPage: async () => ({ items: [], cursor: "1000" }),
    }
    provider.confirmDeparted = async () => {
      throw error
    }
    expect(await reconcileBinding(b, provider, { now: () => 1000 })).toMatchObject({
      status,
      tombstoned: 0,
    })
    expect((await getIssue(local.id))?.externalRefs?.[0]?.departedAt).toBeUndefined()
    expect((await listIssueEvents({ issueId: local.id })).map((event) => event.kind)).toEqual([
      "created",
    ])
    const stored = await getDb().externalSyncCursors.get(issueSyncTarget(b).key)
    expect(stored?.cursor).toBeUndefined()
    if (status === "backoff") expect(stored?.backoffUntil).toBe(8000)
  }
)

it("limits confirmed departures to the requested binding refs", async () => {
  const b = binding()
  const local = await createIssue({
    projectId: b.projectId,
    issueProjectId: b.issueProjectId,
    title: "Keep",
    createdBy: HUMAN,
    externalRefs: [{ provider: b.providerId, externalId: "o/r#1", meta: { binding: b.key } }],
  })
  const { provider } = fake({ pushFields: [] })
  provider.pullPage = async () => ({ items: [], deleted: ["foreign-id"], cursor: "1" })
  const confirm = jest.fn(async () => ["o/r#1"])
  provider.confirmDeparted = confirm
  expect(await reconcileBinding(b, provider)).toMatchObject({ status: "completed", tombstoned: 0 })
  expect(confirm).not.toHaveBeenCalled()
  expect((await getIssue(local.id))?.externalRefs?.[0]?.departedAt).toBeUndefined()
  const other = await createIssue({
    projectId: b.projectId,
    issueProjectId: b.issueProjectId,
    title: "Also keep",
    createdBy: HUMAN,
    externalRefs: [{ provider: b.providerId, externalId: "o/r#2", meta: { binding: b.key } }],
  })
  provider.pullPage = async () => ({ items: [], deleted: ["o/r#2"], cursor: "2" })
  expect(await reconcileBinding(b, provider)).toMatchObject({ status: "completed", tombstoned: 0 })
  expect(confirm).toHaveBeenCalledWith(b, ["o/r#2"], {
    signal: expect.any(AbortSignal),
    credentialContext: HOST_BACKGROUND,
  })
  expect((await getIssue(local.id))?.externalRefs?.[0]?.departedAt).toBeUndefined()
  expect((await getIssue(other.id))?.externalRefs?.[0]?.departedAt).toBeUndefined()
})

it("never lowers an existing GitHub cursor on a full rescan", async () => {
  const b = binding({ providerId: "github" })
  await getDb().externalSyncCursors.put({ ...issueSyncTarget(b), cursor: "1000000", failures: 0 })
  const { provider, requests } = mutableGithubProvider(mutableGithubRows(1))
  expect(await reconcileBinding(b, provider, { full: true })).toMatchObject({
    status: "completed",
    created: 1,
  })
  expect(requests[0].since).toBe(new Date(0).toISOString())
  expect((await getDb().externalSyncCursors.get(issueSyncTarget(b).key))?.cursor).toBe("1000000")
})

it("adopts a bare GitHub link actually read by this binding and reconciles later updates", async () => {
  const local = await createIssue({
    projectId: "w1",
    issueProjectId: container.id,
    title: "Before sync",
    createdBy: HUMAN,
  })
  await linkIssueToGithub(
    local.id,
    { repoFullName: "o/r", number: 1, htmlUrl: "https://github.com/o/r/issues/1" },
    HUMAN
  )
  const b = binding({ providerId: "github" })
  const { provider } = fake({
    pull: { items: [remote({ title: "Remote linked title" })], notModified: false },
  })
  expect(await reconcileBinding(b, provider)).toMatchObject({
    status: "completed",
    updated: 1,
    created: 0,
  })
  expect(await getIssue(local.id)).toMatchObject({
    title: "Remote linked title",
    externalRefs: [{ meta: { binding: b.key } }],
  })
  const updated = fake({
    pull: {
      items: [remote({ title: "Later remote title", remoteUpdatedAt: Date.now() + 1000 })],
      notModified: false,
    },
  })
  expect(await reconcileBinding(b, updated.provider)).toMatchObject({
    status: "completed",
    updated: 1,
  })
  expect((await getIssue(local.id))?.title).toBe("Later remote title")
})

it("adopts and reconciles a GitHub link created concurrently with an import", async () => {
  const local = await createIssue({
    projectId: "w1",
    issueProjectId: container.id,
    title: "Before concurrent link",
    createdBy: HUMAN,
  })
  // The field-context read precedes the external-key lookup. Label resolution
  // during import is the next read, after that lookup but before createIssue.
  mockAfterLabelRead.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
    await linkIssueToGithub(
      local.id,
      { repoFullName: "o/r", number: 1, htmlUrl: "https://github.com/o/r/issues/1" },
      HUMAN
    )
  })
  const b = binding({ providerId: "github" })
  const { provider } = fake({
    pull: { items: [remote({ title: "Concurrent remote title" })], notModified: false },
  })
  expect(await reconcileBinding(b, provider)).toMatchObject({
    status: "completed",
    created: 0,
    updated: 1,
  })
  expect(await getDb().issues.count()).toBe(1)
  expect(await getIssue(local.id)).toMatchObject({
    title: "Concurrent remote title",
    externalRefs: [{ meta: { binding: b.key } }],
  })
  expect((await getDb().externalSyncCursors.get(issueSyncTarget(b).key))?.cursor).toBe("1000")
})

it("does not adopt refs owned by another binding or another local container", async () => {
  const other = await createIssueProject({ projectId: "w1", name: "Other", key: "OTHER" })
  for (const [number, issueProjectId, meta] of [
    [1, container.id, { binding: "another" }],
    [2, other.id, undefined],
  ] as const) {
    await createIssue({
      projectId: "w1",
      issueProjectId,
      title: "Keep original",
      createdBy: HUMAN,
      externalRefs: [{ provider: "fake", externalId: `o/r#${number}`, ...(meta ? { meta } : {}) }],
    })
  }
  const { provider } = fake({
    pull: { items: [remote(), remote({ externalId: "o/r#2" })], notModified: false },
  })
  expect(await reconcileBinding(binding(), provider)).toMatchObject({
    status: "completed",
    updated: 0,
    created: 0,
  })
  expect((await getIssueByExternalKey("fake", "o/r#1"))?.externalRefs?.[0].meta?.binding).toBe(
    "another"
  )
  expect(
    (await getIssueByExternalKey("fake", "o/r#2"))?.externalRefs?.[0].meta?.binding
  ).toBeUndefined()
})

it("does not tombstone unowned or differently owned refs that this full scan did not read", async () => {
  for (const [number, meta] of [
    [2, undefined],
    [3, { binding: "o/r" }],
    [4, { binding: "another" }],
  ] as const)
    await createIssue({
      projectId: "w1",
      issueProjectId: container.id,
      title: "Kept copy",
      createdBy: HUMAN,
      externalRefs: [{ provider: "fake", externalId: `o/r#${number}`, ...(meta ? { meta } : {}) }],
    })
  const { provider } = fake()
  Object.assign(provider, { completeFullScan: true })
  provider.pullPage = async () => ({ items: [remote()], cursor: "1000" })
  expect(await reconcileBinding(binding(), provider)).toMatchObject({
    status: "completed",
    tombstoned: 1,
  })
  expect((await getIssueByExternalKey("fake", "o/r#2"))?.externalRefs?.[0]).toEqual({
    provider: "fake",
    externalId: "o/r#2",
  })
  expect(
    (await getIssueByExternalKey("fake", "o/r#4"))?.externalRefs?.[0].departedAt
  ).toBeUndefined()
  expect((await getIssueByExternalKey("fake", "o/r#3"))?.externalRefs?.[0].departedAt).toBeDefined()
})

it("passes ephemeral credential authority into a provider pull without persisting it", async () => {
  const credentialContext = { localAuthorization: LOCAL_PERSON_RUN } as const
  const f = fake()
  const pull = jest.fn(async () => ({ items: [], notModified: true }))
  const b = binding()
  await reconcileBinding(b, { ...f.provider, pull }, { credentialContext })
  expect(pull).toHaveBeenCalledWith(b, expect.objectContaining({ credentialContext }))
  expect(JSON.stringify(await getDb().issues.toArray())).not.toContain("credentialContext")
})

it("binds preparation, cursor pulls and departure checks to the Host operation", async () => {
  const { HOST_BACKGROUND } = await import("@/lib/plugin/core/invocation-identity")
  const credentialContext = { localAuthorization: LOCAL_PERSON_RUN } as const
  const { provider } = fake()
  const pullPage = jest.fn(async () => ({ items: [remote()], cursor: "1" }))
  const confirmDeparted = jest.fn(async (_binding: unknown, ids: string[]) => ids)
  const prepare = jest.fn(async () => ({ provider }))
  Object.assign(provider, { pullPage, confirmDeparted, prepare, completeFullScan: true })
  const b = binding()
  await reconcileBinding(b, provider, { credentialContext })
  expect(prepare).toHaveBeenLastCalledWith(b, credentialContext)
  expect(pullPage).toHaveBeenLastCalledWith(b, expect.objectContaining({ credentialContext }))
  pullPage.mockResolvedValueOnce({ items: [], cursor: "2" })
  await reconcileBinding(b, provider, { full: true })
  expect(prepare).toHaveBeenLastCalledWith(b, HOST_BACKGROUND)
  expect(confirmDeparted).toHaveBeenLastCalledWith(
    b,
    ["o/r#1"],
    expect.objectContaining({ credentialContext: HOST_BACKGROUND })
  )
})
