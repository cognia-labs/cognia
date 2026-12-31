/** @jest-environment jsdom */
import { setupDbTestFixture } from "@/lib/db/test-fixture"

it("keeps an existing job's stored parent when a retry observes a newer session run", async () => {
  const original = await startToolExecutionRun("retry-session", {
    localAuthorization: LOCAL_PERSON_RUN,
    authority: { schemaVersion: 1, caps: "explicit-v1" as const, maxTurns: 2 },
  })
  const existing = await startJobExecutionRun("retry-parent", {
    sessionId: "retry-session",
    executionRunId: original.id,
  })
  const newer = await startToolExecutionRun("retry-session", {
    localAuthorization: LOCAL_PERSON_RUN,
  })
  const retried = await startJobExecutionRun("retry-parent", {
    sessionId: "retry-session",
    executionRunId: newer.id,
  })
  expect(retried).toEqual(existing)
  expect(retried.parentRunId).toBe(original.id)
  expect(retried.authority?.maxTurns).toBe(2)
  expect(await getDb().executionRunEvents.where("runId").equals(existing.id).toArray()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        seq: 0,
        payload: expect.objectContaining({
          operation: "existing-run-parent",
          observedParentRunId: newer.id,
        }),
      }),
    ])
  )
})
import { connectorsLarkUserAuth } from "@/lib/connectors/tauri/commands"
jest.mock("@/lib/connectors/tauri/commands", () => ({
  ...jest.requireActual("@/lib/connectors/tauri/commands"),
  connectorsLarkUserAuth: jest.fn(async () => ({ configured: false })),
}))
import { waitFor } from "@testing-library/react"
import { getDb } from "@/lib/db/schema"
import * as database from "@/lib/db/schema"
jest.mock("@/lib/db/schema", () => {
  // The settings middleware imports schema while its exports are initializing.
  const actual = jest.requireActual("@/lib/db/schema")
  return Object.create(actual, { getDb: { value: jest.fn(() => actual.getDb()) } })
})
import {
  createExecutionRun,
  getExecutionRun,
  listExecutionRunEvents,
  listVisibleExecutionRunEvents,
  runEventJournal,
} from "@/lib/db/execution-runs"
import type { ExecutionRun } from "@cognia/plugin-contract/types/execution/run"
import type { WorkflowTriggeredFrom } from "@cognia/plugin-contract/types/workflow/visual"
import {
  authorityParentRunId,
  authorityFromPermissionCeiling,
  connectorRequester,
  observeActingAuthority,
  observeTenantServiceData,
  recordedRunMetadata,
  recordAbsorbedRequester,
  recordRunAuthority,
  snapshotActingAuthority,
  requestersFromRunOrigin,
  runTriggerFromOrigin,
  startToolExecutionRun,
  startJobExecutionRun,
  bindToolExecutionRunSession,
  finishToolExecutionRun,
  resolveRunActingIdentity,
  LOCAL_PERSON_RUN,
  bindToolCallRun,
  toolCallExecutionRunId,
  activeToolExecutionRunId,
  isBuiltinToolExecutionRun,
} from "./acting-authority"

it("uses reserved ids as parents only once their Host row exists", async () => {
  const context = { executionRunId: "reserved-plugin-parent", executionRunReserved: true as const }
  expect(await authorityParentRunId(context)).toBeUndefined()
  expect(await authorityParentRunId({ executionRunId: context.executionRunId })).toBe(
    context.executionRunId
  )
  expect(await authorityParentRunId({ executionRunId: "" })).toBeUndefined()
  await startToolExecutionRun(undefined, { runId: context.executionRunId })
  expect(await authorityParentRunId(context)).toBe(context.executionRunId)
})
it("uses the Host-known parent while a deferred turn is reserved", async () => {
  const parent = await startToolExecutionRun(undefined, {
    authority: { schemaVersion: 1, caps: "explicit-v1", maxTurns: 2 },
  })
  const context = {
    executionRunId: "reserved-child",
    executionRunReserved: true as const,
    executionRunParentId: parent.id,
  }
  expect(await authorityParentRunId(context)).toBe(parent.id)
  expect(await authorityParentRunId({ ...context, executionRunId: undefined })).toBe(parent.id)
  const child = await startToolExecutionRun(undefined, {
    runId: context.executionRunId,
    parentRunId: parent.id,
  })
  expect(await authorityParentRunId(context)).toBe(child.id)
})
it("treats a reservation's missing Host-known parent as no parent", async () => {
  const context = {
    executionRunId: "reserved-orphan",
    executionRunReserved: true as const,
    executionRunParentId: "deleted-coordinator",
  }
  expect(await authorityParentRunId(context)).toBeUndefined()
  expect(await authorityParentRunId({ ...context, executionRunId: undefined })).toBeUndefined()
})
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import { assertLarkActingIdentity } from "@/lib/auth-providers/feishu/cli/acting-identity"
import { subSessionId } from "@/lib/ai/agent/team/session-id"

const principal = {
  kind: "platform" as const,
  platform: "lark",
  adapterId: "adapter",
  remoteUserId: "alice",
}
const identity = recordedRunMetadata("requester", { requesters: [principal] }).actingIdentity!
const seed = (overrides: Partial<ExecutionRun> = {}): ExecutionRun => ({
  id: "run",
  kind: "agent-turn",
  sourceId: "run",
  sessionId: "session",
  title: "Test",
  status: "running",
  currentRevision: 0,
  startedAt: 1,
  updatedAt: 1,
  actingIdentity: identity,
  ...overrides,
})

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  jest.mocked(connectorsLarkUserAuth).mockResolvedValue({ configured: false } as never)
  await restoreDb()
})

it.each(["requester", "service", "external-event", "missing"] as const)(
  "confirmation admission preserves %s provenance after completion",
  async (kind) => {
    const metadata = recordedRunMetadata(
      kind === "external-event" ? "external-event" : "requester",
      { runId: "original", requesters: [principal] }
    )
    if (kind === "service") metadata.actingIdentity!.lane = "service"
    if (kind !== "missing")
      await createExecutionRun(seed({ id: "original", status: "completed", ...metadata }))
    const clicker = { ...principal, remoteUserId: "clicker" }
    const replay = await startToolExecutionRun("session", {
      confirmedSkill: { originRunId: "original", rootSessionId: "session", requester: clicker },
    })
    const resolved = await resolveRunActingIdentity("session", replay.id)
    if (kind === "requester")
      expect(resolved).toMatchObject({
        trigger: "requester",
        rootRunId: replay.id,
        requesters: [clicker],
      })
    else if (kind === "missing")
      expect(resolved).toMatchObject({ trigger: "external-event", requesters: [] })
    else expect(resolved).toEqual(metadata.actingIdentity)
    await finishToolExecutionRun(replay.id)
    expect((await getExecutionRun(replay.id))?.status).toBe("completed")
  }
)

it("binds the exact IPC turn and attempt without falling back on unknown or conflicting correlations", () => {
  bindToolCallRun("correlation", "turn", "run", "attempt")
  expect(toolCallExecutionRunId("correlation", "turn", "attempt")).toBe("run")
  expect(toolCallExecutionRunId("correlation", "turn", "other")).toBe("")
  expect(toolCallExecutionRunId("correlation", "other")).toBe("")
  expect(toolCallExecutionRunId("correlation")).toBeUndefined()
  bindToolCallRun("correlation", "turn", "replacement", "attempt")
  expect(toolCallExecutionRunId("correlation", "turn", "attempt")).toBe("")
})

it("requires exact Host builtin dispatch proof in addition to run identity", () => {
  bindToolCallRun("runtime-proof", "external", "external-run")
  expect(isBuiltinToolExecutionRun("runtime-proof", "external-run")).toBe(false)
  bindToolCallRun("runtime-proof", "builtin", "builtin-run", "attempt", { builtinRuntime: true })
  expect(isBuiltinToolExecutionRun("runtime-proof", "builtin-run")).toBe(true)
  expect(isBuiltinToolExecutionRun("other-session", "builtin-run")).toBe(false)
  expect(isBuiltinToolExecutionRun("runtime-proof", "external-run")).toBe(false)
  jest.mocked(database.getDb).mockImplementationOnce(() => ({ name: "another-account" }) as never)
  expect(isBuiltinToolExecutionRun("runtime-proof", "builtin-run")).toBe(false)
})

it("releases the host binding even when terminal persistence cannot read storage", async () => {
  const run = await startToolExecutionRun("failed-storage", {
    localAuthorization: LOCAL_PERSON_RUN,
  })
  jest.mocked(database.getDb).mockImplementationOnce(() => {
    throw new Error("storage unavailable")
  })
  await expect(finishToolExecutionRun(run.id)).rejects.toThrow("storage unavailable")
  expect(activeToolExecutionRunId("failed-storage")).toBeUndefined()
})

it("T024 grants a scheduled turn its own journal even if its preferred ID was taken", async () => {
  const original = await startToolExecutionRun("person", {
    runId: "same-id",
    localAuthorization: LOCAL_PERSON_RUN,
  })
  const runs = await Promise.all(
    ["first", "second"].map((title) =>
      startToolExecutionRun(undefined, { runId: original.id, automation: "schedule", title })
    )
  )
  expect(new Set([original.id, ...runs.map((run) => run.id)]).size).toBe(3)
  for (const run of runs) {
    expect(run.actingIdentity).toMatchObject({ trigger: "schedule", rootRunId: run.id })
    await finishToolExecutionRun(run.id)
    expect((await getExecutionRun(run.id))?.status).toBe("completed")
  }
  expect(await getExecutionRun(original.id)).toEqual(original)
  expect(await listExecutionRunEvents(original.id)).toHaveLength(1)
})

it("runs a schedule the local person armed as them, with nobody asking for it", async () => {
  type Options = NonNullable<Parameters<typeof startToolExecutionRun>[1]>
  const identityOf = async (options: Options) =>
    (await startToolExecutionRun(undefined, options)).actingIdentity
  const armed = await identityOf({
    automation: "schedule",
    scheduleAuthorization: LOCAL_PERSON_RUN,
  })
  expect(armed).toMatchObject({
    trigger: "schedule",
    requesters: [],
    authorizingPrincipal: { kind: "local-person" },
  })
  // Unproven, not a schedule, or another run's child.
  const parent = await startToolExecutionRun(undefined, { automation: "schedule" })
  const unproven: Options[] = [
    { automation: "schedule" },
    { automation: "schedule", scheduleAuthorization: "local-person" as never },
    { automation: "schedule", localAuthorization: LOCAL_PERSON_RUN },
    { automation: "service", scheduleAuthorization: LOCAL_PERSON_RUN },
    { scheduleAuthorization: LOCAL_PERSON_RUN },
    {
      automation: "schedule",
      scheduleAuthorization: LOCAL_PERSON_RUN,
      parentRunId: parent.id,
    },
  ]
  for (const options of unproven)
    expect((await identityOf(options))?.authorizingPrincipal).toBeUndefined()

  const { engineLaunchProfile } = await import("@/lib/ai/agent/external/policy/launch-profile")
  const profile = async (options: Options) => {
    const run = await startToolExecutionRun(undefined, options)
    return engineLaunchProfile({ context: { executionRunId: run.id } })
  }
  const scheduled = { automation: "schedule" as const }
  await expect(profile({ ...scheduled, scheduleAuthorization: LOCAL_PERSON_RUN })).resolves.toEqual(
    { kind: "owner" }
  )
  await expect(profile(scheduled)).resolves.toMatchObject({ kind: "isolated" })
})

it("T005 never appends a terminal event after the journal read crosses a database switch", async () => {
  const db = getDb()
  const run = await startToolExecutionRun(undefined, { automation: "schedule" })
  const replacement = Object.create(db) as typeof db
  const switchAfterRead = (row: ExecutionRun) => {
    jest.mocked(database.getDb).mockReturnValue(replacement)
    return row
  }
  const append = jest.spyOn(runEventJournal, "append")
  db.executionRuns.hook("reading", switchAfterRead)
  try {
    await finishToolExecutionRun(run.id)
    expect(database.getDb()).toBe(replacement)
    expect(append).not.toHaveBeenCalled()
  } finally {
    db.executionRuns.hook("reading").unsubscribe(switchAfterRead)
    jest.mocked(database.getDb).mockImplementation(jest.requireActual("@/lib/db/schema").getDb)
    append.mockRestore()
  }
  expect(await listExecutionRunEvents(run.id)).toHaveLength(1)
})

it("rolls back local admission if its first journal append fails", async () => {
  const db = getDb()
  const failJournal = () => {
    throw new Error("journal unavailable")
  }
  db.executionRunEvents.hook("creating", failJournal)
  try {
    await expect(
      startToolExecutionRun("rejected-entry", {
        runId: "rejected-run",
        localAuthorization: LOCAL_PERSON_RUN,
      })
    ).rejects.toThrow("journal unavailable")
  } finally {
    db.executionRunEvents.hook("creating").unsubscribe(failJournal)
  }
  expect(await getExecutionRun("rejected-run")).toBeUndefined()
  expect(activeToolExecutionRunId("rejected-entry")).toBeUndefined()
  expect(await resolveRunActingIdentity("rejected-entry")).toBeUndefined()
})

it("rolls back local admission if a post-create run read fails", async () => {
  const db = getDb()
  const failRead = (row: ExecutionRun) => {
    if (row) throw new Error("run read unavailable")
    return row
  }
  db.executionRuns.hook("reading", failRead)
  try {
    await expect(
      startToolExecutionRun("rejected-read", {
        runId: "rejected-read-run",
        localAuthorization: LOCAL_PERSON_RUN,
      })
    ).rejects.toThrow("run read unavailable")
  } finally {
    db.executionRuns.hook("reading").unsubscribe(failRead)
  }
  expect(await getExecutionRun("rejected-read-run")).toBeUndefined()
  expect(activeToolExecutionRunId("rejected-read")).toBeUndefined()
})

it.each([
  [true, "failed"],
  ["cancelled", "cancelled"],
] as const)(
  "settles minimal entries as %s and releases the host binding",
  async (outcome, status) => {
    const run = await startToolExecutionRun("terminal", { localAuthorization: LOCAL_PERSON_RUN })
    expect(activeToolExecutionRunId("terminal")).toBe(run.id)
    await finishToolExecutionRun(run.id, outcome)
    expect((await getExecutionRun(run.id))?.status).toBe(status)
    expect(activeToolExecutionRunId("terminal")).toBeUndefined()
  }
)

it("admits desktop, foreground/background children and a local team conversation member through persisted roots", async () => {
  await getDb().sessions.put({ id: "desktop" } as never)
  const root = await startToolExecutionRun("desktop", { localAuthorization: LOCAL_PERSON_RUN })
  await expect(
    assertLarkActingIdentity("a1", { sessionId: "desktop", executionRunId: root.id })
  ).resolves.toBeUndefined()
  for (const sessionId of [
    "background-child",
    "foreground-child",
    subSessionId("desktop", "member", "turn"),
  ]) {
    if (!sessionId.includes(":team:")) {
      await getDb().sessions.put({
        id: sessionId,
        parentSessionId: "desktop",
        kind: "subagent",
      } as never)
    }
    const child = await startToolExecutionRun(sessionId, { parentRunId: root.id })
    expect(child.actingIdentity?.rootRunId).toBe(root.id)
    await expect(
      assertLarkActingIdentity("a1", { sessionId, executionRunId: child.id })
    ).resolves.toBeUndefined()
    await finishToolExecutionRun(child.id)
  }
  await finishToolExecutionRun(root.id)
})

it.each(["synced-bot", "synced-plugin", "forked-programmatic"])(
  "refuses %s even after every session creator/owner marker was lost",
  async (sessionId) => {
    await getDb().sessions.put({ id: sessionId } as never)
    const run = await startToolExecutionRun(sessionId)
    await expect(
      assertLarkActingIdentity("a1", { sessionId, executionRunId: run.id })
    ).rejects.toMatchObject({ name: "LarkActingIdentityError" })
  }
)

it("refuses missing/ambiguous runs, exact mismatches, missing identities and corrupted root reads", async () => {
  await getDb().sessions.put({ id: "desktop" } as never)
  await expect(assertLarkActingIdentity("a1", { sessionId: "desktop" })).rejects.toMatchObject({
    name: "LarkActingIdentityError",
  })
  const root = await startToolExecutionRun("desktop", { localAuthorization: LOCAL_PERSON_RUN })
  const sibling = await startToolExecutionRun("desktop")
  await expect(assertLarkActingIdentity("a1", { sessionId: "desktop" })).rejects.toMatchObject({
    name: "LarkActingIdentityError",
  })
  await expect(
    assertLarkActingIdentity("a1", { sessionId: "desktop", executionRunId: root.id })
  ).resolves.toBeUndefined()
  expect(await resolveRunActingIdentity("other-session", root.id)).toBeUndefined()
  await expect(
    assertLarkActingIdentity("a1", { sessionId: "desktop", executionRunId: "missing" })
  ).rejects.toMatchObject({ name: "LarkActingIdentityError" })
  await getDb().executionRuns.update(root.id, { actingIdentity: undefined })
  expect(await resolveRunActingIdentity("desktop", root.id)).toBeUndefined()
  await getDb().executionRuns.update(root.id, {
    actingIdentity: { ...identity, rootRunId: "missing" },
  })
  expect(await resolveRunActingIdentity("desktop", root.id)).toBeUndefined()
  await finishToolExecutionRun(sibling.id)
})

it("retains creator-marker refusals and prevents plugin API borrowing of a local run", async () => {
  await getDb().sessions.put({ id: "desktop", programmaticCreator: "plugin" } as never)
  const root = await startToolExecutionRun("desktop", { localAuthorization: LOCAL_PERSON_RUN })
  await expect(
    assertLarkActingIdentity("a1", { sessionId: "desktop", executionRunId: root.id })
  ).rejects.toMatchObject({ name: "LarkActingIdentityError" })
  await getDb().sessions.update("desktop", { programmaticCreator: undefined })
  await expect(
    assertLarkActingIdentity("a1", {
      sessionId: "desktop",
      outboundAuthorization: { kind: "plugin", pluginId: "office" },
    })
  ).rejects.toMatchObject({ name: "LarkActingIdentityError" })
})

it("counts projected jobs when refusing ambiguous session fallback and keeps their parent host binding", async () => {
  await getDb().sessions.put({ id: "job-parent" } as never)
  const root = await startToolExecutionRun("job-parent", { localAuthorization: LOCAL_PERSON_RUN })
  const child = await startToolExecutionRun("job-parent", {
    runId: "execution:job:sibling",
    parentRunId: root.id,
  })
  expect(activeToolExecutionRunId("job-parent")).toBe(root.id)
  await expect(assertLarkActingIdentity("a", { sessionId: "job-parent" })).rejects.toMatchObject({
    name: "LarkActingIdentityError",
  })
  await expect(
    assertLarkActingIdentity("a", { sessionId: "job-parent", executionRunId: root.id })
  ).resolves.toBeUndefined()
  await finishToolExecutionRun(child.id)
  await finishToolExecutionRun(root.id)
})

it("refuses an account database switch during asynchronous run resolution", async () => {
  const db = getDb()
  await db.executionRuns.put(
    seed({
      actingIdentity: recordedRunMetadata("local", {
        runId: "run",
        authorizingPrincipal: { kind: "local-person" },
      }).actingIdentity,
    })
  )
  const replacement = Object.create(db) as typeof db
  let reads = 0
  jest.mocked(database.getDb).mockImplementation(() => (++reads <= 3 ? db : replacement))
  try {
    expect(await resolveRunActingIdentity("session", "run")).toBeUndefined()
  } finally {
    jest.mocked(database.getDb).mockImplementation(jest.requireActual("@/lib/db/schema").getDb)
  }
})

it("records legacy roots and preserves every fixed parent identity field", () => {
  expect(recordedRunMetadata("schedule")).toEqual({
    actingIdentity: {
      schemaVersion: 1,
      lane: "legacy",
      trigger: "schedule",
      requesters: [],
      authorityRevision: 0,
    },
  })
  const parent = seed({
    actingIdentity: {
      ...identity,
      actingPrincipal: principal,
      authorizingPrincipal: principal,
      bindingId: "binding",
      authorityRevision: 4,
    },
    authority: {
      schemaVersion: 1,
      caps: "explicit-v1" as const,
      permissionMode: "default",
      maxTurns: 4,
    },
  })
  const child = recordedRunMetadata("child", {
    parent,
    authority: {
      schemaVersion: 1,
      caps: "explicit-v1" as const,
      permissionMode: "bypassPermissions",
      maxTurns: 8,
    },
  })
  expect(child.actingIdentity).toBe(parent.actingIdentity)
  expect(child.authority).toEqual(parent.authority)
  expect(
    recordedRunMetadata("child", {
      parent: seed(),
      authority: { schemaVersion: 1, caps: "explicit-v1" as const, maxTurns: 2 },
    }).authority
  ).toEqual({ schemaVersion: 1, caps: "explicit-v1", maxTurns: 2 })
})

it.each([
  ["schedule", "schedule"],
  ["im", "requester"],
  ["chat", "external-event"],
  ["ui", "external-event"],
  ["desktop", "external-event"],
  ["bot", "external-event"],
  ["api", "external-event"],
  ["unknown", "external-event"],
  [undefined, "external-event"],
] as const)("classifies origin %s without inferring a person", (source, expected) => {
  expect(runTriggerFromOrigin(source ? { source } : undefined)).toBe(expected)
})

it("uses bounded legacy parent traversal and tolerates missing or cyclic identity roots", async () => {
  await createExecutionRun(seed())
  await createExecutionRun(seed({ id: "old-child", parentRunId: "run" }))
  await recordAbsorbedRequester("old-child", { ...principal, remoteUserId: "bob" })
  expect(await snapshotActingAuthority("session", "old-child")).toEqual({
    runId: "old-child",
    revision: 1,
  })
  await getDb().executionRuns.update("run", { parentRunId: "old-child" })
  await expect(recordAbsorbedRequester("old-child", principal)).resolves.toBeUndefined()
  expect(await observeActingAuthority("old-child", 0, "child-launch")).toEqual({
    ok: false,
    reason: "missing",
  })
  await getDb().executionRuns.update("run", {
    actingIdentity: { ...identity, rootRunId: "absent" },
  })
  expect(await observeActingAuthority("run", 0, "child-launch")).toEqual({
    ok: false,
    reason: "missing",
  })
  // Older parent chains and damaged chains must not keep observe work alive indefinitely.
  await getDb().executionRuns.bulkAdd(
    Array.from({ length: 34 }, (_, index) =>
      seed({ id: `deep-${index}`, parentRunId: index < 33 ? `deep-${index + 1}` : undefined })
    )
  )
  expect(await observeActingAuthority("deep-0", 0, "child-launch")).toEqual({
    ok: false,
    reason: "missing",
  })
})

it("anchors a new child of an older identity even without a structural parent link", async () => {
  const parent = await createExecutionRun(seed())
  await createExecutionRun(
    seed({
      id: "unlinked-child",
      ...recordedRunMetadata("child", { runId: "unlinked-child", parent }),
    })
  )
  expect((await getExecutionRun("unlinked-child"))?.actingIdentity?.rootRunId).toBe("run")
  await recordAbsorbedRequester("run", { ...principal, remoteUserId: "bob" })
  expect(await observeActingAuthority("unlinked-child", 0, "child-launch")).toEqual({
    ok: false,
    reason: "revision_advanced",
  })
})

it("converts only resolved permission dimensions, retaining empty denials and allow sets", async () => {
  await getDb().mcpServers.put({ id: "mcp_docs", name: "docs" } as never)
  expect(await authorityFromPermissionCeiling(undefined)).toBeUndefined()
  expect(
    await authorityFromPermissionCeiling({
      permissionMode: "plan",
      allowedTools: [],
      disallowedTools: ["Bash"],
      mcpServers: [{ name: "docs" }],
    })
  ).toEqual({
    schemaVersion: 1,
    caps: "explicit-v1",
    permissionMode: "plan",
    tools: { allow: [], deny: ["Bash"] },
    mcpServers: { only: ["mcp_docs"] },
  })
})

it("observes unmatched MCP names without turning them into an empty cap", async () => {
  await createExecutionRun(seed())
  const authority = await authorityFromPermissionCeiling(
    { mcpServers: [{ name: "missing-github" }] },
    "run"
  )
  expect(authority?.mcpServers).toBeUndefined()
  expect(await listExecutionRunEvents("run")).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        payload: expect.objectContaining({
          operation: "mcp_authority_names_unresolved",
          names: ["missing-github"],
        }),
      }),
    ])
  )
  await getDb().mcpServers.put({ id: "mcp-github", name: "github" } as never)
  expect(
    (
      await authorityFromPermissionCeiling(
        { mcpServers: [{ name: "github" }, { name: "unknown" }] },
        "run"
      )
    )?.mcpServers
  ).toEqual({ only: ["mcp-github"] })
})

it("restarts an existing job with its effective caps after the parent was pruned", async () => {
  const parent = await startToolExecutionRun("session", {
    runId: "pruned-job-parent",
    authority: { schemaVersion: 1, caps: "explicit-v1" as const, maxTurns: 2 },
  })
  const original = await startJobExecutionRun("retained-job", {
    sessionId: "session",
    executionRunId: parent.id,
  })
  await getDb().executionRuns.delete(parent.id)
  expect(
    await startJobExecutionRun("retained-job", { sessionId: "session", executionRunId: parent.id })
  ).toEqual(original)
  expect(original.authority).toMatchObject({ caps: "explicit-v1", maxTurns: 2 })
  expect(JSON.stringify(await listExecutionRunEvents(original.id))).toContain(
    "ancestor_unavailable"
  )
})

it("uses the inbound sender's existing principal and union enrichment", () => {
  const event = {
    platform: "lark",
    adapterId: "adapter",
    sender: { remoteUserId: "alice" },
    channelData: {
      resolvedPrincipal: { principalId: "p", accountId: "account" },
      identityScope: { unionId: "union" },
    },
  } as unknown as NormalizedInboundEvent
  expect(connectorRequester(event)).toEqual({ ...principal, principalId: "p", unionId: "union" })
})

it("records only the verified IM sender already carried by workflow/team origin", () => {
  const origin = {
    source: "im" as const,
    adapterId: "adapter",
    initiator: { remoteUserId: "alice", principalId: "principal" },
    deliveryTarget: {
      address: {
        platform: "lark" as const,
        adapterId: "adapter",
        conversationKey: "chat",
        containerId: "chat",
      },
      conversationRef: { platform: "lark" as const, adapterId: "adapter" },
    },
  }
  // Only the fields the adapter reads; the rest of the origin is irrelevant here.
  const asOrigin = (value: object) => value as unknown as WorkflowTriggeredFrom
  expect(requestersFromRunOrigin(asOrigin(origin))).toEqual([
    { ...principal, principalId: "principal" },
  ])
  expect(requestersFromRunOrigin(undefined)).toEqual([])
  expect(requestersFromRunOrigin(asOrigin({ ...origin, source: "schedule" }))).toEqual([])
  expect(requestersFromRunOrigin(asOrigin({ ...origin, deliveryTarget: undefined }))).toEqual([])
  expect(requestersFromRunOrigin(asOrigin({ ...origin, initiator: undefined }))).toEqual([])
})

it("serializes concurrent requester absorption and does not bump same-sender revisions", async () => {
  await createExecutionRun(seed())
  await recordAbsorbedRequester("run", principal)
  expect((await getExecutionRun("run"))?.actingIdentity).toEqual(identity)
  await Promise.all(
    ["bob", "carol", "bob"].map((remoteUserId) =>
      recordAbsorbedRequester("run", { ...principal, remoteUserId })
    )
  )
  const run = await getExecutionRun("run")
  expect(run?.actingIdentity?.authorityRevision).toBe(2)
  expect(
    run?.actingIdentity?.requesters.map((p) => p.kind === "platform" && p.remoteUserId).sort()
  ).toEqual(["alice", "bob", "carol"])
  expect(run?.status).toBe("running")
})

it("records metadata without moving updatedAt and skips unchanged authority and requesters", async () => {
  await createExecutionRun(seed())
  const update = jest.spyOn(getDb().executionRuns, "update")
  try {
    const authority = { schemaVersion: 1 as const, maxTurns: 3, permissionMode: "plan" as const }
    await recordRunAuthority("session", authority, "run")
    expect((await getExecutionRun("run"))?.updatedAt).toBe(1)
    expect(update).toHaveBeenCalledTimes(1)
    // A differently ordered object still records the same value.
    await recordRunAuthority(
      "session",
      { permissionMode: "plan", maxTurns: 3, schemaVersion: 1 },
      "run"
    )
    expect((await getExecutionRun("run"))?.updatedAt).toBe(1)
    expect(update).toHaveBeenCalledTimes(1)
    await recordAbsorbedRequester("run", { ...principal, remoteUserId: "bob" })
    expect((await getExecutionRun("run"))?.updatedAt).toBe(1)
    expect(update).toHaveBeenCalledTimes(2)
    await recordAbsorbedRequester("run", { ...principal, remoteUserId: "bob" })
    expect(update).toHaveBeenCalledTimes(2)
  } finally {
    update.mockRestore()
  }
})

it("observes the live identity root while a child retains its creation snapshot", async () => {
  const parent = seed({
    ...recordedRunMetadata("requester", { runId: "run", requesters: [principal] }),
  })
  await createExecutionRun(parent)
  await createExecutionRun(
    seed({
      id: "child",
      parentRunId: "run",
      ...recordedRunMetadata("child", { runId: "child", parent }),
    })
  )
  const child = await getExecutionRun("child")
  const creationRevision = child!.actingIdentity!.authorityRevision
  expect(child?.actingIdentity).toMatchObject({ rootRunId: "run", requesters: [principal] })
  await recordAbsorbedRequester("run", { ...principal, remoteUserId: "bob" })
  expect(await snapshotActingAuthority("session", "child")).toEqual({ runId: "child", revision: 1 })
  expect(await observeActingAuthority("child", creationRevision, "child-launch")).toEqual({
    ok: false,
    reason: "revision_advanced",
  })
  expect(await listExecutionRunEvents("child")).toEqual([
    expect.objectContaining({
      type: "authority.observed",
      visibility: "private",
      payload: expect.objectContaining({ currentRevision: 1 }),
    }),
  ])
  expect(await getExecutionRun("child")).toEqual(child)
  await recordAbsorbedRequester("child", { ...principal, remoteUserId: "carol" })
  expect((await getExecutionRun("run"))?.actingIdentity?.authorityRevision).toBe(2)
  expect(await getExecutionRun("child")).toEqual(child)
  const grandchild = await createExecutionRun(
    seed({
      id: "grandchild",
      parentRunId: "child",
      ...recordedRunMetadata("child", { runId: "grandchild", parent: child }),
    })
  )
  expect(grandchild.actingIdentity).toEqual((await getExecutionRun("run"))?.actingIdentity)
  expect(await snapshotActingAuthority("session", "grandchild")).toEqual({
    runId: "grandchild",
    revision: 2,
  })
})

it("observes advancement with a private event while keeping the run executable", async () => {
  await createExecutionRun(seed())
  const seen = await snapshotActingAuthority("session")
  expect(seen).toEqual({ runId: "run", revision: 0 })
  await recordAbsorbedRequester("run", { ...principal, remoteUserId: "bob" })
  const beforeObservation = await getExecutionRun("run")
  const notificationWork = await getDb().notificationProjectionWork.toArray()
  expect(await observeActingAuthority("run", seen!.revision, "child-launch")).toEqual({
    ok: false,
    reason: "revision_advanced",
  })
  expect(await listVisibleExecutionRunEvents("run")).toEqual([])
  expect(await getExecutionRun("run")).toEqual(beforeObservation)
  expect(await getDb().notificationProjectionWork.toArray()).toEqual(notificationWork)
  expect(await listExecutionRunEvents("run")).toEqual([
    expect.objectContaining({
      type: "authority.observed",
      visibility: "private",
      payload: {
        mode: "observe",
        operation: "child-launch",
        reason: "revision_advanced",
        expectedRevision: 0,
        currentRevision: 1,
      },
    }),
  ])
  expect((await getExecutionRun("run"))?.status).toBe("running")
  expect(await observeActingAuthority("run", 1, "lark-personal-token")).toEqual({ ok: true })
  expect(await listExecutionRunEvents("run")).toHaveLength(1)
  await observeActingAuthority("run", 0, "unattended-resume")
  await runEventJournal.append("run", {
    type: "run.started",
    ts: 2,
    visibility: "summary",
    payload: {},
  })
  expect((await listExecutionRunEvents("run")).map((event) => event.seq)).toEqual([0, 0, 1])
  expect((await getExecutionRun("run"))?.latestSnapshot?.revision).toBe(1)
})

it("observes legacy missing identities and tolerates absent and terminal runs", async () => {
  await createExecutionRun(seed({ actingIdentity: undefined }))
  expect(await observeActingAuthority("run", 0, "unattended-resume")).toEqual({
    ok: false,
    reason: "missing",
  })
  expect(await listExecutionRunEvents("run")).toHaveLength(1)
  expect(await observeActingAuthority("absent", 0, "child-launch")).toEqual({
    ok: false,
    reason: "missing",
  })
  expect(await getExecutionRun("absent")).toBeUndefined()
  expect(await listExecutionRunEvents("absent")).toEqual([
    expect.objectContaining({
      seq: 0,
      type: "authority.observed",
      visibility: "private",
      payload: expect.objectContaining({ reason: "missing" }),
    }),
  ])
  await getDb().executionRuns.update("run", { status: "completed" })
  await expect(observeActingAuthority("run", 0, "child-launch")).resolves.toEqual({
    ok: false,
    reason: "missing",
  })
})

it("replaces own preparation caps", async () => {
  await createExecutionRun(
    seed({
      authority: {
        schemaVersion: 1,
        caps: "explicit-v1" as const,
        permissionMode: "plan",
        tools: { deny: ["Bash"] },
      },
    })
  )
  await recordRunAuthority(
    "session",
    {
      schemaVersion: 1,
      permissionMode: "bypassPermissions",
      tools: { allow: ["Read"] },
      maxTurns: 3,
    },
    "run"
  )
  expect((await getExecutionRun("run"))?.authority).toEqual({
    schemaVersion: 1,
    caps: "explicit-v1",
    permissionMode: "bypassPermissions",
    tools: { allow: ["Read"] },
    maxTurns: 3,
  })
  await expect(recordRunAuthority("missing", { schemaVersion: 1 })).resolves.toBeUndefined()
})

it("detaches tenant data observations onto the current IM run and excludes projected siblings", async () => {
  const db = getDb()
  await db.sessions.put({
    id: "session",
    platformBinding: { platform: "lark", adapterId: "adapter", conversationKey: "chat" },
  } as never)
  await createExecutionRun(seed({ id: "older-run", updatedAt: 1 }))
  await createExecutionRun(seed({ id: "current-run", updatedAt: 2 }))
  await createExecutionRun(seed({ id: "projected-job", kind: "job", updatedAt: 3 }))
  await createExecutionRun(seed({ id: "completed-run", status: "completed", updatedAt: 4 }))
  expect(observeTenantServiceData("session", "adapter", "/im/v1/chats")).toBeUndefined()
  observeTenantServiceData("session", "adapter", "/im/v1/chats")
  observeTenantServiceData("session", "adapter", "/contact/v3/users")
  await waitFor(async () => expect(await listExecutionRunEvents("current-run")).toHaveLength(2))
  expect((await listExecutionRunEvents("current-run")).map((event) => event.payload)).toEqual(
    expect.arrayContaining([
      {
        mode: "observe",
        operation: "tenant-service-data",
        adapterId: "adapter",
        path: "/im/v1/chats",
      },
      {
        mode: "observe",
        operation: "tenant-service-data",
        adapterId: "adapter",
        path: "/contact/v3/users",
      },
    ])
  )
  expect(await listExecutionRunEvents("older-run")).toEqual([])
  expect(await listExecutionRunEvents("projected-job")).toEqual([])
  expect(await listExecutionRunEvents("completed-run")).toEqual([])
  expect((await getExecutionRun("current-run"))?.updatedAt).toBe(2)
  expect((await getExecutionRun("current-run"))?.currentRevision).toBe(0)
})

it.each([false, true])(
  "records tenant service identity with authority-only binding (deleted child: %s)",
  async (child) => {
    await getDb().sessions.put({
      id: "session",
      imAuthorityBinding: { platform: "lark", adapterId: "adapter", conversationKey: "topic" },
    } as never)
    await createExecutionRun(
      seed({
        sessionId: child ? "gone-child" : "session",
        ...recordedRunMetadata("external-event", { runId: "run" }),
      })
    )
    observeTenantServiceData(child ? "gone-child" : "session", "adapter", "lark-cli", {
      authoritySessionId: "session",
      executionRunId: "run",
    })
    await waitFor(async () =>
      expect(await listExecutionRunEvents("run")).toEqual([
        expect.objectContaining({
          payload: expect.objectContaining({
            operation: "tenant-service-data",
            adapterId: "adapter",
          }),
        }),
      ])
    )
  }
)

it("keeps a confirmed external child's narrower authority", async () => {
  const root = seed({
    id: "root",
    status: "completed",
    authority: { schemaVersion: 1, caps: "explicit-v1" as const, maxTurns: 10 },
    ...recordedRunMetadata("external-event", { runId: "root" }),
  })
  await createExecutionRun(root)
  await createExecutionRun(
    seed({
      id: "child",
      status: "completed",
      parentRunId: "root",
      ...recordedRunMetadata("child", {
        runId: "child",
        parent: root,
        authority: { schemaVersion: 1, caps: "explicit-v1" as const, maxTurns: 2 },
      }),
    })
  )
  const replay = await startToolExecutionRun("session", {
    confirmedSkill: { originRunId: "child", rootSessionId: "session", requester: principal },
  })
  expect(replay.authority?.maxTurns).toBe(2)
  expect((await resolveRunActingIdentity("session", replay.id))?.trigger).toBe("external-event")
  await finishToolExecutionRun(replay.id)
})

it("skips desktop/missing sessions and swallows an unavailable observation database", async () => {
  const db = getDb()
  await db.sessions.put({ id: "desktop" } as never)
  await createExecutionRun(seed({ sessionId: "desktop" }))
  const read = jest.spyOn(db.sessions, "get")
  observeTenantServiceData(undefined, "adapter", "/no-session")
  expect(read).not.toHaveBeenCalled()
  observeTenantServiceData("desktop", "adapter", "/desktop")
  observeTenantServiceData("missing", "adapter", "/missing")
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2))
  expect(await listExecutionRunEvents("run")).toEqual([])
  read.mockRejectedValueOnce(new Error("storage unavailable"))
  expect(observeTenantServiceData("broken", "adapter", "/data")).toBeUndefined()
  await waitFor(() => expect(read).toHaveBeenCalledWith("broken"))
  expect(await listExecutionRunEvents("run")).toEqual([])
  read.mockRestore()
})

it("returns before a stalled observation read and swallows journal write failures", async () => {
  const db = getDb()
  let release!: (value: undefined) => void
  const stalled = new Promise<undefined>((resolve) => {
    release = resolve
  })
  const read = jest.spyOn(db.sessions, "get").mockReturnValueOnce(stalled as never)
  try {
    expect(observeTenantServiceData("stalled", "adapter", "/data")).toBeUndefined()
    expect(read).not.toHaveBeenCalled()
    await Promise.resolve()
    expect(read).toHaveBeenCalledWith("stalled")
  } finally {
    release(undefined)
    read.mockRestore()
  }
  await db.sessions.put({ id: "session", platformBinding: { platform: "lark" } } as never)
  await createExecutionRun(seed())
  const write = jest
    .spyOn(db.executionRunEvents, "add")
    .mockRejectedValueOnce(new Error("journal unavailable"))
  try {
    expect(observeTenantServiceData("session", "adapter", "/data")).toBeUndefined()
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1))
    expect(await listExecutionRunEvents("run")).toEqual([])
    expect((await getExecutionRun("run"))?.currentRevision).toBe(0)
  } finally {
    write.mockRestore()
  }
})

it("resolves a terminal reply only with explicit delivery provenance and never borrows a live sibling", async () => {
  await createExecutionRun(seed({ id: "finished", status: "completed" }))
  expect(await resolveRunActingIdentity("session", "finished")).toBeUndefined()
  expect(await resolveRunActingIdentity("session", "finished", { delivery: true })).toEqual(
    identity
  )
  expect(await resolveRunActingIdentity("foreign", "finished", { delivery: true })).toBeUndefined()
  expect(await resolveRunActingIdentity("session", "missing", { delivery: true })).toBeUndefined()
})

it("keeps deferred jobs on the exact root after their origin completes and checks current requesters", async () => {
  const origin = await startToolExecutionRun("desktop", { localAuthorization: LOCAL_PERSON_RUN })
  const job = await startJobExecutionRun("held", { executionRunId: origin.id })
  await finishToolExecutionRun(origin.id)
  const { admitPersonalCredential } = await import("./personal-credential")
  expect(
    await admitPersonalCredential(
      { executionRunId: origin.id },
      { source: "github-user", person: { kind: "local-person" } }
    )
  ).toMatchObject({ ok: false })
  expect(
    await admitPersonalCredential(
      { executionRunId: job.id },
      { source: "github-user", person: { kind: "local-person" } }
    )
  ).toMatchObject({ ok: true })
  expect(job.actingIdentity?.rootRunId).toBe(origin.id)
  await recordAbsorbedRequester(origin.id, principal)
  expect(
    await admitPersonalCredential(
      { executionRunId: job.id },
      { source: "github-user", person: { kind: "local-person" } }
    )
  ).toMatchObject({ ok: false, reason: "multiple-requesters" })
})
it("admits an explicit standalone local run but refuses session mismatch, missing roots and terminal runs", async () => {
  const run = await startToolExecutionRun(undefined, { localAuthorization: LOCAL_PERSON_RUN })
  const { admitPersonalCredential } = await import("./personal-credential")
  expect(
    await admitPersonalCredential(
      { executionRunId: run.id },
      { source: "github-user", person: { kind: "local-person" } }
    )
  ).toMatchObject({ ok: true })
  expect(
    await admitPersonalCredential(
      { executionRunId: run.id, sessionId: "other" },
      { source: "github-user", person: { kind: "local-person" } }
    )
  ).toMatchObject({ ok: false })
  await getDb().executionRuns.update(run.id, {
    actingIdentity: { ...run.actingIdentity!, rootRunId: "missing" },
  })
  expect(
    await admitPersonalCredential(
      { executionRunId: run.id },
      { source: "github-user", person: { kind: "local-person" } }
    )
  ).toMatchObject({ ok: false })
})
it("cannot mint local job authority from an unknown or mismatched parent plus a Host symbol", async () => {
  const origin = await startToolExecutionRun("s", { localAuthorization: LOCAL_PERSON_RUN })
  await expect(
    startJobExecutionRun("unknown-parent", {
      sessionId: "other",
      executionRunId: origin.id,
      localAuthorization: LOCAL_PERSON_RUN,
    })
  ).rejects.toThrow("Job execution parent unavailable")
  expect(await getDb().executionRuns.get("execution:job:unknown-parent")).toBeUndefined()
})

it("retains source taint on a confirmation's new identity root", async () => {
  const source = await startToolExecutionRun("confirmation-source", {
    localAuthorization: LOCAL_PERSON_RUN,
  })
  const mark = { person: { kind: "local-person" as const }, source: "private-read", markedAt: 1 }
  await getDb().executionRuns.update(source.id, { personalMarks: [mark] })
  await finishToolExecutionRun(source.id)
  const replay = await startToolExecutionRun("confirmation-source", {
    confirmedSkill: {
      originRunId: source.id,
      rootSessionId: "confirmation-source",
      requester: principal,
    },
  })
  expect(replay.actingIdentity?.rootRunId).toBe(replay.id)
  expect(replay.personalMarks).toEqual([mark])
})

it("marks an unverifiable confirmation origin instead of minting clean content", async () => {
  const replay = await startToolExecutionRun("confirmation-source", {
    confirmedSkill: { rootSessionId: "confirmation-source", requester: principal },
  })
  expect(replay.personalMarks).toEqual([
    expect.objectContaining({ source: "unverified-confirmation-origin" }),
  ])
})

it.each(["schedule", "service"] as const)(
  "records %s work without converting its manual source into personal authority",
  async (automation) => {
    const run = await startJobExecutionRun(`automated-${automation}`, {
      automation,
      localAuthorization: LOCAL_PERSON_RUN,
    })
    expect(run.actingIdentity).toMatchObject({
      trigger: automation === "schedule" ? "schedule" : "external-event",
      lane: automation === "service" ? "service" : "legacy",
    })
    const { admitPersonalCredential } = await import("./personal-credential")
    expect(
      await admitPersonalCredential(
        { executionRunId: run.id },
        { source: "lark-user", person: { kind: "local-person" } }
      )
    ).toMatchObject({ ok: false })
  }
)

it("inherits a marked parent's provenance without transferring taint to a later root", () => {
  const personalMarks = [
    { person: { kind: "local-person" as const }, source: "mcp-oauth", markedAt: 5 },
  ]
  const parent = { ...seed(), personalMarks }
  const child = recordedRunMetadata("child", { runId: "new-child", parent })
  expect(child.personalMarks).toEqual(personalMarks)
  expect(child.personalMarks).not.toBe(personalMarks)
  expect(recordedRunMetadata("local", { runId: "later-root" }).personalMarks).toBeUndefined()
})

it("H4: the run boundary primes the synchronous egress snapshot", async () => {
  const { personalEgressCachedFenced } = await import("./personal-egress")
  const run = await startToolExecutionRun("cache-boundary", {
    localAuthorization: LOCAL_PERSON_RUN,
  })
  expect(personalEgressCachedFenced({ executionRunId: run.id })).toBe(false)
})

it("R2: correlated unknown content never becomes a background egress context", async () => {
  const { toolCallEgressRunId } = await import("./acting-authority")
  bindToolCallRun("egress-correlation", "turn", "producer", "attempt")
  expect(toolCallEgressRunId("egress-correlation", "turn", "attempt")).toBe("producer")
  expect(toolCallEgressRunId("egress-correlation", "turn", "wrong-attempt")).toBe(
    "unresolved-tool-producer"
  )
  expect(toolCallEgressRunId("background")).toBeUndefined()
})

it("a turn that runs elsewhere names its content without lending its tools authority", async () => {
  const { bindToolCallEgressRun, toolCallEgressRunId, toolCallExecutionRunId } =
    await import("./acting-authority")
  bindToolCallEgressRun("paired-egress", "turn", "own-run", "a1")
  // The send binds no authority for a turn a paired Host runs.
  bindToolCallRun("paired-egress", "turn", undefined, "a1")
  expect(toolCallEgressRunId("paired-egress", "turn", "a1")).toBe("own-run")
  expect(toolCallExecutionRunId("paired-egress", "turn", "a1")).toBe("")
  expect(toolCallEgressRunId("paired-egress", "turn", "a2")).toBe("unresolved-tool-producer")

  // Two runs behind one attempt say nothing certain about its content.
  bindToolCallEgressRun("paired-egress", "turn", "other-run", "a1")
  expect(toolCallEgressRunId("paired-egress", "turn", "a1")).toBe("unresolved-tool-producer")

  // A turn that runs here is named by the run its tools act under.
  bindToolCallRun("paired-egress", "local", "acting-run", "a1")
  bindToolCallEgressRun("paired-egress", "local", "own-run", "a1")
  expect(toolCallEgressRunId("paired-egress", "local", "a1")).toBe("acting-run")
})

it("admits an authority-capped child job atomically inside an owning queue transaction", async () => {
  const parent = await startToolExecutionRun("atomic-parent", {
    localAuthorization: LOCAL_PERSON_RUN,
    authority: { schemaVersion: 1, caps: "explicit-v1" as const, maxTurns: 2 },
  })
  const db = getDb()
  await db.transaction(
    "rw",
    db.executionRuns,
    db.executionRunEvents,
    db.notificationProjectionWork,
    async () => {
      const child = await startJobExecutionRun("atomic-child", {
        sessionId: "atomic-parent",
        executionRunId: parent.id,
      })
      expect(child).toMatchObject({ parentRunId: parent.id, authority: { maxTurns: 2 } })
      await db.executionRuns.update(child.id, { title: "Queue committed" })
    }
  )
  expect(await db.executionRuns.get("execution:job:atomic-child")).toMatchObject({
    title: "Queue committed",
    authority: { maxTurns: 2 },
  })
})

it("persists projectId from explicit option or parent without auto-inheriting parent initiator", async () => {
  await createExecutionRun({
    ...seed(),
    id: "bot-parent-proj",
    kind: "bot",
    projectId: "proj-parent",
    initiator: { platformIdentityId: "external-webhook-user", displayName: "Stranger" },
  })
  const inherited = await startToolExecutionRun("s-proj", {
    parentRunId: "bot-parent-proj",
  })
  expect(inherited.projectId).toBe("proj-parent")
  expect(inherited.initiator).toBeUndefined()

  const explicit = await startToolExecutionRun("s-proj-2", {
    parentRunId: "bot-parent-proj",
    projectId: "proj-explicit",
  })
  expect(explicit.projectId).toBe("proj-explicit")
  expect(explicit.initiator).toBeUndefined()
})

it("names the conversation of a run that opened before it had one", async () => {
  await startToolExecutionRun(undefined, { runId: "execution:attempt-1" })
  await bindToolExecutionRunSession("execution:attempt-1", "attempt-session")
  expect((await getExecutionRun("execution:attempt-1"))?.sessionId).toBe("attempt-session")
  expect(activeToolExecutionRunId("attempt-session")).toBe("execution:attempt-1")
  await expect(
    bindToolExecutionRunSession("execution:attempt-1", "another-session")
  ).rejects.toThrow(/another conversation/)
  await finishToolExecutionRun("execution:attempt-1")
  expect(activeToolExecutionRunId("attempt-session")).toBeUndefined()
  // An ended run executes nothing, so no conversation points at it.
  await bindToolExecutionRunSession("execution:attempt-1", "attempt-session")
  expect(activeToolExecutionRunId("attempt-session")).toBeUndefined()
})
