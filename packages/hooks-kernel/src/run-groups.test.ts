/** @jest-environment node */
import { MANAGED_FAILURE_PREFIX, fencedHookOutcome, hookFailure } from "./failure"
import { MODEL_SWITCH_TIMEOUT_REASON } from "./events"
import { hookEntryIds, type HookEntryAudit } from "./entry-audit"
import {
  groupApplies,
  groupsForEvent,
  isDetachedHandler,
  runHookGroups,
  type RunHookGroupsOptions,
} from "./run-groups"
import type { HandlerPolicy, HookGroup, HookHandler, HookOutcome } from "./types"

const USER: HandlerPolicy = { policyClass: "user", failClosed: false }

/** Handlers named by `command`; `execute` answers from this table. */
function run(
  groups: HookGroup[],
  answers: Record<string, HookOutcome | (() => Promise<HookOutcome>)>,
  over: Partial<RunHookGroupsOptions> = {}
) {
  const started: string[] = []
  const records: HookEntryAudit[] = []
  const decision = runHookGroups({
    eventName: "PreToolUse",
    groups,
    target: "Bash",
    execute: async (handler) => {
      const name = String(handler?.command)
      started.push(name)
      const answer = answers[name]
      return typeof answer === "function" ? answer() : (answer ?? {})
    },
    policyOf: () => USER,
    onEntry: (r) => records.push(r),
    ...over,
  })
  return { decision, started, records }
}

const cmd = (command: string, extra: Partial<HookHandler> = {}): HookHandler => ({
  type: "command",
  command,
  ...extra,
})

it("reports each entry's config position even when it misses or settles out of order", async () => {
  const entries: string[] = []
  const { decision } = run(
    [{ hooks: [cmd("first"), cmd("second")] }, { matcher: "Read", hooks: [cmd("third")] }],
    {},
    {
      onEntry: (record, _outcome, index) => {
        entries[index] = record.stage
      },
    }
  )
  await decision
  expect(entries).toEqual(["ran", "ran", "unmatched"])
})

it("keeps an unavailable bundled guard in the managed failure policy", async () => {
  const { decision, started, records } = run(
    [
      {
        source: "builtin",
        origin: "builtin:command-auth-gate",
        hooks: [{ type: "builtin-unavailable", reason: "Node.js unavailable" }],
      },
    ],
    {},
    { policyOf: () => ({ policyClass: "managed", failClosed: false }) }
  )
  expect((await decision).block).toContain("Node.js unavailable")
  expect(started).toEqual([])
  expect(records[0]).toMatchObject({
    stage: "skipped",
    skippedBecause: "unavailable",
    result: "blocked",
  })
})

describe("groupsForEvent", () => {
  it("keeps only groups that hold a handler", () => {
    const groups = groupsForEvent(
      { Stop: [{ hooks: [] }, { hooks: [cmd("a")] }, null as unknown as HookGroup] },
      "Stop"
    )
    expect(groups).toEqual([{ hooks: [cmd("a")] }])
    expect(groupsForEvent(undefined, "Stop")).toEqual([])
    expect(groupsForEvent({ Stop: "nope" as unknown as HookGroup[] }, "Stop")).toEqual([])
  })
})

describe("groupApplies", () => {
  it("ignores the matcher when the event takes none", () => {
    expect(groupApplies({ matcher: "Edit" }, "Stop", null)).toBe(true)
    expect(groupApplies({ matcher: "Edit" }, "PreToolUse", "Bash")).toBe(false)
  })

  it("narrows by agent on matcher-less events too", () => {
    expect(groupApplies({ agents: "teammate" }, "Stop", null, { agent_kind: "chat" })).toBe(false)
    expect(groupApplies({ agents: "teammate" }, "Stop", null, { agent_kind: "teammate" })).toBe(
      true
    )
  })
})

describe("runHookGroups", () => {
  it("runs every matching handler even after one blocks", async () => {
    const { decision, started } = run(
      [
        { matcher: "Read", hooks: [cmd("skipped")] },
        { matcher: "Bash", hooks: [cmd("blocks"), cmd("after")] },
      ],
      { blocks: { block: "no" }, after: { additionalContext: "late" } }
    )
    const dec = await decision
    expect(started).toEqual(["blocks", "after"])
    expect(dec.block).toBe("no")
    expect(dec.additionalContext).toBeUndefined()
  })

  it("runs in parallel but folds in config order", async () => {
    const { decision } = run([{ hooks: [cmd("slow"), cmd("fast")] }], {
      slow: () => new Promise((r) => setTimeout(() => r({ block: "slow-first" }), 30)),
      fast: { block: "fast-second" },
    })
    expect((await decision).block).toBe("slow-first")
  })

  it("lets ask outrank allow and deny outrank both", async () => {
    const ask = await run([{ hooks: [cmd("allow"), cmd("ask")] }], {
      allow: { permissionDecision: "allow" },
      ask: { permissionDecision: "ask" },
    }).decision
    expect(ask.permissionDecision).toBe("ask")
    const deny = await run([{ hooks: [cmd("ask"), cmd("deny")] }], {
      ask: { permissionDecision: "ask" },
      deny: { block: "denied" },
    }).decision
    expect(deny.block).toBe("denied")
  })

  it("applies each entry's own policy to its failure", async () => {
    const { decision } = run(
      [{ hooks: [cmd("user-fails"), cmd("managed-fails")] }],
      { "user-fails": hookFailure.exit(1), "managed-fails": hookFailure.timeout(100) },
      {
        policyOf: (h) =>
          h?.command === "managed-fails" ? { policyClass: "managed", failClosed: false } : USER,
      }
    )
    const dec = await decision
    expect(dec.block).toBe(`${MANAGED_FAILURE_PREFIX}: hook did not finish within 100 ms`)
    // The managed failure keeps its warning beside the block it became.
    expect(dec.warnings).toEqual(["hook exited with code 1", "hook did not finish within 100 ms"])
  })

  it("never lets a detached handler take part, whatever its policy", async () => {
    const { decision } = run(
      [{ hooks: [cmd("bg", { async: true })] }],
      { bg: hookFailure.notStarted("EMFILE") },
      { policyOf: () => ({ policyClass: "managed", failClosed: true }) }
    )
    const dec = await decision
    expect(dec.block).toBeUndefined()
    expect(dec.warnings).toEqual(["hook could not be started: EMFILE"])
    expect(isDetachedHandler(cmd("x", { async: true }))).toBe(true)
    expect(isDetachedHandler(cmd("x"))).toBe(false)
  })

  it("turns a rejected execute into a named crash", async () => {
    const { decision } = run([{ hooks: [cmd("throws")] }], {
      throws: () => Promise.reject(new Error("adapter exploded")),
    })
    expect((await decision).warnings).toEqual(["hook crashed: adapter exploded"])
  })

  it("reads a plugin result through the decision contract", async () => {
    const { decision } = run([{ hooks: [cmd("plugin")] }], {
      plugin: { pluginResult: { permissionDecision: "deny", reason: "plugin says no" } },
    })
    expect((await decision).block).toBe("plugin says no")
  })

  it("blocks a timed-out model switch and gives its hooks a longer default", async () => {
    const seen: (HookHandler | null | undefined)[] = []
    const dec = await runHookGroups({
      eventName: "PreModelSwitch",
      groups: [{ hooks: [cmd("switch")] }],
      target: null,
      execute: (h) => {
        seen.push(h)
        return hookFailure.timeout(30_000)
      },
      policyOf: () => USER,
    })
    expect(seen[0]?.timeout).toBe(30)
    expect(dec.block).toBe(MODEL_SWITCH_TIMEOUT_REASON)
  })

  it("reports every handler's outcome under its entry", async () => {
    let clock = 100
    const { decision, records } = run(
      [{ hooks: [cmd("a"), cmd("b")] }],
      { a: { additionalContext: "x" }, b: hookFailure.exit(3) },
      { now: () => (clock += 5) }
    )
    await decision
    const byResult = new Map(records.map((r) => [r.result, r]))
    expect(byResult.get("context")?.failure).toBeUndefined()
    expect(byResult.get("failed")?.failure).toBe("exit")
    expect(records.every((r) => r.stage === "ran" && (r.latencyMs ?? -1) >= 0)).toBe(true)
  })

  it("skips malformed groups without failing the rest", async () => {
    const { decision, started } = run(
      [
        null as unknown as HookGroup,
        { hooks: "x" as unknown as HookHandler[] },
        { hooks: [cmd("ok")] },
      ],
      { ok: { additionalContext: "ran" } }
    )
    expect((await decision).additionalContext).toBe("ran")
    expect(started).toEqual(["ok"])
  })
})

describe("runHookGroups entry records (F09)", () => {
  async function entries(
    groups: HookGroup[],
    answers: Record<string, HookOutcome>,
    over: Partial<RunHookGroupsOptions> = {}
  ) {
    const records: HookEntryAudit[] = []
    let clock = 1_000
    await run(groups, answers, {
      onEntry: (record) => records.push(record),
      now: () => (clock += 10),
      ...over,
    }).decision
    return { records, ids: hookEntryIds(over.eventName ?? "PreToolUse", groups) }
  }

  it("reports one record per entry under its stable id, unmatched ones by selector", async () => {
    const groups: HookGroup[] = [
      { matcher: "Read", source: "user", origin: "u.json", hooks: [cmd("by-matcher")] },
      { toolKinds: "edit", hooks: [cmd("by-kind")] },
      { agents: "teammate", hooks: [cmd("by-agent")] },
      { source: "project", origin: "p.json", hooks: [cmd("guard")] },
    ]
    const { records, ids } = await entries(
      groups,
      { guard: { block: "no" } },
      { toolKind: "execute", identity: { agent_kind: "chat" } }
    )
    const byId = new Map(records.map((r) => [r.entryId, r]))
    expect(records).toHaveLength(4)
    expect(byId.get(ids[0][0])).toEqual({
      entryId: ids[0][0],
      event: "PreToolUse",
      source: "user",
      origin: "u.json",
      handlerType: "command",
      stage: "unmatched",
      unmatchedBy: "matcher",
    })
    expect(byId.get(ids[1][0])?.unmatchedBy).toBe("toolKinds")
    expect(byId.get(ids[2][0])?.unmatchedBy).toBe("agents")
    expect(byId.get(ids[3][0])).toEqual({
      entryId: ids[3][0],
      event: "PreToolUse",
      source: "project",
      origin: "p.json",
      handlerType: "command",
      stage: "ran",
      result: "blocked",
      effect: "applied",
      startedAt: 1_010,
      latencyMs: 10,
    })
  })

  it("names a handler that could not run as skipped, not as a failure it decided", async () => {
    const { records } = await entries([{ hooks: [cmd("absent"), cmd("broken")] }], {
      absent: hookFailure.unavailable("mcp_tool"),
      broken: hookFailure.exit(2),
    })
    expect(records.map((r) => [r.stage, r.skippedBecause ?? r.result, r.effect])).toEqual(
      expect.arrayContaining([
        ["skipped", "unavailable", "none"],
        ["ran", "failed", "none"],
      ])
    )
    expect(records.find((r) => r.stage === "ran")?.failure).toBe("exit")
  })

  it("marks a decision observed where the entry point cannot act on it", async () => {
    const { records } = await entries(
      [{ hooks: [cmd("ctx"), cmd("deny"), cmd("quiet")] }],
      { ctx: { additionalContext: "x" }, deny: { block: "no" } },
      // A cell that lets hooks add context but not block.
      { effects: ["observe", "inject"] }
    )
    expect(records.map((r) => [r.result, r.effect]).sort()).toEqual([
      ["blocked", "observed"],
      ["context", "applied"],
      ["none", "none"],
    ])
  })

  it("distinguishes a policy block from a handler decision and superseded approvals", async () => {
    const { records } = await entries(
      [{ hooks: [cmd("approve"), cmd("broken"), cmd("late")] }],
      {
        approve: { permissionDecision: "allow" },
        broken: hookFailure.timeout(50),
        late: { block: "later" },
      },
      { policyOf: () => ({ policyClass: "managed", failClosed: false }) }
    )
    expect(records).toMatchObject([
      { result: "allowed", effect: "observed" },
      { handlerResult: "failed", result: "blocked", effect: "applied" },
      { result: "blocked", effect: "observed" },
    ])
  })

  it("reports a warning-only model failure when the policy blocks", async () => {
    const { records } = await entries(
      [{ hooks: [cmd("model")] }],
      { model: { warning: "model produced no result" } },
      { policyOf: () => ({ policyClass: "managed", failClosed: false }) }
    )
    expect(records[0]).toMatchObject({ handlerResult: "failed", result: "blocked" })
  })

  it("credits the last rewrite and the strongest permission in configuration order", async () => {
    const { records } = await entries(
      [{ hooks: [cmd("first"), cmd("next"), cmd("ask"), cmd("allow")] }],
      {
        first: { updatedInput: {} },
        next: { updatedInput: {} },
        ask: { permissionDecision: "ask" },
        allow: { permissionDecision: "allow" },
      }
    )
    expect(records.map((r) => r.effect)).toEqual(["observed", "applied", "applied", "observed"])
  })

  it("records what a guard that could not run decided", async () => {
    const { records } = await entries([{ hooks: [cmd("fenced")] }], {
      fenced: fencedHookOutcome("PreToolUse", "command"),
    })
    expect(records[0]).toMatchObject({
      stage: "skipped",
      skippedBecause: "fenced",
      result: "blocked",
      effect: "applied",
    })
    expect(records[0].failure).toBeUndefined()
  })

  it("hands each applied entry's outcome to the caller, for its text", async () => {
    const outcomes: (HookOutcome | undefined)[] = []
    await run(
      [{ matcher: "Read", hooks: [cmd("skipped")] }, { hooks: [cmd("guard")] }],
      { guard: { block: "no" } },
      { onEntry: (_record, outcome) => outcomes.push(outcome) }
    ).decision
    expect(outcomes).toEqual([undefined, expect.objectContaining({ block: "no" })])
  })

  it("numbers identical entries and reports a detached one as detached", async () => {
    const { records, ids } = await entries(
      [{ hooks: [cmd("bg", { async: true }), cmd("bg", { async: true })] }],
      {}
    )
    expect(ids[0]).toEqual([ids[0][0], `${ids[0][0]}~2`])
    expect(records.map((r) => r.entryId).sort()).toEqual([...ids[0]].sort())
    expect(records.every((r) => r.result === "detached")).toBe(true)
  })

  it("hashes nothing for a caller that records no entries", async () => {
    const { decision } = run([{ hooks: [cmd("a")] }], { a: { block: "no" } })
    expect((await decision).block).toBe("no")
  })
})

it("only credits the deny on a blocked tool, but preserves post-tool feedback", async () => {
  const groups = [{ hooks: [cmd("rewrite"), cmd("context"), cmd("deny")] }]
  const answers = {
    rewrite: { updatedInput: { x: 2 } },
    context: { additionalContext: "a" },
    deny: { block: "no" },
  }
  const pre = run(groups, answers)
  await pre.decision
  expect(pre.records.map((r) => r.effect)).toEqual(["observed", "observed", "applied"])
  const post = run(groups, answers, { eventName: "PostToolUse" })
  await post.decision
  expect(post.records[1]?.effect).toBe("applied")
})

it("ignores defer only on a runner without a resume path", async () => {
  const groups = [{ hooks: [cmd("first"), cmd("next")] }]
  const answers = {
    first: { permissionDecision: "ask" },
    next: { permissionDecision: "defer" },
  } as const
  const host = run(groups, answers, { supportsDefer: false })
  expect((await host.decision).permissionDecision).toBe("ask")
  expect(host.records.map((r) => r.effect)).toEqual(["applied", "observed"])
  expect((await run(groups, answers).decision).permissionDecision).toBe("defer")
})

it("credits a surviving mutation or context even when the accompanying vote loses", async () => {
  const { decision, records } = run(
    [{ hooks: [cmd("first"), cmd("second"), cmd("third")] }],
    {
      first: { permissionDecision: "defer", updatedInput: { msg: "fresh" } },
      second: { permissionDecision: "allow", additionalContext: "context" },
      third: { permissionDecision: "ask" },
    },
    { supportsDefer: false }
  )
  expect(await decision).toMatchObject({
    permissionDecision: "ask",
    updatedInput: { msg: "fresh" },
    additionalContext: "context",
  })
  expect(records).toMatchObject([
    { handlerResult: "deferred", result: "rewrote", effect: "applied" },
    { handlerResult: "allowed", result: "context", effect: "applied" },
    { result: "asked", effect: "applied" },
  ])
})
