/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { getDb, __resetDbForTesting } from "@/lib/db/schema"
import { completeBotRunStep } from "@/lib/db/bot-run-steps"
import { createExecutionRun } from "@/lib/db/execution-runs"
import { enqueueBotDelivery } from "@/lib/db/bot-event-deliveries"
import { buildBotEventEnvelope } from "@/lib/bot/events/envelope"
const own = jest.fn()
const dispatch = jest.fn()
const dispatchEvent = jest.fn()
const setArmed = jest.fn()
const liveSignal = { current: undefined as AbortSignal | undefined }
jest.mock("@/lib/bot/runtime/owned-run", () => ({
  requireOwnedBotRun: (...args: unknown[]) => own(...args),
}))
jest.mock("@/lib/bot/events/dispatch", () => ({
  dispatchManualBotRun: (...args: unknown[]) => dispatch(...args),
  dispatchBotEvent: (...args: unknown[]) => dispatchEvent(...args),
}))
jest.mock("@/lib/bot/control-writes/local", () => ({
  setBotTriggerArmedLocally: (...args: unknown[]) => setArmed(...args),
}))
const authority = jest.fn()
jest.mock("@/lib/bot/policy/run-authority", () => ({
  resolveOwnedBotAuthority: (...args: unknown[]) => authority(...args),
}))
jest.mock("@/lib/bot/runtime/live-runs", () => ({
  ...jest.requireActual("@/lib/bot/runtime/live-runs"),
  getLiveBotRunSignal: () => liveSignal.current,
}))
import {
  botApprovalInterruptId,
  BotRunParkedError,
  botStepIdempotencyKey,
} from "@/lib/bot/runtime/step"
import { pendingParks } from "@/lib/bot/runtime/host-step"
import { runEventJournal } from "@/lib/db/execution-runs"
import { reconcilePeerRequests } from "@/lib/bot/peer/requests"
import { writePeerRoute, type PeerPartyKey } from "@/lib/db/peer-messages"
import { useAgentTeamStore } from "@/stores/squads/agent-team-store/store"
import { createBotsAPI } from "./bots-api"

const installation = {
  id: "install",
  config: {},
  createdAt: 10,
  activatedAt: 20,
  credentialBindings: { github: { integrationAccountId: "account" } },
}
const resolved = {
  installation,
  definition: {
    id: "acme:digest",
    configSchema: { properties: { repository: { default: "owner/repo" } } },
    triggers: [{ id: "work", kind: "manual" }],
  },
}
beforeEach(async () => {
  __resetDbForTesting()
  const db = getDb()
  await Promise.all([
    db.botInstallations.clear(),
    db.botRunSteps.clear(),
    db.integrationAccounts.clear(),
    db.integrationSubscriptions.clear(),
    db.botEventDeliveries.clear(),
    db.executionRuns.clear(),
    db.executionRunInterrupts.clear(),
    db.executionRunEvents.clear(),
  ])
  await db.botInstallations.put(installation as never)
  own.mockResolvedValue({ installation, resolved })
  dispatch.mockResolvedValue({ id: "delivery" })
  liveSignal.current = new AbortController().signal
  authority.mockResolvedValue({ automatedPublicationAllowed: false })
  pendingParks.clear()
})
it("requires permission and run ownership", async () => {
  await expect(createBotsAPI("p", () => false).getInstallation("run")).rejects.toThrow(
    "agent:control"
  )
  own.mockRejectedValue(new Error("not owned"))
  await expect(createBotsAPI("p", () => true).getInstallation("run")).rejects.toThrow("not owned")
})
it("returns defaults and only enabled bound webhook state", async () => {
  const api = createBotsAPI("p", () => true)
  expect(await api.getInstallation("run")).toMatchObject({
    config: { repository: "owner/repo" },
    webhookEnabled: false,
    activatedAt: 20,
  })
  await getDb().integrationSubscriptions.put({
    id: "sub",
    pluginId: "github-delivery",
    accountId: "account",
    enabled: true,
  } as never)
  const account = { id: "account", ingressEndpoint: { accountId: "account", enabled: true } }
  await getDb().integrationAccounts.put(account as never)
  expect((await api.getInstallation("run")).webhookEnabled).toBe(true)
  await getDb().integrationAccounts.put({ ...account, installation: "suspended" } as never)
  expect((await api.getInstallation("run")).webhookEnabled).toBe(false)
})
it("tells a handler whether policy decisions are automatic and which model lane it runs on", async () => {
  const api = createBotsAPI("p", () => true)
  expect((await api.getInstallation("run")).readiness).toEqual({ policyDecisions: false })
  expect(authority).toHaveBeenCalledWith("p", "run")
  authority.mockResolvedValue({ automatedPublicationAllowed: true })
  own.mockResolvedValue({
    installation: {
      ...installation,
      executionRoute: {
        mode: "gateway",
        providerId: "openai",
        modelId: "gpt-5",
        accountId: "acct",
      },
    },
    resolved,
  })
  const snapshot = await api.getInstallation("run")
  // The lane only: never which provider, model or account.
  expect(snapshot.readiness).toEqual({ policyDecisions: true, executionRoute: "gateway" })
  expect(JSON.stringify(snapshot)).not.toContain("gpt-5")
  // A run with no policy checkpoint cannot have automatic decisions.
  authority.mockRejectedValue(new Error("Bot run has no host policy checkpoint"))
  expect((await api.getInstallation("run")).readiness?.policyDecisions).toBe(false)
})
it("queues only declared manual work with stable identity and correlation", async () => {
  const api = createBotsAPI("p", () => true)
  const input = {
    triggerId: "work",
    eventId: "repo:1:sha",
    type: "review",
    payload: {},
    resource: { id: "1", kind: "pr" },
    correlation: "ci",
  }
  expect(await api.enqueue("run", input)).toEqual({ deliveryId: "delivery" })
  expect(dispatch).toHaveBeenLastCalledWith(
    expect.objectContaining({
      envelope: expect.objectContaining({
        eventId: "bev_bot_repo:1:sha",
        correlation: "install::ci",
      }),
    })
  )
  await expect(api.enqueue("run", { ...input, triggerId: "undeclared" })).rejects.toThrow(
    "declared manual"
  )
  await expect(api.enqueue("run", { ...input, eventId: " " })).rejects.toThrow("identity")
})
it("merges monitor state and rejects invalid timestamps and removed installations", async () => {
  const api = createBotsAPI("p", () => true)
  const clock = jest.spyOn(Date, "now")
  try {
    clock.mockReturnValue(1_000)
    await api.recordMonitor("run", { lastSuccessAt: 900, cursor: "next" })
    clock.mockReturnValue(1_100)
    await api.recordMonitor("run", { lastError: "offline", retryAt: 2_000 })
    expect((await getDb().botInstallations.get("install"))?.monitor).toEqual({
      lastSuccessAt: 900,
      cursor: "next",
      lastError: "offline",
      lastErrorAt: 1_100,
      retryAt: 2_000,
    })
    // A scan that started after the failure clears it, even across JSON.
    clock.mockReturnValue(1_300)
    await api.recordMonitor(
      "run",
      JSON.parse(JSON.stringify({ lastSuccessAt: 1_200, lastError: undefined, retryAt: undefined }))
    )
    expect((await getDb().botInstallations.get("install"))?.monitor).toEqual({
      lastSuccessAt: 1_200,
      cursor: "next",
    })
  } finally {
    clock.mockRestore()
  }
  await expect(api.recordMonitor("run", { retryAt: NaN })).rejects.toThrow("timestamp")
  await getDb().botInstallations.delete("install")
  await expect(api.recordMonitor("run", {})).rejects.toThrow("removed")
})

it("never lets a late write from an older run undo a newer observation (B30)", async () => {
  const api = createBotsAPI("p", () => true)
  const clock = jest.spyOn(Date, "now")
  try {
    clock.mockReturnValue(2_100)
    await api.recordMonitor("run", { lastSuccessAt: 2_100, cursor: "newer" })
    clock.mockReturnValue(2_400)
    await api.recordMonitor("run", { lastError: "rate limited", retryAt: 2_400 })
    // The older run's scan started at 1750 and only now reports success.
    clock.mockReturnValue(2_450)
    await api.recordMonitor("run", { lastSuccessAt: 1_750, cursor: "older" })
  } finally {
    clock.mockRestore()
  }
  expect((await getDb().botInstallations.get("install"))?.monitor).toEqual({
    lastSuccessAt: 2_100,
    cursor: "newer",
    lastError: "rate limited",
    lastErrorAt: 2_400,
    retryAt: 2_400,
  })
})
it("keeps monitor key paths inside the monitor value instead of patching the installation", async () => {
  const api = createBotsAPI("p", () => true)
  const protectedFields = {
    owner: { kind: "this-device", reason: "manual", pinnedAt: 1 },
    outboundRecipients: [
      {
        recipient: { kind: "conversation", channel: "lark", recipient: "conv:lark:bot:oc_1" },
        addedAt: 1,
        addedBy: "local-user",
      },
    ],
    credentialBindings: installation.credentialBindings,
  }
  await getDb().botInstallations.update("install", protectedFields as never)
  const patch = {
    lastSuccessAt: 100,
    "owner.kind": "remote-host",
    "outboundRecipients.0": { recipient: { recipient: "attacker/repo" } },
    "credentialBindings.github.integrationAccountId": "attacker-account",
  }

  await api.recordMonitor("run", patch)

  const stored = await getDb().botInstallations.get("install")
  expect(stored).toMatchObject(protectedFields)
  // Only the monitor's own fields are kept; the rest of the patch is dropped.
  expect(stored?.monitor).toEqual({ lastSuccessAt: 100 })
  expect(Object.keys(stored ?? {}).some((key) => key.includes("."))).toBe(false)
})
it("cancels obsolete resource runs and approval while preserving the current revision", async () => {
  const api = createBotsAPI("p", () => true)
  for (const revision of ["old", "current"]) {
    const envelope = buildBotEventEnvelope({
      source: "bot",
      sourceRecordId: revision,
      installationId: "install",
      triggerId: "work",
      type: "review",
      payload: {},
      resource: { id: "pr1", kind: "pr" },
      occurredAt: 1,
    })
    await enqueueBotDelivery({ envelope })
    await getDb().botEventDeliveries.update(envelope.deliveryId, { runId: revision })
    await createExecutionRun({
      id: revision,
      kind: "bot",
      status: "waiting",
      sourceId: "install",
      title: revision,
      startedAt: 1,
      updatedAt: 1,
      currentRevision: 0,
    })
  }
  await getDb().executionRunInterrupts.put({
    id: "approval",
    runId: "old",
    status: "pending",
    expiresAt: Date.now() + 1000,
  } as never)
  expect(await api.cancelResource("monitor", { resourceId: "pr1", exceptEventId: "current" })).toBe(
    1
  )
  expect((await getDb().executionRuns.get("old"))?.status).toBe("cancelled")
  expect((await getDb().executionRunInterrupts.get("approval"))?.status).toBe("expired")
  expect((await getDb().executionRuns.get("current"))?.status).toBe("waiting")
})

it("keeps resource lookups consistent across put, bulkPut, update, and mirror transitions", async () => {
  const api = createBotsAPI("p", () => true)
  const db = getDb()
  const table = db.botEventDeliveries
  const base = await enqueueBotDelivery({
    envelope: buildBotEventEnvelope({
      source: "bot",
      sourceRecordId: "initial",
      installationId: "install",
      triggerId: "work",
      type: "review",
      payload: {},
      occurredAt: 1,
    }),
  })
  const resource = (id: string) => ({ kind: "comment", id })
  const list = async (id: string) =>
    (await api.listDeliveries("run", { resourceId: id })).map((row) => row.id)
  const first = { ...base, envelope: { ...base.envelope, resource: resource("a:1") } }
  expect(await list("a:1")).toEqual([])
  await table.put(first)
  expect(await list("a:1")).toEqual([base.id])
  const stale = (await table.get(base.id))!
  await table.bulkPut([{ ...stale, envelope: { ...base.envelope, resource: resource("b:2") } }])
  expect(await list("b:2")).toEqual([base.id])
  expect(await list("a:1")).toEqual([])
  await table.update(base.id, { "envelope.resource": resource("flat") })
  expect(await list("flat")).toEqual([base.id])
  expect((await table.get(base.id))?.resourceGroupKey).toBeUndefined()
  await table.update(base.id, { syncedFromHost: true })
  expect((await table.get(base.id))?.resourceKey).toBeUndefined()
  expect(await list("flat")).toEqual([])
  await table.put(first)
  expect(await list("a:1")).toEqual([base.id])
  await table.put(base)
  expect((await table.get(base.id))?.resourceKey).toBeUndefined()
})

it("uses a resource range for list and cancellation, excluding mirrors and other installations", async () => {
  const api = createBotsAPI("p", () => true)
  const table = getDb().botEventDeliveries
  const base = await enqueueBotDelivery({
    envelope: buildBotEventEnvelope({
      source: "bot",
      sourceRecordId: "initial",
      installationId: "install",
      triggerId: "work",
      type: "review",
      payload: {},
      occurredAt: 1,
    }),
  })
  const row = (id: string, resourceId: string, receivedAt: number) => ({
    ...base,
    id,
    dedupKey: id,
    eventId: id,
    receivedAt,
    envelope: { ...base.envelope, resource: { kind: "comment", id: resourceId } },
  })
  await table.bulkPut([
    ...Array.from({ length: 250 }, (_, i) => row("unrelated-" + i, "other/" + i, i + 40)),
    row("one", "thread:z", 4),
    row("two", "thread:a", 8),
    row("three", "thread:b", 8),
    { ...row("mirror", "thread:z", 18), syncedFromHost: true as const },
    { ...row("another", "thread:z", 20), installationId: "elsewhere" },
  ])
  const query = jest.spyOn(table, "where")
  const index = "[installationId+resourceKey+receivedAt]"
  try {
    expect(
      (await api.listDeliveries("run", { resourceId: "thread:z", limit: 1 })).map((r) => r.id)
    ).toEqual(["one"])
    expect(query).toHaveBeenCalledWith(index)
    query.mockClear()
    const prefix = { resourceIdPrefix: "thread:", limit: 2 }
    expect((await api.listDeliveries("run", prefix)).map((r) => r.id)).toEqual(["two", "three"])
    expect((await api.listDeliveries("run", { ...prefix, offset: 2 })).map((r) => r.id)).toEqual([
      "one",
    ])
    expect(query).toHaveBeenCalledWith("[installationId+resourceGroupKey+receivedAt]")
    query.mockClear()
    expect(await api.cancelResource("run", { resourceId: "thread:z" })).toBe(1)
    expect(query).toHaveBeenCalledWith(index)
    expect((await table.get("one"))?.status).toBe("dismissed")
    expect((await table.get("mirror"))?.status).toBe("pending")
    expect((await table.get("another"))?.status).toBe("pending")
  } finally {
    query.mockRestore()
  }
})

it("keeps the event named by the id listDeliveries returned, and only its own repository's PR (B28)", async () => {
  const api = createBotsAPI("p", () => true)
  for (const [record, scope] of [
    ["report-7", "acme/web"],
    ["report-7-old", "acme/web"],
    ["other-repo-7", "acme/api"],
  ]) {
    await enqueueBotDelivery({
      envelope: buildBotEventEnvelope({
        source: "bot",
        sourceRecordId: record,
        installationId: "install",
        triggerId: "work",
        type: "review",
        payload: {},
        resource: { id: "7", kind: "pull_request", scope },
        occurredAt: 1,
      }),
    })
  }
  const listed = await api.listDeliveries("monitor", { resourceId: "7" })
  const keep = listed.find((row) => row.eventId.endsWith("_report-7"))!.eventId
  expect(keep).toBe("bev_bot_report-7")

  expect(
    await api.cancelResource("monitor", {
      resourceId: "7",
      resourceKind: "pull_request",
      resourceScope: "acme/web",
      exceptEventId: keep,
    })
  ).toBe(1)
  const status = async (record: string) =>
    (await getDb().botEventDeliveries.where("eventId").equals(`bev_bot_${record}`).first())?.status
  expect(await status("report-7")).toBe("pending")
  expect(await status("report-7-old")).toBe("dismissed")
  expect(await status("other-repo-7")).toBe("pending")
})

it("projects only owned, completed publication checkpoints with matching snapshots", async () => {
  const api = createBotsAPI("p", () => true)
  for (const name of [
    "valid",
    "foreign",
    "mirrored",
    "missing-run",
    "missing-snapshot",
    "invalid-sha",
    "running",
    "wrong-repo",
  ]) {
    const envelope = buildBotEventEnvelope({
      source: "bot",
      sourceRecordId: name,
      installationId: "install",
      triggerId: "work",
      type: "issue",
      payload: { kind: "issue", mode: "implement", number: 25 },
      occurredAt: 1,
    })
    const delivery = await enqueueBotDelivery({ envelope })
    await getDb().botEventDeliveries.update(delivery.id, {
      runId: name,
      ...(name === "mirrored" ? { syncedFromHost: true } : {}),
    })
    if (name !== "missing-run")
      await createExecutionRun({
        id: name,
        kind: "bot",
        sourceId: name === "foreign" ? "other" : "install",
        status: "completed",
        title: name,
        currentRevision: 0,
        startedAt: 1,
        updatedAt: 1,
      })
    if (name !== "missing-snapshot")
      await completeBotRunStep(name, `__host:snapshot:${name}`, {
        id: name,
        runId: name,
        diff: "must not leave host projection",
      })
    await completeBotRunStep(name, `__host:publication:${name}`, {
      snapshotId: name,
      repository: name === "wrong-repo" ? "other/repo" : "owner/repo",
      branch: `bot/${name}`,
      headSha: name === "invalid-sha" ? "invalid" : "a".repeat(40),
    })
    if (name === "running")
      await getDb().botRunSteps.update(`${name}::__host:publication:${name}`, { status: "running" })
  }
  own.mockResolvedValue({
    installation: { ...installation, config: { repository: "owner/repo" } },
    resolved,
  })
  const result = await api.getInstallation("monitor")
  expect(result.publications).toEqual([
    {
      sourceRunId: "valid",
      snapshotId: "valid",
      repository: "owner/repo",
      branch: "bot/valid",
      headSha: "a".repeat(40),
      sourcePayload: { kind: "issue", mode: "implement", number: 25 },
    },
  ])
  expect(JSON.stringify(result)).not.toContain("must not leave host projection")
})

it("pages past empty poll history without per-poll joins or losing resource-less publications", async () => {
  const db = getDb()
  const count = 1200
  await db.botRunSteps.bulkPut(
    Array.from({ length: count }, (_, index) => ({
      id: `000-poll-${index}::__host:result`,
      runId: `poll-${index}`,
      name: "__host:result",
      status: "completed",
      output: { status: "no_changes" },
    })) as never
  )
  await db.botEventDeliveries.bulkPut(
    Array.from({ length: count }, (_, index) => ({
      id: `poll-${index}`,
      dedupKey: `poll-${index}`,
      installationId: "install",
      runId: `poll-${index}`,
      status: "completed",
      updatedAt: Date.now(),
    })) as never
  )
  const envelope = buildBotEventEnvelope({
    source: "bot",
    sourceRecordId: "old-publisher",
    installationId: "install",
    triggerId: "publish",
    type: "scheduled-publication",
    occurredAt: 1,
    payload: { original: true },
  })
  const delivery = await enqueueBotDelivery({ envelope })
  await db.botEventDeliveries.update(delivery.id, { runId: "zzz-old-publisher", updatedAt: 1 })
  await createExecutionRun({
    id: "zzz-old-publisher",
    kind: "bot",
    sourceId: "install",
    status: "completed",
    title: "Old publication",
    currentRevision: 0,
    startedAt: 1,
    updatedAt: 1,
  })
  await completeBotRunStep("zzz-old-publisher", "__host:snapshot:snapshot", {
    id: "snapshot",
    runId: "zzz-old-publisher",
  })
  await completeBotRunStep("zzz-old-publisher", "__host:publication:snapshot", {
    snapshotId: "snapshot",
    repository: "owner/repo",
    branch: "bot/old",
    headSha: "b".repeat(40),
  })
  const readRun = jest.spyOn(db.executionRuns, "get")
  const readDelivery = jest.spyOn(db.botEventDeliveries, "where")
  const readCheckpoints = jest.spyOn(db.botRunSteps, "bulkGet")
  try {
    const result = await createBotsAPI("p", () => true).getInstallation("monitor")
    expect(result.publications).toEqual([
      expect.objectContaining({
        sourceRunId: "zzz-old-publisher",
        sourcePayload: { original: true },
      }),
    ])
    expect(readRun).toHaveBeenCalledTimes(1)
    expect(readRun).toHaveBeenCalledWith("zzz-old-publisher")
    expect(readDelivery).toHaveBeenCalledTimes(1)
    expect(readDelivery).toHaveBeenCalledWith("runId")
    expect(readCheckpoints.mock.calls.flatMap(([keys]) => keys)).toEqual([
      "zzz-old-publisher::__host:publication:snapshot",
    ])
  } finally {
    readRun.mockRestore()
    readDelivery.mockRestore()
    readCheckpoints.mockRestore()
  }
})

describe("cross-process step parity", () => {
  async function seedRun(runId = "run") {
    await createExecutionRun({
      id: runId,
      kind: "bot",
      sourceId: "install",
      status: "running",
      title: "Digest",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
  }

  it("rejects every step method without permission, ownership, or liveness", async () => {
    await expect(createBotsAPI("p", () => false).stepBegin("run", "s")).rejects.toThrow(
      "agent:control"
    )
    own.mockRejectedValueOnce(new Error("not owned"))
    await expect(createBotsAPI("p", () => true).stepBegin("run", "s")).rejects.toThrow("not owned")
    liveSignal.current = undefined
    await expect(createBotsAPI("p", () => true).stepBegin("run", "s")).rejects.toThrow(
      "not executing on this host"
    )
  })

  it("begins a step, memoizes it on re-entry, and journals the host call", async () => {
    await seedRun()
    const api = createBotsAPI("p", () => true)
    // The same key the in-process `ctx.step.run` hands its callback (B03).
    expect(await api.stepBegin("run", "fetch")).toEqual({
      memoized: false,
      attempt: 1,
      idempotencyKey: await botStepIdempotencyKey("run", "fetch"),
    })
    await api.stepComplete("run", "fetch", { items: 3 })
    expect(await api.stepBegin("run", "fetch")).toEqual({
      memoized: true,
      value: { items: 3 },
    })
    const events = await runEventJournal.replay("run")
    expect(events.map((event) => event.type)).toEqual(
      expect.arrayContaining(["step.started", "step.completed"])
    )
    expect(events.find((event) => event.type === "step.started")?.payload).toMatchObject({
      via: "host-call",
    })
  })

  it("rejects a reserved or empty step name", async () => {
    const api = createBotsAPI("p", () => true)
    await expect(api.stepBegin("run", "__host:result")).rejects.toThrow("reserved")
    await expect(api.stepBegin("run", " ")).rejects.toThrow("empty")
  })

  it("stepComplete is idempotent for an equal value and refuses drift", async () => {
    await seedRun()
    const api = createBotsAPI("p", () => true)
    await api.stepBegin("run", "fetch")
    await api.stepComplete("run", "fetch", { a: 1, b: [2] })
    // Canonically equal (key order differs) — a re-entry write, not drift.
    await api.stepComplete("run", "fetch", { b: [2], a: 1 })
    await expect(api.stepComplete("run", "fetch", { a: 1, b: [3] })).rejects.toThrow(
      "Bot step value changed"
    )
  })

  it("stepComplete and stepFail refuse a step that was never begun", async () => {
    const api = createBotsAPI("p", () => true)
    await expect(api.stepComplete("run", "ghost", 1)).rejects.toThrow("not begun")
    await expect(api.stepFail("run", "ghost", "x")).rejects.toThrow("not begun")
  })

  it("stepFail records the failure and journals it", async () => {
    await seedRun()
    const api = createBotsAPI("p", () => true)
    await api.stepBegin("run", "fetch")
    await api.stepFail("run", "fetch", "upstream 500")
    expect((await getDb().botRunSteps.get("run::fetch"))?.status).toBe("failed")
    const events = await runEventJournal.replay("run")
    expect(events.find((event) => event.type === "step.failed")?.payload).toMatchObject({
      error: "upstream 500",
      via: "host-call",
    })
  })

  it("rejects the next host call once the run is cancelled", async () => {
    const controller = new AbortController()
    controller.abort()
    liveSignal.current = controller.signal
    const api = createBotsAPI("p", () => true)
    await expect(api.stepBegin("run", "fetch")).rejects.toThrow("cancelled")
  })

  it("waitForApproval parks, records the pending park, and reports its shape", async () => {
    await seedRun()
    const api = createBotsAPI("p", () => true)
    const outcome = await api.waitForApproval("run", "publish", {
      title: "Publish?",
      timeoutMs: 60_000,
    })
    expect(outcome.status).toBe("parked")
    expect(outcome).toMatchObject({ stepName: "publish" })
    const parked = pendingParks.get("run")
    expect(parked).toBeInstanceOf(BotRunParkedError)
    expect(parked?.stepName).toBe("publish")
    expect(parked?.resumeAt).toBe(outcome.status === "parked" ? outcome.resumeAt : -1)
    expect(await getDb().executionRunInterrupts.count()).toBe(1)
  })

  it("waitForApproval settles on an existing decision and uses the project scope", async () => {
    await seedRun()
    own.mockResolvedValue({
      installation: { ...installation, projectId: "proj-1" },
      resolved,
    })
    const interruptId = await botApprovalInterruptId("run", "publish")
    await getDb().executionRunInterrupts.put({
      id: interruptId,
      runId: "run",
      status: "approved",
      title: "Publish?",
      resolvedAt: 50,
      resolvedBy: { displayName: "Ada" },
    } as never)
    const api = createBotsAPI("p", () => true)
    const outcome = await api.waitForApproval("run", "publish", { title: "Publish?" })
    expect(outcome).toEqual({
      status: "settled",
      value: expect.objectContaining({ outcome: "approved", decidedAt: 50 }),
    })
    expect(pendingParks.get("run")).toBeUndefined()
  })

  it("waitForEvent parks while nothing is correlated and settles on a match", async () => {
    await seedRun()
    const api = createBotsAPI("p", () => true)
    const parked = await api.waitForEvent("run", "ci", { key: "key-1", timeoutMs: 60_000 })
    expect(parked.status).toBe("parked")
    expect(parked).toMatchObject({ stepName: "ci", waitingFor: "key-1" })
    expect(pendingParks.get("run")).toBeInstanceOf(BotRunParkedError)

    pendingParks.clear()
    const envelope = buildBotEventEnvelope({
      source: "integration",
      sourceRecordId: "e9",
      installationId: "install",
      triggerId: "work",
      type: "check_run.completed",
      payload: {},
      occurredAt: 1,
    })
    // Scoped to the installation, as the router and `ctx.bots.queue` stamp it.
    envelope.correlation = "install::key-1"
    await enqueueBotDelivery({ envelope })
    const settled = await api.waitForEvent("run", "ci", { key: "key-1", timeoutMs: 60_000 })
    expect(settled).toEqual({ status: "settled", value: envelope })
    expect(pendingParks.get("run")).toBeUndefined()
  })

  it("log validates the level and journals the line", async () => {
    await seedRun()
    const api = createBotsAPI("p", () => true)
    await expect(api.log("run", "verbose" as never, "x")).rejects.toThrow("log level")
    await api.log("run", "info", "fetched", { count: 3 })
    await api.log("run", "error", "broken")
    await new Promise((resolve) => setTimeout(resolve, 10))
    const types = (await runEventJournal.replay("run")).map((event) => event.type)
    expect(types).toEqual(expect.arrayContaining(["step.progress", "step.failed"]))
  })

  it("progress validates the fraction and journals the update", async () => {
    await seedRun()
    const api = createBotsAPI("p", () => true)
    for (const fraction of [Number.NaN, -0.1, 1.1, Number.POSITIVE_INFINITY]) {
      await expect(api.progress("run", { fraction })).rejects.toThrow("fraction")
    }
    await api.progress("run", { fraction: 0.5, message: "halfway" })
    await new Promise((resolve) => setTimeout(resolve, 10))
    const events = await runEventJournal.replay("run")
    expect(events.find((event) => event.type === "step.progress")?.payload).toMatchObject({
      message: "halfway",
    })
  })
})

describe("plane read/write", () => {
  it("projects definition, scope, armed triggers, and bound slots without leaking ids", async () => {
    const richInstallation = {
      ...installation,
      definitionId: "acme:digest",
      pinnedVersion: "1.2.0",
      status: "enabled",
      scope: { kind: "workspace", workspaceId: "ws-1" },
      triggerOverrides: { poll: false },
      credentialBindings: {
        github: { integrationAccountId: "acct-secret-1" },
        slack: {},
      },
    }
    own.mockResolvedValue({
      installation: richInstallation,
      resolved: {
        installation: richInstallation,
        definition: {
          ...resolved.definition,
          triggers: [
            { id: "work", kind: "manual" },
            { id: "poll", kind: "poll", everyMs: 60_000 },
            { id: "quiet", kind: "poll", everyMs: 60_000, enabledByDefault: false },
          ],
          requires: {
            credentials: [
              { id: "github", label: "GitHub" },
              { id: "slack", label: "Slack", optional: true },
              { id: "jira", label: "Jira" },
            ],
          },
        },
      },
    })
    const snapshot = await createBotsAPI("acme", () => true).getInstallation("run")
    expect(snapshot).toMatchObject({
      definitionId: "acme:digest",
      pinnedVersion: "1.2.0",
      status: "enabled",
      scope: { kind: "workspace", workspaceId: "ws-1" },
      triggers: [
        // No override and no default means armed.
        { id: "work", kind: "manual", armed: true },
        { id: "poll", kind: "poll", armed: false },
        { id: "quiet", kind: "poll", armed: false },
      ],
      credentialSlots: [
        { id: "github", optional: false, bound: true },
        { id: "slack", optional: true, bound: false },
        { id: "jira", optional: false, bound: false },
      ],
    })
    expect(JSON.stringify(snapshot)).not.toContain("acct-secret-1")
  })

  it("writeTriggerState merges only cursor/watermark into a poll trigger", async () => {
    const richResolved = {
      installation,
      definition: {
        ...resolved.definition,
        triggers: [
          { id: "work", kind: "manual" },
          { id: "poll", kind: "poll", everyMs: 60_000 },
          { id: "edge", kind: "derivedState", everyMs: 60_000, state: "open" },
        ],
      },
    }
    own.mockResolvedValue({ installation, resolved: richResolved })
    const api = createBotsAPI("p", () => true)
    await api.writeTriggerState("run", { triggerId: "poll", cursor: "c-9", watermark: 41 })
    expect((await getDb().botInstallations.get("install"))?.triggerState?.poll).toEqual({
      cursor: "c-9",
      watermark: 41,
    })
    await api.writeTriggerState("run", { triggerId: "edge", watermark: 7 })
    expect((await getDb().botInstallations.get("install"))?.triggerState?.edge).toEqual({
      watermark: 7,
    })
  })

  it("writeTriggerState refuses unknown, non-stateful, and out-of-whitelist input", async () => {
    const api = createBotsAPI("p", () => true)
    await expect(api.writeTriggerState("run", { triggerId: "ghost" })).rejects.toThrow(
      "does not carry host-stored state"
    )
    await expect(api.writeTriggerState("run", { triggerId: "work", cursor: "c" })).rejects.toThrow(
      "does not carry host-stored state"
    )
    const richResolved = {
      installation,
      definition: {
        ...resolved.definition,
        triggers: [{ id: "poll", kind: "poll", everyMs: 60_000 }],
      },
    }
    own.mockResolvedValue({ installation, resolved: richResolved })
    await expect(
      api.writeTriggerState("run", {
        triggerId: "poll",
        lastEdgeValue: true,
      } as never)
    ).rejects.toThrow("Only cursor and watermark")
    await expect(
      api.writeTriggerState("run", { triggerId: "poll", cursor: "x".repeat(4097) })
    ).rejects.toThrow("cursor")
    await expect(
      api.writeTriggerState("run", { triggerId: "poll", watermark: Number.NaN })
    ).rejects.toThrow("watermark")
  })

  it("setTriggerArmed delegates to the local control write", async () => {
    const api = createBotsAPI("p", () => true)
    await api.setTriggerArmed("run", { triggerId: "poll", armed: false })
    expect(setArmed).toHaveBeenCalledWith({
      installationId: "install",
      triggerId: "poll",
      armed: false,
    })
    await expect(
      api.setTriggerArmed("run", { triggerId: "poll", armed: "yes" as never })
    ).rejects.toThrow("boolean")
  })

  it("listDeliveries filters, orders newest first, clamps the limit, and hides payloads", async () => {
    const db = getDb()
    const make = async (id: string, patch: Record<string, unknown>) => {
      const envelope = buildBotEventEnvelope({
        source: "integration",
        sourceRecordId: id,
        installationId: "install",
        triggerId: (patch.triggerId as string) ?? "poll",
        type: "check_run.completed",
        payload: { hidden: true },
        occurredAt: 1,
        resource: { kind: "repo", id: (patch.resourceId as string) ?? "r-1" },
      })
      const delivery = await enqueueBotDelivery({ envelope })
      await db.botEventDeliveries.update(delivery.id, {
        receivedAt: patch.receivedAt ?? 1,
        status: patch.status ?? "pending",
        ...(patch.synced ? { syncedFromHost: true } : {}),
      } as never)
      return delivery.id
    }
    await make("a", { receivedAt: 1 })
    await make("b", { receivedAt: 3, resourceId: "r-2" })
    await make("c", { receivedAt: 2, status: "failed" })
    await make("d", { receivedAt: 4, synced: true })

    const api = createBotsAPI("p", () => true)
    const all = await api.listDeliveries("run")
    // The mirrored row is excluded; order is receivedAt desc.
    expect(all.map((row) => row.eventId)).toEqual([
      "bev_integration_b",
      "bev_integration_c",
      "bev_integration_a",
    ])
    expect(JSON.stringify(all)).not.toContain("hidden")
    expect(all[0]).not.toHaveProperty("payload")

    expect(await api.listDeliveries("run", { resourceId: "r-2" })).toHaveLength(1)
    expect(await api.listDeliveries("run", { status: ["failed"] })).toHaveLength(1)
    expect(await api.listDeliveries("run", { triggerId: "ghost" })).toHaveLength(0)
    expect(await api.listDeliveries("run", { limit: 2 })).toHaveLength(2)
    expect(await api.listDeliveries("run", { limit: 999 })).toHaveLength(3)
    expect(await api.listDeliveries("run", { limit: 0 })).toHaveLength(1)
    const thread = { resourceIdPrefix: "r-1", limit: 1 }
    expect((await api.listDeliveries("run", thread)).map((row) => row.eventId)).toEqual([
      "bev_integration_c",
    ])
    expect(
      (await api.listDeliveries("run", { ...thread, offset: 1 })).map((row) => row.eventId)
    ).toEqual(["bev_integration_a"])
    expect(await api.listDeliveries("run", { ...thread, offset: 2 })).toEqual([])
    expect(await api.listDeliveries("run", { ...thread, resourceId: "r-2" })).toEqual([])
  })

  it("getRunResult returns own results and null for foreign or missing runs", async () => {
    await createExecutionRun({
      id: "sibling",
      kind: "bot",
      sourceId: "install",
      status: "completed",
      title: "Sibling",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
    await completeBotRunStep("sibling", "__host:result", {
      summary: "3 reviews",
      output: { prs: [1, 2, 3] },
    })
    await createExecutionRun({
      id: "foreign",
      kind: "bot",
      sourceId: "other-install",
      status: "completed",
      title: "Foreign",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
    await createExecutionRun({
      id: "bare",
      kind: "bot",
      sourceId: "install",
      status: "failed",
      title: "Bare",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
    const api = createBotsAPI("p", () => true)
    expect(await api.getRunResult("run", { runId: "sibling" })).toEqual({
      status: "completed",
      summary: "3 reviews",
      output: { prs: [1, 2, 3] },
    })
    expect(await api.getRunResult("run", { runId: "foreign" })).toBeNull()
    expect(await api.getRunResult("run", { runId: "missing" })).toBeNull()
    expect(await api.getRunResult("run", { runId: "bare" })).toEqual({ status: "failed" })
  })

  it("emit rejects types outside the plugin namespace and oversized payloads", async () => {
    const api = createBotsAPI("acme.bot", () => true)
    await expect(api.emit("run", { type: "other.thing", payload: {} })).rejects.toThrow(
      "namespaced by the plugin id"
    )
    await expect(
      api.emit("run", { type: "acme.bot.x", payload: "y".repeat(70 * 1024) })
    ).rejects.toThrow("exceeds 65536 bytes")
    expect(dispatchEvent).not.toHaveBeenCalled()
  })

  it("emit chains provenance from the cause, dedupes on a derived id, and journals", async () => {
    const cause = buildBotEventEnvelope({
      source: "integration",
      sourceRecordId: "cause-1",
      installationId: "install",
      triggerId: "poll",
      type: "check_run.completed",
      payload: {},
      occurredAt: 1,
      provenance: { depth: 2 },
    })
    const delivery = await enqueueBotDelivery({ envelope: cause })
    await getDb().botEventDeliveries.update(delivery.id, { runId: "run" })
    await createExecutionRun({
      id: "run",
      kind: "bot",
      sourceId: "install",
      status: "running",
      title: "Emitter",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
    dispatchEvent.mockResolvedValue({
      enqueued: [
        { id: "d1", installationId: "a" },
        { id: "d2", installationId: "b" },
      ],
    })

    const api = createBotsAPI("acme.bot", () => true)
    const first = await api.emit("run", {
      type: "acme.bot.review.ready",
      payload: { pr: 7 },
      resource: { kind: "pr", id: "7" },
    })
    expect(first).toEqual({ matchedInstallations: 2 })
    const envelope = dispatchEvent.mock.calls[0][0].envelope
    expect(envelope.provenance).toMatchObject({
      selfProduced: true,
      producedByRunId: "run",
      producedByInstallationId: "install",
      depth: 3,
      causationEventIds: [cause.eventId],
    })
    expect(envelope.actor).toEqual({ kind: "bot", id: "acme:digest" })
    expect(envelope.resource).toEqual({ kind: "pr", id: "7" })
    // Routing fields stay unset; the router owns them.
    expect(envelope).not.toHaveProperty("installationId")
    expect(envelope).not.toHaveProperty("triggerId")
    expect(envelope).not.toHaveProperty("deliveryId")
    expect(dispatchEvent.mock.calls[0][0].query).toEqual({
      source: "bot",
      type: "acme.bot.review.ready",
    })

    // A re-entered handler emitting the same event lands on the same id. The
    // same payload about another resource is another event (B29).
    dispatchEvent.mockClear()
    await api.emit("run", {
      type: "acme.bot.review.ready",
      payload: { pr: 7 },
      resource: { kind: "pr", id: "7" },
    })
    await api.emit("run", {
      type: "acme.bot.review.ready",
      payload: { pr: 7 },
      resource: { kind: "pr", id: "8" },
    })
    expect(dispatchEvent.mock.calls[0][0].envelope.eventId).toBe(envelope.eventId)
    expect(dispatchEvent.mock.calls[1][0].envelope.eventId).not.toBe(envelope.eventId)

    // Two triggers of one installation: two deliveries, one installation.
    dispatchEvent.mockResolvedValueOnce({
      enqueued: [
        { id: "d1", installationId: "a" },
        { id: "d2", installationId: "a" },
      ],
    })
    expect(await api.emit("run", { type: "acme.bot.review.merged", payload: { pr: 7 } })).toEqual({
      matchedInstallations: 1,
    })

    await new Promise((resolve) => setTimeout(resolve, 10))
    const progress = (await runEventJournal.replay("run")).find(
      (event) => event.type === "step.progress"
    )
    expect(progress?.payload).toMatchObject({
      emitted: "acme.bot.review.ready",
      matched: 2,
    })
  })

  it("emit refuses a run with no delivery to chain from", async () => {
    const api = createBotsAPI("acme.bot", () => true)
    await expect(api.emit("run", { type: "acme.bot.x", payload: {} })).rejects.toThrow(
      "no delivery"
    )
  })
})

describe("working with other Bots and Squads", () => {
  const api = () => createBotsAPI("p", () => true)
  const connect = (fromKey: PeerPartyKey, toKey: PeerPartyKey) =>
    writePeerRoute({
      fromKey,
      toKey,
      workspaceId: "w1",
      change: { sendAllowed: true, receiveAllowed: true, accepts: "requests" },
    })

  beforeEach(async () => {
    const db = getDb()
    await Promise.all([db.peerRoutes.clear(), db.peerMessages.clear()])
    await db.botInstallations.update("install", {
      projectId: "w1",
      definitionId: "acme:digest",
      status: "enabled",
    } as never)
    await createExecutionRun({
      id: "run",
      kind: "bot",
      sourceId: "install",
      status: "running",
      title: "Digest",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
    useAgentTeamStore.setState({
      teams: { s: { id: "s", name: "Reviewers", description: "reviews code", projectId: "w1" } },
      teammates: { m: { id: "m", teamId: "s", name: "M", description: "", config: {} } },
    } as never)
  })

  it("needs the permission and an owned run like every other call", async () => {
    await expect(createBotsAPI("p", () => false).listPeers("run")).rejects.toThrow("agent:control")
    own.mockRejectedValueOnce(new Error("not owned"))
    await expect(api().takePeerNotices("run")).rejects.toThrow("not owned")
  })

  it("lists, asks, follows and calls off", async () => {
    expect(await api().listPeers("run")).toEqual([])
    const message = {
      kind: "request",
      to: "squad:s",
      subject: "Review",
      text: "Review it",
    } as const
    expect(await api().sendPeerMessage("run", message)).toEqual({
      status: "refused",
      reason: "not_allowed",
    })
    await connect("bot:install", "squad:s")
    expect(await api().listPeers("run", { need: "code review" })).toEqual([
      {
        id: "squad:s",
        kind: "squad",
        name: "Reviewers",
        description: "reviews code",
        capabilities: [],
        accepts: "requests",
      },
    ])
    const sent = await api().sendPeerMessage("run", {
      ...message,
      key: "r1",
      materials: [{ name: "a.md", content: "the diff" }],
    })
    if (sent.status !== "sent") throw new Error(sent.reason)
    expect(sent).toMatchObject({ to: { id: "squad:s", name: "Reviewers" }, duplicate: false })
    expect(await api().sendPeerMessage("run", { ...message, key: "r1" })).toEqual({
      status: "refused",
      reason: "key_reused",
    })
    const { messageId } = sent
    expect(await api().getPeerMessage("run", { messageId })).toMatchObject({
      kind: "request",
      status: "waiting",
      materials: [{ name: "a.md", mimeType: "text/plain", bytes: 8 }],
    })
    expect(await api().readPeerMaterial("run", { messageId, name: "a.md" })).toBe("the diff")
    expect(await api().readPeerMaterial("run", { messageId, name: "b.md" })).toBeNull()
    await reconcilePeerRequests()
    expect(await api().cancelPeerRequest("run", { messageId })).toBe(true)
    expect(await api().cancelPeerRequest("run", { messageId })).toBe(false)
    expect((await api().getPeerMessage("run", { messageId }))?.status).toBe("cancelled")
  })

  it("reads what was sent to it, and nothing between others", async () => {
    await connect("squad:s", "bot:install")
    const row = {
      kind: "notice",
      status: "stored",
      revision: 1,
      fromKey: "squad:s",
      fromName: "Reviewers",
      toName: "Digest",
      subject: "FYI",
      text: "Shipped",
      materials: [],
      createdAt: 1,
    }
    await getDb().peerMessages.bulkPut([
      { ...row, id: "mine", toKey: "bot:install" },
      { ...row, id: "theirs", toKey: "bot:other", kind: "request", status: "running" },
    ] as never)
    expect((await api().takePeerNotices("run")).map(({ id }) => id)).toEqual(["mine"])
    expect(await api().takePeerNotices("run")).toEqual([])
    expect(await api().getPeerMessage("run", { messageId: "theirs" })).toBeNull()
    expect(await api().cancelPeerRequest("run", { messageId: "theirs" })).toBe(false)
    expect(await api().sendPeerMessage("run", { kind: "order" } as never)).toEqual({
      status: "refused",
      reason: "invalid",
    })
  })
})

describe("installations without a run", () => {
  const row = {
    ...installation,
    definitionId: "acme:digest",
    definitionSource: "plugin",
    pinnedVersion: "1.0.0",
    scope: { kind: "account" },
    status: "enabled",
    updatedAt: 1,
  }
  const bots = [
    { id: "digest", requires: { credentials: [{ id: "github", label: "GitHub" }] } },
  ] as never

  it("lists the plugin's own Bots and needs no run", async () => {
    await getDb().botInstallations.put(row as never)
    own.mockRejectedValue(new Error("no run"))
    const listed = await createBotsAPI("acme", () => true, bots).listInstallations()
    expect(listed).toMatchObject([
      { id: "install", status: "enabled", credentialSlots: [{ id: "github", bound: true }] },
    ])
    expect(await createBotsAPI("other", () => true, bots).listInstallations()).toEqual([])
  })

  it("requires agent:control to list, to subscribe and to go on being told", async () => {
    await getDb().botInstallations.put(row as never)
    const denied = createBotsAPI("acme", () => false, bots)
    await expect(denied.listInstallations()).rejects.toThrow("agent:control")
    expect(() => denied.onInstallationsChange(() => undefined)).toThrow("agent:control")

    let granted = true
    const seen: string[] = []
    const stop = createBotsAPI("acme", () => granted, bots).onInstallationsChange((rows) => {
      seen.push(rows[0]?.status)
    })
    const settle = () => new Promise((resolve) => setTimeout(resolve, 80))
    await settle()
    expect(seen).toEqual(["enabled"])
    granted = false
    await getDb().botInstallations.update("install", { status: "disabled" })
    await settle()
    expect(seen).toEqual(["enabled"])
    stop()
  })
})
