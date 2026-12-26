import { findCommand } from "./catalog"
import {
  CANCEL_GRACE_MS,
  INTERRUPTED,
  LEASE_ISSUING_COMMAND,
  invokeCommand,
  pollOperation,
  preflight,
} from "./invoke"
import type { CommandOutcome, HostTransport, RequestOptions } from "./transport"
import { commandForWire, type ApiCommandEntry } from "./types"

interface Recorded {
  kind: "execute" | "request"
  name: string
  body: unknown
  options?: RequestOptions
}

function transport(
  wire: "internal" | "http",
  answers: CommandOutcome[] | ((call: Recorded) => CommandOutcome)
): HostTransport & { calls: Recorded[] } {
  const calls: Recorded[] = []
  const queue = Array.isArray(answers) ? [...answers] : null
  const next = (call: Recorded): CommandOutcome => {
    if (queue) return queue.shift() ?? { ok: true, result: {} }
    return (answers as (call: Recorded) => CommandOutcome)(call)
  }
  return {
    wire,
    label: `test ${wire}`,
    calls,
    async execute(name, body, options) {
      const call: Recorded = { kind: "execute", name, body, options }
      calls.push(call)
      return next(call)
    },
    async request(method, routePath, body, options) {
      const call: Recorded = { kind: "request", name: `${method} ${routePath}`, body, options }
      calls.push(call)
      return next(call)
    },
  }
}

function entry(overrides: Partial<ApiCommandEntry> = {}): ApiCommandEntry {
  return {
    name: "demo_command",
    group: "demo",
    action: "command",
    target: "execution",
    capability: "client.write",
    risk: "low",
    approval: "none",
    idempotency: "required",
    wires: ["internal", "http"],
    bodyKind: "fields",
    flags: [],
    ...overrides,
  }
}

describe("preflight", () => {
  it("passes a command the wire carries", () => {
    expect(
      preflight({ entry: entry(), transport: transport("http", []), body: {} })
    ).toBeUndefined()
  })

  it("refuses a client-target command on the device wire before sending it", () => {
    const failure = preflight({
      entry: entry({ target: "client", wires: ["internal"] }),
      transport: transport("http", []),
      body: {},
    })
    expect(failure?.cause).toBe("unknown-command")
    expect(failure?.details?.join(" ")).toContain("execution and host-admin")
    expect(failure?.fix?.join(" ")).toContain("headless host")
  })

  it("refuses a device-only command on the headless wire", () => {
    const failure = preflight({
      entry: entry({ wires: ["http"] }),
      transport: transport("internal", []),
      body: {},
    })
    expect(failure?.cause).toBe("unknown-command")
    expect(failure?.fix?.join(" ")).toContain("device host")
  })

  it("ignores approvals on the headless wire, where a service principal is the authority", () => {
    expect(
      preflight({
        entry: entry({ approval: "interactive" }),
        transport: transport("internal", []),
        body: {},
      })
    ).toBeUndefined()
    expect(
      preflight({
        entry: entry({ approval: "signed-policy" }),
        transport: transport("internal", []),
        body: {},
      })
    ).toBeUndefined()
  })

  it("names the lease command for an interactive approval on the device wire", () => {
    const failure = preflight({
      entry: entry({ approval: "interactive" }),
      transport: transport("http", []),
      body: {},
    })
    expect(failure?.cause).toBe("refused")
    expect(failure?.fix?.[0]).toContain("host_admin_lease_issue")
  })

  it("accepts an interactive command once a lease is supplied, in either spelling", () => {
    for (const field of ["adminLease", "admin_lease"]) {
      expect(
        preflight({
          entry: entry({ approval: "interactive" }),
          transport: transport("http", []),
          body: { [field]: "lease-1" },
        })
      ).toBeUndefined()
    }
  })

  it("never demands a lease from the command that issues leases", () => {
    expect(
      preflight({
        entry: entry({ name: LEASE_ISSUING_COMMAND, approval: "interactive" }),
        transport: transport("http", []),
        body: {},
      })
    ).toBeUndefined()
  })

  it("says a signed policy is authored on the host, not by the CLI", () => {
    const failure = preflight({
      entry: entry({ approval: "signed-policy" }),
      transport: transport("http", []),
      body: {},
    })
    expect(failure?.fix?.join(" ")).toContain("authored on the host")
  })

  it("accepts a signed-policy command once a policy id is supplied", () => {
    expect(
      preflight({
        entry: entry({ approval: "signed-policy" }),
        transport: transport("http", []),
        body: { policyId: "pol_1" },
      })
    ).toBeUndefined()
  })
})

describe("invokeCommand", () => {
  it("mints a UUID idempotency key for a command that requires one", async () => {
    const host = transport("internal", [{ ok: true, result: { ok: true } }])
    await invokeCommand({
      entry: entry(),
      body: {},
      transport: host,
      timeoutMs: 1000,
      newId: () => "11111111-1111-4111-8111-111111111111",
    })
    expect(host.calls[0].options?.idempotencyKey).toBe("11111111-1111-4111-8111-111111111111")
  })

  it("sends no key for a structural command unless one was given", async () => {
    const host = transport("internal", [{ ok: true, result: {} }])
    await invokeCommand({
      entry: entry({ idempotency: "structural" }),
      body: {},
      transport: host,
      timeoutMs: 1000,
    })
    expect(host.calls[0].options?.idempotencyKey).toBeUndefined()
  })

  it.each([
    ["required", true],
    ["structural", true],
    ["forbidden", false],
  ] as const)(
    "lets a %s command move to the relay after it may have arrived: %p",
    async (idempotency, replaySafe) => {
      const host = transport("internal", [{ ok: true, result: {} }])
      await invokeCommand({
        entry: entry({ idempotency }),
        body: {},
        transport: host,
        timeoutMs: 1000,
      })
      expect(host.calls[0].options?.replaySafe).toBe(replaySafe)
    }
  )

  it("honours an explicit key over the minted one", async () => {
    const host = transport("internal", [{ ok: true, result: {} }])
    await invokeCommand({
      entry: entry(),
      body: {},
      transport: host,
      timeoutMs: 1000,
      idempotencyKey: "22222222-2222-4222-8222-222222222222",
      newId: () => "minted",
    })
    expect(host.calls[0].options?.idempotencyKey).toBe("22222222-2222-4222-8222-222222222222")
  })

  it("returns a completed result without polling", async () => {
    const host = transport("internal", [{ ok: true, result: { value: 1 } }])
    const result = await invokeCommand({
      entry: entry(),
      body: {},
      transport: host,
      timeoutMs: 1000,
      wait: true,
    })
    expect(result.outcome).toMatchObject({ ok: true, result: { value: 1 } })
    expect(result.waited).toBeUndefined()
    expect(host.calls).toHaveLength(1)
  })

  it("reports the operation id for an accepted call without --wait", async () => {
    const host = transport("internal", [
      { ok: true, accepted: true, result: {}, operationId: "op_1" },
    ])
    const result = await invokeCommand({
      entry: entry(),
      body: {},
      transport: host,
      timeoutMs: 1000,
    })
    expect(result.operationId).toBe("op_1")
    expect(result.waited).toBeUndefined()
    expect(host.calls).toHaveLength(1)
  })

  it("polls the receipt to completion under --wait", async () => {
    const host = transport("internal", [
      { ok: true, accepted: true, result: {}, operationId: "op_1" },
      { ok: true, result: { id: "op_1", done: false, status: "running" } },
      { ok: true, result: { id: "op_1", done: true, status: "succeeded", result: { done: true } } },
    ])
    const result = await invokeCommand({
      entry: entry(),
      body: {},
      transport: host,
      timeoutMs: 10_000,
      wait: true,
      sleep: async () => undefined,
    })
    expect(result.waited).toBe(true)
    expect(result.outcome).toMatchObject({ ok: true, result: { done: true } })
    expect(host.calls[1].name).toBe("GET /internal/operations/op_1")
  })

  it("does not poll a failed call", async () => {
    const host = transport("internal", [{ ok: false, cause: "refused", message: "no" }])
    const result = await invokeCommand({
      entry: entry(),
      body: {},
      transport: host,
      timeoutMs: 1000,
      wait: true,
    })
    expect(result.outcome).toMatchObject({ ok: false })
    expect(host.calls).toHaveLength(1)
  })

  it.each([
    [
      "the Host stops answering",
      [
        {
          ok: false,
          cause: "failed",
          message: "the host answered HTTP 503",
          status: 503,
          retryable: true,
          retryAfter: "1",
          problem: { status: 503, retryable: true },
        },
      ],
    ],
    ["the connection drops", [{ ok: false, cause: "network", message: "ECONNRESET" }]],
    ["the answer is not an operation", [{ ok: true, result: {} }]],
    [
      "the operation fails",
      [{ ok: true, result: { id: "op_9", done: true, status: "failed", error: "boom" } }],
    ],
    ["it was cancelled", [{ ok: true, result: { id: "op_9", done: true, status: "cancelled" } }]],
  ] as Array<[string, CommandOutcome[]]>)(
    "keeps the id of accepted work when %s, and never sends it again",
    async (_case, polls) => {
      const host = transport("internal", [
        { ok: true, accepted: true, result: {}, operationId: "op_9" },
        ...polls,
      ])
      const result = await invokeCommand({
        entry: entry(),
        body: {},
        transport: host,
        timeoutMs: 1000,
        wait: true,
        sleep: async () => undefined,
      })
      expect(result).toMatchObject({
        operationId: "op_9",
        outcome: { ok: false, operationId: "op_9" },
      })
      expect(host.calls.filter((call) => call.kind === "execute")).toHaveLength(1)
    }
  )

  it("does not pass on a failed poll's advice to try again as advice about the command", async () => {
    const host = transport("internal", [
      { ok: true, accepted: true, result: {}, operationId: "op_9" },
      {
        ok: false,
        cause: "failed",
        message: "the host answered HTTP 503",
        retryable: true,
        retryAfterMs: 1000,
        problem: { retryable: true },
      },
    ])
    const { outcome } = await invokeCommand({
      entry: entry(),
      body: {},
      transport: host,
      timeoutMs: 1000,
      wait: true,
      sleep: async () => undefined,
    })
    expect(outcome).toEqual({
      ok: false,
      cause: "failed",
      operationId: "op_9",
      message:
        "operation op_9 was accepted, but its state could not be read: the host answered HTTP 503",
    })
  })

  it("marks what it refused itself, and only that, as never sent", async () => {
    const host = transport("internal", [
      { ok: false, cause: "invalid-request", status: 422, message: "no" },
    ])
    const call = (overrides: Partial<Parameters<typeof invokeCommand>[0]>) =>
      invokeCommand({ entry: entry(), body: {}, transport: host, timeoutMs: 1000, ...overrides })
    for (const refused of [{ idempotencyKey: "nope" }, { maxPages: 0 }, { all: true }]) {
      const { outcome } = await call(refused)
      expect(outcome).toMatchObject({ ok: false, cause: "invalid-request", unsent: true })
    }
    expect(host.calls).toHaveLength(0)
    const { outcome } = await call({})
    expect(outcome).toMatchObject({ ok: false, cause: "invalid-request", status: 422 })
    expect(outcome).not.toHaveProperty("unsent")
  })
})

describe("pollOperation", () => {
  it("uses the device receipt route on the device wire", async () => {
    const host = transport("http", [
      { ok: true, result: { id: "op", done: true, status: "succeeded", result: 1 } },
    ])
    await pollOperation({
      transport: host,
      operationId: "op_2",
      timeoutMs: 5000,
      sleep: async () => undefined,
    })
    expect(host.calls[0].name).toBe("GET /api/operations/op_2")
  })

  it("reports a failed operation with the host's reason", async () => {
    const host = transport("internal", [
      { ok: true, result: { id: "op", done: true, status: "failed", error: "boom" } },
    ])
    const outcome = await pollOperation({
      transport: host,
      operationId: "op_3",
      timeoutMs: 5000,
      sleep: async () => undefined,
    })
    expect(outcome).toMatchObject({ ok: false, cause: "failed", message: "boom" })
  })

  it("surfaces a transport failure during polling instead of looping on it", async () => {
    const host = transport("internal", [{ ok: false, cause: "network", message: "ECONNRESET" }])
    const outcome = await pollOperation({
      transport: host,
      operationId: "op_4",
      timeoutMs: 5000,
      sleep: async () => undefined,
    })
    expect(outcome).toMatchObject({ ok: false, cause: "network" })
    expect(host.calls).toHaveLength(1)
  })

  it("gives up at the timeout instead of polling forever", async () => {
    let clock = 0
    const host = transport("internal", () => ({
      ok: true,
      result: { id: "op_5", done: false, status: "running" },
    }))
    const outcome = await pollOperation({
      transport: host,
      operationId: "op_5",
      timeoutMs: 1500,
      sleep: async () => {
        clock += 500
      },
      now: () => clock,
    })
    expect(outcome).toMatchObject({ ok: false, cause: "timeout", operationId: "op_5" })
  })

  it("says the work goes on when a person interrupts the wait", async () => {
    const controller = new AbortController()
    const host = transport("internal", () => {
      controller.abort(INTERRUPTED)
      return { ok: true, result: { id: "op_6", done: false, status: "running" } }
    })
    const outcome = await pollOperation({
      transport: host,
      operationId: "op_6",
      timeoutMs: 5000,
      sleep: async () => undefined,
      signal: controller.signal,
    })
    expect(outcome).toMatchObject({
      ok: false,
      operationId: "op_6",
      message: "interrupted: operation op_6 is still running on the host",
    })
  })
})

describe("preflight against real commands", () => {
  it("refuses a critical interactive command on the device wire with the lease fix", () => {
    const command = findCommand("agent_task_cancel")!
    expect(command.approval).toBe("interactive")
    const failure = preflight({ entry: command, transport: transport("http", []), body: {} })
    expect(failure?.fix?.[0]).toContain("host_admin_lease_issue")
  })

  it("lets the same command through on the headless wire", () => {
    const command = findCommand("agent_task_cancel")!
    expect(
      preflight({ entry: command, transport: transport("internal", []), body: {} })
    ).toBeUndefined()
  })
})

describe("canonical Operation values", () => {
  it("preserves an explicit null result", async () => {
    const result = await pollOperation({
      transport: transport("internal", [
        { ok: true, result: { id: "op", done: true, status: "succeeded", result: null } },
      ]),
      operationId: "op",
      timeoutMs: 1000,
      sleep: async () => {},
    })
    expect(result).toEqual({ ok: true, result: null })
  })
})

describe("--all pagination", () => {
  const paged = entry({
    name: "session_list",
    idempotency: "structural",
    inputSchema: { type: "object", properties: { pageToken: { type: "string" } } },
    outputSchema: {
      type: "object",
      properties: { items: { type: "array" }, nextPageToken: { type: "string" } },
    },
  })
  const timeline = entry({
    name: "session_timeline",
    idempotency: "structural",
    inputSchema: { type: "object", properties: { cursor: { type: "string" } } },
    outputSchema: {
      type: "object",
      required: ["items", "revision", "hasMore"],
      properties: {
        items: { type: "array" },
        revision: { type: "integer" },
        nextCursor: { type: "string" },
        hasMore: { type: "boolean" },
      },
    },
  })

  const all = (
    answers: CommandOutcome[],
    overrides: Partial<Parameters<typeof invokeCommand>[0]> = {}
  ) => {
    const host = transport("internal", answers)
    return {
      host,
      result: invokeCommand({
        entry: paged,
        body: {},
        transport: host,
        timeoutMs: 1000,
        all: true,
        ...overrides,
      }),
    }
  }
  const page = (result: Record<string, unknown>): CommandOutcome => ({ ok: true, result })

  it("describes the whole list, not its first page", async () => {
    const { result } = all([
      page({ items: [1], total: 2, truncated: true, approximateBytes: 10, nextPageToken: "b" }),
      page({ items: [2], total: 3, truncated: false, approximateBytes: 7 }),
    ])
    expect((await result).outcome).toEqual({
      ok: true,
      result: { items: [1, 2], total: 3, truncated: false, approximateBytes: 17 },
    })
  })

  it("answers a refusal of the first page as the command's own answer", async () => {
    const refusal = { ok: false, reason: "disabled" }
    expect((await all([page(refusal)]).result).outcome).toEqual({ ok: true, result: refusal })
    // A page reader sees items only, so an empty stream must not hide it.
    const onPage = jest.fn()
    expect((await all([page(refusal)], { onPage }).result).outcome).toMatchObject({
      ok: false,
      cause: "refused",
      code: "disabled",
    })
    expect(onPage).not.toHaveBeenCalled()
  })

  it("fails when a later page is refused, instead of returning part of the list", async () => {
    const { result } = all([
      page({ items: [1], nextPageToken: "b" }),
      page({ ok: false, code: "host_unavailable" }),
    ])
    expect((await result).outcome).toMatchObject({
      ok: false,
      cause: "refused",
      code: "host_unavailable",
      message: "the host refused page 2: host_unavailable",
    })
  })

  it("does not stitch pages of two states of a list together", async () => {
    const { result } = all([
      page({ items: [1], revision: "r1", nextPageToken: "b" }),
      page({ items: [2], revision: "r2" }),
    ])
    expect((await result).outcome).toMatchObject({ ok: false, code: "pagination_changed" })
  })

  it("follows a live timeline whose revision moves on, because its cursor names a row", async () => {
    const { result } = all(
      [
        page({ items: [1], revision: 3, nextCursor: "c2", hasMore: true }),
        page({ items: [2], revision: 4, hasMore: false }),
      ],
      { entry: timeline }
    )
    expect((await result).outcome).toEqual({
      ok: true,
      result: { items: [1, 2], revision: 4, hasMore: false },
    })
  })

  it("stops at --max-pages without passing a partial list off as the whole", async () => {
    const { host, result } = all(
      [page({ items: [1], nextPageToken: "b" }), page({ items: [2], nextPageToken: "c" })],
      { maxPages: 2 }
    )
    expect((await result).outcome).toMatchObject({ ok: false, code: "pagination_limit" })
    expect(host.calls).toHaveLength(2)
  })

  it("hands each page over as it arrives, waits for the reader, and keeps no items", async () => {
    const events: string[] = []
    const answers = [
      page({ items: [1, 2], total: 3, nextPageToken: "b" }),
      page({ items: [3], total: 3 }),
    ]
    const host = transport("internal", () => {
      events.push("request")
      return answers.shift()!
    })
    const { outcome } = await invokeCommand({
      entry: paged,
      body: {},
      transport: host,
      timeoutMs: 1000,
      all: true,
      onPage: async ({ items }) => {
        await Promise.resolve()
        events.push(`read ${items.join(",")}`)
      },
    })
    expect(events).toEqual(["request", "read 1,2", "request", "read 3"])
    expect(outcome).toEqual({ ok: true, result: { total: 3 } })
  })

  describe("budgets", () => {
    /** Three pages, 400 ms each, on a clock the test owns. */
    const slow = (overrides: Partial<Parameters<typeof invokeCommand>[0]>) => {
      let clock = 0
      let served = 0
      const host = transport("internal", () => {
        clock += 400
        served++
        return page({ items: [served], ...(served < 3 ? { nextPageToken: `p${served}` } : {}) })
      })
      return {
        host,
        result: invokeCommand({
          entry: paged,
          body: {},
          transport: host,
          timeoutMs: 500,
          all: true,
          now: () => clock,
          ...overrides,
        }),
      }
    }

    it("gives every page the whole per-request timeout when no total was named", async () => {
      const { host, result } = slow({})
      expect((await result).outcome).toEqual({ ok: true, result: { items: [1, 2, 3] } })
      expect(host.calls.map((call) => call.options?.timeoutMs)).toEqual([500, 500, 500])
    })

    it("spends one total across the pages when there is one", async () => {
      const { host, result } = slow({ totalTimeoutMs: 700 })
      expect((await result).outcome).toMatchObject({ ok: false, cause: "timeout" })
      expect(host.calls.map((call) => call.options?.timeoutMs)).toEqual([500, 300])
    })
  })

  it("follows nextCursor to the last page instead of stopping after the first", async () => {
    const host = transport("internal", [
      { ok: true, result: { items: [1], revision: 3, nextCursor: "c2", hasMore: true } },
      { ok: true, result: { items: [2], revision: 3, nextCursor: "c3", hasMore: true } },
      { ok: true, result: { items: [3], revision: 3, hasMore: false } },
    ])
    const result = await invokeCommand({
      entry: timeline,
      body: { sessionId: "s" },
      transport: host,
      timeoutMs: 1000,
      all: true,
    })
    expect(result.outcome).toEqual({
      ok: true,
      result: { items: [1, 2, 3], revision: 3, hasMore: false },
    })
    expect(host.calls.map((call) => (call.body as { cursor?: string }).cursor)).toEqual([
      undefined,
      "c2",
      "c3",
    ])
  })

  it("fails when a page says more follow but names no continuation", async () => {
    const host = transport("internal", [
      { ok: true, result: { items: [1], revision: 3, hasMore: true } },
    ])
    const result = await invokeCommand({
      entry: timeline,
      body: {},
      transport: host,
      timeoutMs: 1000,
      all: true,
    })
    expect(result.outcome).toMatchObject({ ok: false, code: "pagination_truncated" })
  })

  it("refuses a command with no page convention before sending anything", async () => {
    const host = transport("internal", [{ ok: true, result: { items: [] } }])
    const result = await invokeCommand({
      entry: entry({ name: "plugin_install" }),
      body: {},
      transport: host,
      timeoutMs: 1000,
      all: true,
    })
    expect(result.outcome).toMatchObject({
      ok: false,
      cause: "invalid-request",
      code: "pagination_unsupported",
    })
    expect(host.calls).toHaveLength(0)
  })
})

describe("Operation documents", () => {
  it("treats a receipt without the boolean done as an invalid answer, not a settled one", async () => {
    const host = transport("internal", [{ ok: true, result: { status: "completed", result: 1 } }])
    const outcome = await pollOperation({
      transport: host,
      operationId: "11111111-1111-4111-8111-111111111111",
      timeoutMs: 1000,
      sleep: async () => undefined,
    })
    expect(outcome).toMatchObject({ ok: false, message: "host returned an invalid operation" })
  })
})

describe("interrupting a command that names its execution", () => {
  const cancellable = entry({
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string" },
        execution: {
          type: "object",
          properties: { id: { type: "string" }, cancel: { type: "boolean" } },
        },
      },
    },
  })

  /** A Host that answers the change when the test says so, and its cancel at once. */
  function host(cancelAnswer: CommandOutcome = { ok: true, result: null }) {
    const calls: Recorded[] = []
    let settle!: (outcome: CommandOutcome) => void
    const answer = new Promise<CommandOutcome>((resolve) => {
      settle = resolve
    })
    const hostTransport: HostTransport = {
      wire: "http",
      label: "test",
      async execute(name, body, options) {
        calls.push({ kind: "execute", name, body, options })
        if ((body?.execution as { cancel?: boolean } | undefined)?.cancel) return cancelAnswer
        const stopped = new Promise<CommandOutcome>((resolve) =>
          options?.signal?.addEventListener("abort", () =>
            resolve({ ok: false, cause: "timeout", message: "budget" })
          )
        )
        return Promise.race([answer, stopped])
      },
      request: async () => ({ ok: true, result: {} }),
    }
    return { transport: hostTransport, calls, settle }
  }

  const run = (h: ReturnType<typeof host>, signal: AbortSignal, body = {}) =>
    invokeCommand({
      entry: cancellable,
      body: { repo: "o/r", ...body },
      transport: h.transport,
      timeoutMs: 60_000,
      signal,
    })

  it("asks the host to cancel that call and answers what the host says became of it", async () => {
    const h = host()
    const controller = new AbortController()
    const pending = run(h, controller.signal)
    controller.abort(INTERRUPTED)
    const [change, cancel] = h.calls
    const { id } = (change.body as { execution: { id: string } }).execution
    expect(id).toMatch(/^[0-9a-f-]{36}$/)
    expect(cancel.body).toEqual({ repo: "o/r", execution: { id, cancel: true } })
    // Its own request: under the change's key the host would replay the change.
    expect(cancel.options?.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/)
    expect(cancel.options?.idempotencyKey).not.toBe(change.options?.idempotencyKey)
    expect(cancel.options?.signal).toBeUndefined()

    const answered: CommandOutcome = {
      ok: false,
      cause: "refused",
      code: "plugin_change_cancelled",
      message: "cancelled",
    }
    h.settle(answered)
    await expect(pending).resolves.toEqual({ outcome: answered })
  })

  it("reports the change as made when the cancel came too late", async () => {
    const h = host()
    const controller = new AbortController()
    const pending = run(h, controller.signal, { execution: { id: "mine" } })
    controller.abort(INTERRUPTED)
    expect(h.calls[1].body).toMatchObject({ execution: { id: "mine", cancel: true } })
    h.settle({ ok: true, result: { version: "2.0.0" } })
    await expect(pending).resolves.toEqual({ outcome: { ok: true, result: { version: "2.0.0" } } })
  })

  it("only stops waiting when a budget ran out", async () => {
    const h = host()
    const controller = new AbortController()
    const pending = run(h, controller.signal)
    controller.abort()
    await expect(pending).resolves.toMatchObject({
      outcome: { cause: "timeout", message: "budget" },
    })
    expect(h.calls).toHaveLength(1)
  })

  it.each([
    [{ ok: true, result: null } as const, /has not said whether the change was made/],
    [
      { ok: false, cause: "network", message: "offline" } as const,
      /could not be asked to cancel: offline/,
    ],
  ])("says so when the host never answers the change", async (cancelAnswer, message) => {
    jest.useFakeTimers()
    try {
      const h = host(cancelAnswer)
      const controller = new AbortController()
      const pending = run(h, controller.signal)
      controller.abort(INTERRUPTED)
      await jest.advanceTimersByTimeAsync(CANCEL_GRACE_MS)
      const { outcome } = await pending
      expect(outcome).toMatchObject({ ok: false, cause: "timeout" })
      expect((outcome as { message: string }).message).toMatch(message)
    } finally {
      jest.useRealTimers()
    }
  })

  it("sends a cancel the caller wrote as it is, and names nothing it cannot cancel", async () => {
    const h = transport("http", [])
    const execution = { id: "mine", cancel: true }
    await invokeCommand({ entry: cancellable, body: { execution }, transport: h, timeoutMs: 1000 })
    await invokeCommand({ entry: entry(), body: {}, transport: h, timeoutMs: 1000 })
    expect(h.calls.map((call) => call.body)).toEqual([{ execution }, {}])
  })

  it("covers every package change a Host can cancel", () => {
    for (const name of [
      "plugin_install",
      "plugin_install_from_github",
      "plugin_commit_staged_update",
      "plugin_backup_restore",
    ]) {
      for (const wire of ["http", "internal"] as const) {
        const { properties } = commandForWire(findCommand(name)!, wire).inputSchema as {
          properties: Record<string, unknown>
        }
        expect(properties.execution).toMatchObject({ properties: { cancel: { type: "boolean" } } })
      }
    }
    expect(commandForWire(findCommand("plugin_uninstall")!, "http").inputSchema).not.toHaveProperty(
      "properties.execution"
    )
  })
})
