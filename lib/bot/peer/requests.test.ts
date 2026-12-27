/** @jest-environment jsdom */

/**
 * The whole way of a request on the real tables, queue and run plane: two Bots
 * a person connected, one asking the other. Only the handlers' own work is
 * made up here.
 */

import "fake-indexeddb/auto"

import { dispatchManualBotRun } from "@/lib/bot/events/dispatch"
import { buildBotEventEnvelope } from "@/lib/bot/events/envelope"
import { resolveInstalledBot } from "@/lib/bot/installed-bot"
import { drainBotDeliveries } from "@/lib/bot/runtime/delivery-runner"
import { __resetLiveBotRunsForTesting } from "@/lib/bot/runtime/live-runs"
import { getBotInstallation, installBot } from "@/lib/db/bot-installations"
import {
  getPeerMessage,
  getPeerReply,
  listOpenPeerRequests,
  listPeerMessages,
  writePeerRoute,
  type PeerRouteChange,
} from "@/lib/db/peer-messages"
import { __resetDbForTesting, getDb } from "@/lib/db/schema"
import { installExecutionRunControlHandlers } from "@/lib/execution/control-handlers"
import { executeRunControlCommand } from "@/lib/execution/run-control"
import { listRunApprovals, respondRunApproval } from "@/lib/execution/run-approvals"
import { useAgentTeamStore } from "@/stores/squads/agent-team-store/store"
import { __resetBotsForTesting, registerBot } from "@/lib/plugin/registries/bot-registry"
import type { BotEventEnvelopeV1 } from "@cognia/plugin-contract/types/bot/event"
import type { BotHandlerV1 } from "@cognia/plugin-contract/types/bot/run"
import type { PluginBotDef } from "@cognia/plugin-contract/types/plugin/plugin-bot"

import { PEER_REQUEST_EVENT_TYPE } from "./contract"
import { squadPartyKey } from "./parties"
import { cancelPeerRequest, peerApprovalId, reconcilePeerRequests } from "./requests"
import { sendPeerMessage, type SendPeerMessageInput } from "./send"

jest.mock("@/lib/bot/sources/bot-run", () => ({
  dispatchBotRunToBots: jest.fn().mockResolvedValue({}),
}))
const launchChildRun = jest.fn()
jest.mock("@/lib/execution/launch-child-run", () => ({
  launchChildRun: (input: unknown) => launchChildRun(input),
}))
jest.mock("@/lib/companion/host-event-publisher", () => ({
  publishHostEvent: jest.fn().mockResolvedValue(undefined),
}))

// Starts at the real time: the control gate reads the real clock.
let clock = Date.now()
let handlers: { dispose(): void }
const now = () => clock
const drain = () => drainBotDeliveries({ owner: "host", now, resolveCwd: () => undefined })

async function bot(
  id: string,
  handler: BotHandlerV1,
  options: { takesRequests?: boolean; policy?: PluginBotDef["policy"] } = {}
) {
  const definition = {
    id,
    name: id.toUpperCase(),
    version: "1.0.0",
    description: `${id} work`,
    executor: "handler",
    triggers: [
      { id: "go", kind: "manual" },
      ...(options.takesRequests === false
        ? []
        : [{ id: "ask", kind: "event", source: "bot", types: [PEER_REQUEST_EVENT_TYPE] }]),
    ],
    ...(options.policy ? { policy: options.policy } : {}),
  } as PluginBotDef
  registerBot(id, { id: `acme:${id}`, definition, handler }, { pluginId: "acme" })
  await installBot({
    id,
    definitionId: `acme:${id}`,
    definitionSource: "plugin",
    pinnedVersion: "1.0.0",
    scope: { kind: "project", projectId: "w1" },
    now: clock,
  })
}

async function connect(from: string, to: string, change: PeerRouteChange = {}) {
  await writePeerRoute({
    fromKey: `bot:${from}`,
    toKey: `bot:${to}`,
    workspaceId: "w1",
    change: { sendAllowed: true, receiveAllowed: true, ...change },
  })
}

/** Start a Bot by hand, as the console's Run button does. */
async function run(id: string, record: string) {
  const resolved = (await resolveInstalledBot((await getBotInstallation(id))!))!
  const {
    installationId: _i,
    triggerId: _t,
    deliveryId: _d,
    ...envelope
  } = buildBotEventEnvelope({
    source: "bot",
    sourceRecordId: record,
    type: "manual",
    installationId: id,
    triggerId: "go",
    occurredAt: clock,
    receivedAt: clock,
    payload: {},
  })
  return dispatchManualBotRun({ resolved, triggerId: "go", envelope, now: clock })
}

const ask = (runId: string, patch: Partial<SendPeerMessageInput> = {}) =>
  sendPeerMessage(
    { runId, kind: "request", to: "bot:b", subject: "Review", text: "Review the plan", ...patch },
    { now }
  )

beforeAll(() => {
  handlers = installExecutionRunControlHandlers()
})
afterAll(() => handlers.dispose())

beforeEach(async () => {
  __resetDbForTesting()
  __resetBotsForTesting()
  __resetLiveBotRunsForTesting()
  clock = Date.now()
  const db = getDb()
  await Promise.all(
    [
      db.botInstallations,
      db.botEventDeliveries,
      db.botRunSteps,
      db.executionRuns,
      db.executionRunEvents,
      db.executionRunInterrupts,
      db.peerRoutes,
      db.peerMessages,
      db.workflowRuns,
    ].map((table) => table.clear())
  )
  launchChildRun.mockReset()
  useAgentTeamStore.setState({ teams: {}, teammates: {} })
  await db.projects.put({ id: "w1", name: "W1" } as never)
}, 15_000)

it("waits for a person, runs under its own commitment, and wakes the asking Bot", async () => {
  const seen: BotEventEnvelopeV1[] = []
  const answers: unknown[] = []
  await bot("b", (ctx) => {
    seen.push(ctx.event)
    return { summary: "Looks good", output: { issues: 0 } }
  })
  await bot("a", async (ctx) => {
    const id = await ctx.step.run("ask", async () => {
      const sent = await ask(ctx.runId)
      if (!sent.ok) throw new Error(sent.reason)
      return sent.message.id
    })
    const reply = await ctx.step.waitForEvent("answer", { key: id, timeoutMs: 3_600_000 })
    answers.push(reply?.payload)
  })
  await connect("a", "b")
  await run("a", "one")
  expect((await drain())[0]!.outcome.status).toBe("parked")
  await reconcilePeerRequests(now)

  // Nothing started: a person is asked, with what they need to decide.
  expect(seen).toEqual([])
  const [request] = await listOpenPeerRequests()
  expect(request).toMatchObject({ status: "awaiting_approval", fromKey: "bot:a", toKey: "bot:b" })
  const { items } = await listRunApprovals({}, clock)
  expect(items).toEqual([
    expect.objectContaining({
      type: "delegation_approval",
      title: "A → B: Review",
      message: "Review the plan",
      detail: { from: "A", to: "B" },
    }),
  ])

  // Answered from a phone, through the same verb every approval uses.
  expect(
    await respondRunApproval({
      interruptId: items[0]!.interruptId,
      decision: "approve",
      callerDeviceId: "phone",
    })
  ).toEqual({ ok: true, status: "approved" })
  await reconcilePeerRequests(now)
  expect((await getPeerMessage(request!.id))!).toMatchObject({
    status: "running",
    startedBy: "person",
  })

  expect((await drain()).map(({ outcome }) => outcome.status)).toEqual(["completed"])
  expect(seen[0]!.payload).toMatchObject({
    messageId: request!.id,
    from: { key: "bot:a", name: "A" },
    text: "Review the plan",
  })
  await reconcilePeerRequests(now)

  const settled = (await getPeerMessage(request!.id))!
  expect(settled.status).toBe("completed")
  const target = (await getDb().executionRuns.get(settled.targetRunId!))!
  // The receiver's run belongs to the commitment, which is a root of its own.
  expect(target).toMatchObject({ kind: "bot", sourceId: "b", parentRunId: settled.delegationRunId })
  expect(await getDb().executionRuns.get(settled.delegationRunId!)).toMatchObject({
    kind: "delegation",
    status: "completed",
  })
  expect((await getDb().executionRuns.get(settled.delegationRunId!))!.parentRunId).toBeUndefined()

  // The asking Bot is due at once, though its next look was seconds away.
  expect((await drain()).map(({ outcome }) => outcome.status)).toEqual(["completed"])
  expect(answers).toEqual([
    expect.objectContaining({
      outcome: "completed",
      text: 'Looks good\n\n{\n  "issues": 0\n}',
    }),
  ])
  // The answer started nothing: B ran once, A once.
  expect(await getDb().botEventDeliveries.count()).toBe(2)
  expect((await getPeerReply(request!.id))!.readAt).toBeDefined()
})

it("starts by itself four times an hour, then asks a person", async () => {
  const seen: string[] = []
  await bot("b", (ctx) => {
    seen.push((ctx.event.payload as { subject: string }).subject)
  })
  await bot("a", async (ctx) => {
    for (const subject of ["1", "2", "3", "4", "5"]) {
      clock += 1
      await ask(ctx.runId, { subject })
    }
  })
  await connect("a", "b", { start: "automatic" })
  await run("a", "one")
  await drain()
  await reconcilePeerRequests(now)
  await drain()
  await reconcilePeerRequests(now)
  expect(seen.sort()).toEqual(["1", "2", "3", "4"])
  expect(await listOpenPeerRequests()).toEqual([
    expect.objectContaining({
      subject: "5",
      status: "awaiting_approval",
      askReason: "rate_limited",
    }),
  ])
})

it("refuses what the routes, the chain and the content do not allow", async () => {
  const refusals: Record<string, string> = {}
  const attempt = async (
    name: string,
    runId: string,
    patch: Partial<SendPeerMessageInput> = {}
  ) => {
    const sent = await ask(runId, patch)
    refusals[name] = sent.ok ? "sent" : sent.reason
  }
  await bot("d", () => {})
  await bot("c", async (ctx) => {
    await attempt("c to d", ctx.runId, { to: "bot:d" })
    await attempt("c back to a", ctx.runId, { to: "bot:a" })
  })
  await bot("b", async (ctx) => {
    await attempt("b to c", ctx.runId, { to: "bot:c" })
    await attempt("b back to a", ctx.runId, { to: "bot:a" })
  })
  await bot("quiet", () => {}, { takesRequests: false })
  await bot("a", async (ctx) => {
    await attempt("unconnected", ctx.runId, { to: "bot:c" })
    await attempt("nobody", ctx.runId, { to: "bot:zzz" })
    await attempt("itself", ctx.runId, { to: "bot:a" })
    await attempt("cannot take requests", ctx.runId, { to: "bot:quiet" })
    await attempt("notices only", ctx.runId, { to: "bot:d" })
    await attempt("too large", ctx.runId, { text: "x".repeat(8_001) })
    await attempt("empty", ctx.runId, { text: " " })
    await attempt("a to b", ctx.runId)
  })
  for (const [from, to] of [
    ["a", "b"],
    ["b", "a"],
    ["b", "c"],
    ["c", "a"],
    ["c", "d"],
    ["a", "quiet"],
  ] as const)
    await connect(from, to, { start: "automatic" })
  await connect("a", "d", { accepts: "notices" })
  await run("a", "one")
  for (let step = 0; step < 4; step++) {
    await drain()
    await reconcilePeerRequests(now)
  }
  expect(refusals).toEqual({
    unconnected: "not_allowed",
    nobody: "unknown_recipient",
    itself: "loop",
    "cannot take requests": "unavailable",
    "notices only": "not_allowed",
    "too large": "too_large",
    empty: "invalid",
    "a to b": "sent",
    "b to c": "sent",
    "b back to a": "loop",
    "c back to a": "loop",
    // Three levels ran: A asked B, B asked C, and C may not pass it on again.
    "c to d": "too_deep",
  })
})

it("sends a repeated message once, and nothing a person's credential touched", async () => {
  const results: unknown[] = []
  await bot("b", () => {})
  await bot("a", async (ctx) => {
    const first = await ask(ctx.runId)
    const second = await ask(ctx.runId)
    results.push(first.ok && second.ok && first.message.id === second.message.id, second)
    results.push(await ask(ctx.runId, { key: "k", text: "one" }))
    results.push(await ask(ctx.runId, { key: "k", text: "two" }))
    await getDb().executionRuns.update(ctx.runId, {
      personalMarks: [{ person: { kind: "local" }, source: "lark-user", markedAt: clock }] as never,
    })
    results.push(await ask(ctx.runId, { text: "three" }))
  })
  await connect("a", "b")
  await run("a", "one")
  await drain()
  expect(results).toEqual([
    true,
    expect.objectContaining({ ok: true, duplicate: true }),
    expect.objectContaining({ ok: true }),
    { ok: false, reason: "key_reused" },
    { ok: false, reason: "personal_data" },
  ])
})

it("redacts what it can and picks a recipient by what the work needs", async () => {
  await bot("b", () => {})
  await bot("legal", () => {})
  let sent: Awaited<ReturnType<typeof ask>> | undefined
  await bot("a", async (ctx) => {
    sent = await ask(ctx.runId, {
      kind: "notice",
      to: undefined,
      need: "legal advice",
      text: "Write to jane.doe@example.com",
      materials: [{ name: "mail.txt", content: "from jane.doe@example.com" }],
    })
  })
  await connect("a", "b")
  await connect("a", "legal")
  await run("a", "one")
  await drain()
  expect(sent).toMatchObject({ ok: true, message: { toKey: "bot:legal", status: "stored" } })
  const [stored] = await listPeerMessages("bot:legal")
  expect(JSON.stringify(stored)).not.toContain("jane.doe")
  // A notice starts nothing.
  await reconcilePeerRequests(now)
  expect(await getDb().botEventDeliveries.count()).toBe(1)
})

describe("ending without an answer", () => {
  async function waiting() {
    const work = jest.fn()
    await bot("b", work)
    await bot("a", async (ctx) => void (await ask(ctx.runId)))
    await connect("a", "b")
    const delivery = await run("a", "one")
    await drain()
    await reconcilePeerRequests(now)
    const [request] = await listOpenPeerRequests()
    return {
      work,
      request: request!,
      senderRunId: (await getDb().botEventDeliveries.get(delivery.id))!.runId!,
    }
  }
  const end = async (id: string) => {
    await reconcilePeerRequests(now)
    const reply = await getPeerReply(id)
    return [reply?.outcome, reply?.error]
  }

  it("is declined by a person", async () => {
    const declined = await waiting()
    await executeRunControlCommand(
      {
        runId: declined.request.delegationRunId!,
        action: "deny",
        idempotencyKey: "no",
        expectedRevision: (await getDb().executionRuns.get(declined.request.delegationRunId!))!
          .currentRevision,
        actor: { remoteUserId: "me" },
        interruptId: peerApprovalId(declined.request.id),
      },
      { operatorIds: ["me"] }
    )
    expect(await end(declined.request.id)).toEqual(["declined", undefined])
    expect((await getDb().executionRuns.get(declined.request.delegationRunId!))!.status).toBe(
      "cancelled"
    )
    expect(declined.work).not.toHaveBeenCalled()
  })

  it("expires a day later and leaves nothing to approve", async () => {
    const { request, work } = await waiting()
    clock += 24 * 60 * 60 * 1000
    expect(await end(request.id)).toEqual(["expired", undefined])
    expect((await listRunApprovals({}, clock)).items).toEqual([])
    expect(work).not.toHaveBeenCalled()
  })

  it("goes with its stopped sender", async () => {
    const { request, senderRunId } = await waiting()
    await getDb().executionRuns.update(senderRunId, { status: "cancelled" })
    expect(await end(request.id)).toEqual(["cancelled", "sender_stopped"])
  })

  it("is called off before and while the receiver works", async () => {
    const { request, work } = await waiting()
    expect(await cancelPeerRequest(request.id, "cancelled_by_person", now)).toBe(true)
    expect(await cancelPeerRequest(request.id, "cancelled_by_person", now)).toBe(false)
    expect(await end(request.id)).toEqual(["cancelled", "cancelled_by_person"])
    expect(work).not.toHaveBeenCalled()
  })

  it("stops a receiver that was already queued", async () => {
    const { request, work } = await waiting()
    await respondRunApproval({
      interruptId: peerApprovalId(request.id),
      decision: "approve",
      callerDeviceId: "phone",
    })
    await reconcilePeerRequests(now)
    expect((await getPeerMessage(request.id))!.status).toBe("running")
    expect(await cancelPeerRequest(request.id, "cancelled_by_sender", now)).toBe(true)
    await drain()
    expect(work).not.toHaveBeenCalled()
    expect((await getPeerReply(request.id))!.outcome).toBe("cancelled")
  })
})

it("reports a receiver that failed for good, and one the sender's budget cannot pay", async () => {
  await bot("b", () => {
    throw new Error("the build is red")
  })
  await bot("a", async (ctx) => void (await ask(ctx.runId)), { policy: { maxRunCostUsd: 2 } })
  await connect("a", "b", { start: "automatic" })
  await run("a", "one")
  await drain()
  await reconcilePeerRequests(now)
  const [request] = await listOpenPeerRequests()
  // Half of the asking run's budget went over with the work.
  expect((await getDb().executionRuns.get(request!.delegationRunId!))!.runLedger!.limits).toEqual({
    costUsd: 1,
  })
  for (let attempt = 0; attempt < 6; attempt++) {
    await drain()
    clock += 60 * 60 * 1000
  }
  await reconcilePeerRequests(now)
  expect(await getPeerReply(request!.id)).toMatchObject({
    outcome: "failed",
    error: "the build is red",
  })
  // Unspent, so it is all back.
  const sender = (await getDb().executionRuns.get(request!.sourceRunId!))!
  expect(sender.runLedger).toMatchObject({ spent: { costUsd: 0 }, holds: {} })
})

describe("a Squad receives", () => {
  const SQUAD = squadPartyKey("s1")

  beforeEach(async () => {
    useAgentTeamStore.setState({
      teams: { s1: { id: "s1", name: "Builders", description: "builds", projectId: "w1" } },
      teammates: { m1: { id: "m1", teamId: "s1", name: "M", description: "writes code" } },
    } as never)
    await bot("a", async (ctx) => {
      await ask(ctx.runId, { to: SQUAD, materials: [{ name: "spec.md", content: "long" }] })
    })
    await writePeerRoute({
      fromKey: "bot:a",
      toKey: SQUAD,
      workspaceId: "w1",
      change: { sendAllowed: true, receiveAllowed: true, start: "automatic" },
    })
  })

  async function squadRun(id: string, status: string, delegationRunId: string) {
    await getDb().executionRuns.put({
      id: `execution:team:${id}`,
      kind: "team",
      sourceId: id,
      parentRunId: delegationRunId,
      title: "Builders",
      status,
      currentRevision: 0,
      startedAt: clock,
      updatedAt: clock,
    } as never)
  }

  it("runs the request as its objective and answers with the run's own report", async () => {
    let end!: (value: unknown) => void
    launchChildRun.mockImplementation(async ({ delegationRunId }) => {
      await squadRun("r1", "running", delegationRunId)
      return {
        started: true,
        executionRunId: "execution:team:r1",
        outcome: new Promise((resolve) => (end = resolve)),
      }
    })
    await run("a", "one")
    await drain()
    await reconcilePeerRequests(now)
    const [request] = await listOpenPeerRequests()
    expect(request).toMatchObject({ status: "running", targetRunId: "execution:team:r1" })
    const { target } = launchChildRun.mock.calls[0]![0]
    expect(target).toMatchObject({ kind: "squad", squadId: "s1", origin: "delegation" })
    expect(target.brief).toContain("Review the plan")
    // Named, not carried: the Squad reads it when it needs it.
    expect(target.brief).toContain("spec.md (4 bytes)")

    await getDb().workflowRuns.put({ id: "r1", output: { report: "x".repeat(9_000) } } as never)
    await squadRun("r1", "completed", request!.delegationRunId!)
    end({ status: "completed" })
    await reconcilePeerRequests(now)
    const reply = (await getPeerReply(request!.id))!
    expect(reply.outcome).toBe("completed")
    // A long answer is there in full, and only its beginning is read by default.
    expect(reply.text).toHaveLength(8_000)
    expect(reply.materials).toEqual([
      expect.objectContaining({ name: "reply.md", bytes: 9_000, content: "x".repeat(9_000) }),
    ])
  })

  it("tries a busy Squad again until the request expires, and reports a refusal", async () => {
    launchChildRun.mockResolvedValue({
      started: false,
      reason: "engine_refused",
      detail: "already_running",
    })
    await run("a", "one")
    await drain()
    await reconcilePeerRequests(now)
    await reconcilePeerRequests(now)
    const [request] = await listOpenPeerRequests()
    expect(request).toMatchObject({ status: "approved", error: "busy" })
    expect(launchChildRun.mock.calls.length).toBeGreaterThan(1)
    launchChildRun.mockResolvedValue({
      started: false,
      reason: "engine_refused",
      detail: "not_ready:no_teammates",
    })
    await reconcilePeerRequests(now)
    expect(await getPeerReply(request!.id)).toMatchObject({
      outcome: "failed",
      error: "not_ready:no_teammates",
    })
  })

  it("finds the run a stopped process had started instead of starting a second", async () => {
    launchChildRun.mockImplementation(() => new Promise(() => {}))
    await run("a", "one")
    const draining = drain()
    await draining
    // The process stops between the Squad's start and the row that names it.
    await new Promise((resolve) => setTimeout(resolve, 50))
    const [request] = await listOpenPeerRequests()
    expect(request!.status).toBe("starting")
    await squadRun("r1", "running", request!.delegationRunId!)
    await jest.isolateModulesAsync(async () => {
      const fresh = await import("./requests")
      await fresh.reconcilePeerRequests(now)
      expect((await getPeerMessage(request!.id))!.status).toBe("starting")
      clock += 60_000
      await fresh.reconcilePeerRequests(now)
    })
    expect(await getPeerMessage(request!.id)).toMatchObject({
      status: "running",
      targetRunId: "execution:team:r1",
    })
    expect(launchChildRun).toHaveBeenCalledTimes(1)
  })
})
