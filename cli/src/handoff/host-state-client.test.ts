import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  createEmptyHostStateSession,
  hostStateDigest,
  type HostStateAppliedAction,
} from "@cognia/agent-config-types/host-state"

import {
  attachLocalHost,
  attachedHostStatePath,
  detachLocalHost,
  flushAttachedHostStateOutbox,
  queueAttachedHostStateAction,
  readAttachedHost,
  readAttachedHostStateOutbox,
  createLocalHostStateClient,
  createTransientHostStateDeps,
  type AttachedHostStateRecord,
} from "./host-state-client"

const endpoint = { baseUrl: "http://127.0.0.1:1234", devToken: "secret" }

function writableStatus(hostId = "host-a", hostGeneration = 3) {
  return {
    hostId,
    hostGeneration,
    hostSeq: 7,
    leaseExpiresAt: 100,
    pendingDispatch: 0,
    pendingBroadcast: 0,
    recovery: "ready" as const,
  }
}

describe("local HostState attach client", () => {
  it("reuses loopback dev-token auth for snapshots and events", async () => {
    const event: HostStateAppliedAction = {
      channel: "cognia://target/target-a/sessions/session-a",
      hostId: "host-a",
      hostGeneration: 2,
      hostSeq: 5,
      outcome: "applied",
    }
    const fetcher = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ok: true,
          result: {
            hostId: "host-a",
            hostGeneration: 2,
            hostSeq: 5,
            leaseExpiresAt: 100,
            pendingDispatch: 0,
            pendingBroadcast: 0,
            recovery: "ready",
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: true, events: [event] }),
      })
    const client = createLocalHostStateClient(endpoint, { fetch: fetcher as typeof fetch })

    await client.status({
      accountId: "local-default",
      runtimeTargetId: "target-a",
    })
    await expect(client.nextEvents(4)).resolves.toEqual([event])

    expect(fetcher.mock.calls[0][1].headers).toMatchObject({ "X-Cognia-Dev-Token": "secret" })
    expect(fetcher.mock.calls[1][0]).toContain("afterHostSeq=4")
  })

  it("fails closed on malformed bridge envelopes", async () => {
    const client = createLocalHostStateClient(endpoint, {
      fetch: jest.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true }) }) as never,
    })
    await expect(
      client.status({ accountId: "local-default", runtimeTargetId: "target-a" })
    ).rejects.toThrow("host_state_bridge_malformed")
  })

  it("validates canonical Agent RPC envelopes before attached TUI replay", async () => {
    const envelope = {
      schemaVersion: 1,
      eventId: "event-1",
      sequence: 1,
      sessionId: "session-a",
      runId: "run-1",
      turnId: "turn-1",
      attemptId: "attempt-1",
      hostRef: "host-a",
      runtime: "anthropic-agent-sdk",
      timestamp: "2026-08-14T00:00:00.000Z",
      event: { kind: "text-delta", delta: "hello" },
    }
    const fetcher = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, cursor: 1, events: [envelope] }),
    })
    const client = createLocalHostStateClient(endpoint, { fetch: fetcher as typeof fetch })

    await expect(client.nextAgentEvents()).resolves.toEqual([envelope])
    expect(fetcher.mock.calls[0][0]).toContain("/host-state/agent-events")

    fetcher.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ ok: true, cursor: 2, events: [{ eventId: "bad" }] }),
    })
    await expect(client.nextAgentEvents()).rejects.toThrow("host_state_agent_events_malformed")
  })

  it("uses the retained reply when a Host turn settles ahead of the agent poll (H09)", async () => {
    const controller = new AbortController()
    const envelope = (seq: number) => ({
      schemaVersion: 1,
      eventId: `event-${seq}`,
      sequence: seq,
      sessionId: "s1",
      runId: "r",
      turnId: "t",
      attemptId: "a",
      hostRef: "h",
      runtime: "anthropic-agent-sdk",
      timestamp: "2026-08-14T00:00:00.000Z",
      event: { kind: "text-delta", delta: String(seq) },
    })
    const page = (seqs: number[]) => ({
      ok: true,
      json: async () => ({ ok: true, cursor: seqs.at(-1), events: seqs.map(envelope) }),
    })
    let unblock!: () => void
    let notify!: () => void
    const polling = new Promise<void>((resolve) => {
      notify = resolve
    })
    const fetcher = jest
      .fn()
      .mockResolvedValueOnce(page([1, 2]))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            unblock = () => resolve(page([3, 4]))
            notify()
          })
      )
      .mockResolvedValueOnce(page([2, 3]))
    const client = createLocalHostStateClient(endpoint, { fetch: fetcher })
    const received: number[] = []
    let catchUp!: () => Promise<void>
    const subscription = client.subscribeAgentEvents(
      (event) => {
        received.push(event.sequence)
        if (event.sequence === 4) controller.abort()
      },
      controller.signal,
      undefined,
      (replay) => {
        catchUp = replay
      }
    )
    await polling
    await catchUp()
    expect(received).toEqual([1, 2, 3])
    expect(fetcher.mock.calls[2][0]).toContain("afterCursor=1")
    unblock()
    await subscription
    expect(received).toEqual([1, 2, 3, 4])
  })

  it("re-snapshots instead of skipping a truncated HostState replay window", async () => {
    const event: HostStateAppliedAction = {
      channel: "cognia://target/target-a/sessions/session-a",
      hostId: "host-a",
      hostGeneration: 2,
      hostSeq: 5,
      outcome: "applied",
    }
    const fetcher = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: true, events: [], gap: true }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: true, events: [event], gap: false }),
      })
    const client = createLocalHostStateClient(endpoint, { fetch: fetcher as typeof fetch })
    const controller = new AbortController()
    const onEvent = jest.fn(() => controller.abort())
    const onResync = jest.fn(async () => 4)

    await client.subscribe(1, onEvent, controller.signal, onResync)

    expect(onResync).toHaveBeenCalledTimes(1)
    expect(onEvent).toHaveBeenCalledWith(event)
    expect(fetcher.mock.calls[1][0]).toContain("afterHostSeq=4")
  })

  it("persists attached actions before submission and retains terminal receipts", async () => {
    const files = new Map<string, string>()
    const io = {
      home: "/tmp/cognia-host-state-test",
      readFile: (file: string) => files.get(file) ?? null,
      writeFile: (file: string, value: string) => files.set(file, value),
    }
    const record: AttachedHostStateRecord = {
      accountId: "account-a",
      runtimeTargetId: "target-a",
      hostId: "host-a",
      hostGeneration: 3,
      sessionId: "session-a",
      attachedAt: 1,
    }
    const action = queueAttachedHostStateAction(
      record,
      { kind: "message.enqueue", messageId: "message-a", text: "hello", attachments: [] },
      { ...io, baseRevision: 7, now: () => 10, randomId: () => "action-a" }
    )

    expect(readAttachedHostStateOutbox(io)).toEqual([
      expect.objectContaining({ action, status: "pending" }),
    ])
    const submit = jest.fn().mockResolvedValue({
      results: [
        {
          actionId: action.actionId,
          outcome: "applied",
          hostGeneration: 3,
          hostSeq: 8,
        },
      ],
    })
    await flushAttachedHostStateOutbox(
      {
        record,
        client: { status: jest.fn().mockResolvedValue(writableStatus()), submit } as never,
      },
      io
    )

    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({ actions: [action], runtimeTargetId: "target-a" })
    )
    expect(readAttachedHostStateOutbox(io)).toEqual([
      expect.objectContaining({ status: "sent", receipt: expect.objectContaining({ hostSeq: 8 }) }),
    ])
  })

  it("keeps transient failures pending and never replays another target's rows", async () => {
    const files = new Map<string, string>()
    const io = {
      home: "/tmp/cognia-host-state-isolation-test",
      readFile: (file: string) => files.get(file) ?? null,
      writeFile: (file: string, value: string) => files.set(file, value),
    }
    const record: AttachedHostStateRecord = {
      accountId: "account-a",
      runtimeTargetId: "target-a",
      hostId: "host-a",
      hostGeneration: 3,
      sessionId: "session-a",
      attachedAt: 1,
    }
    queueAttachedHostStateAction(record, { kind: "turn.abort" }, { ...io, randomId: () => "a" })
    const failingSubmit = jest.fn().mockRejectedValue(new Error("offline"))
    await expect(
      flushAttachedHostStateOutbox(
        {
          record,
          client: {
            status: jest.fn().mockResolvedValue(writableStatus()),
            submit: failingSubmit,
          } as never,
        },
        io
      )
    ).rejects.toThrow("offline")
    expect(readAttachedHostStateOutbox(io)[0]).toMatchObject({
      status: "pending",
      lastError: "offline",
    })

    const otherRecord = { ...record, runtimeTargetId: "target-b" }
    const otherSubmit = jest.fn()
    await flushAttachedHostStateOutbox(
      { record: otherRecord, client: { submit: otherSubmit } as never },
      io
    )
    expect(otherSubmit).not.toHaveBeenCalled()
  })

  it("never retries an obsolete answer ahead of the user's replacement (H06)", async () => {
    const io = createTransientHostStateDeps()
    const record = {
      accountId: "account-a",
      runtimeTargetId: "target-a",
      hostId: "host-a",
      hostGeneration: 3,
      sessionId: "session-a",
      attachedAt: 1,
    }
    const allow = { kind: "approval.respond", requestId: "p", decision: "allow" } as const
    const other = queueAttachedHostStateAction({ ...record, sessionId: "other" }, allow, io)
    queueAttachedHostStateAction(record, allow, io)
    const submit = jest
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({ results: [] })
    const connection = { record, client: { status: async () => writableStatus(), submit } as never }
    await expect(flushAttachedHostStateOutbox(connection, io)).rejects.toThrow("offline")
    const replacement = queueAttachedHostStateAction(record, { ...allow, decision: "deny" }, io)
    await flushAttachedHostStateOutbox(connection, io)
    expect(submit.mock.calls[1][0].actions).toEqual([replacement])
    expect(
      readAttachedHostStateOutbox(io).some((row) => row.action.actionId === other.actionId)
    ).toBe(true)
  })

  it("freezes attached actions when the Host generation moved on", async () => {
    const files = new Map<string, string>()
    const io = {
      home: "/tmp/cognia-host-state-frozen-test",
      readFile: (file: string) => files.get(file) ?? null,
      writeFile: (file: string, value: string) => files.set(file, value),
    }
    const record: AttachedHostStateRecord = {
      accountId: "account-a",
      runtimeTargetId: "target-a",
      hostId: "host-a",
      hostGeneration: 3,
      sessionId: "session-a",
      attachedAt: 1,
    }
    queueAttachedHostStateAction(record, { kind: "turn.abort" }, { ...io, randomId: () => "a" })
    const submit = jest.fn()

    await flushAttachedHostStateOutbox(
      {
        record,
        client: {
          status: jest.fn().mockResolvedValue({ ...writableStatus(), hostGeneration: 99 }),
          submit,
        } as never,
      },
      io
    )

    expect(submit).not.toHaveBeenCalled()
    expect(readAttachedHostStateOutbox(io)).toEqual([
      expect.objectContaining({ status: "pending" }),
    ])
  })

  it("resyncs agent-events gaps by advancing to the server cursor and breaks repeated gap loops", async () => {
    const controller = new AbortController()
    const seenCursors: number[] = []
    const resyncCursors: number[] = []
    const received: unknown[] = []
    const sampleEvent = {
      schemaVersion: 1,
      eventId: "event-13",
      sequence: 13,
      sessionId: "s1",
      runId: "run-1",
      turnId: "t1",
      attemptId: "attempt-1",
      hostRef: "host-a",
      runtime: "anthropic-agent-sdk",
      timestamp: "2026-08-14T00:00:00.000Z",
      event: { kind: "text-delta", delta: "hi" },
    }
    const client = createLocalHostStateClient(
      { baseUrl: "http://127.0.0.1:47823", devToken: "tok" },
      {
        fetch: (async (url: string) => {
          const parsed = new URL(url)
          const afterCursor = Number(parsed.searchParams.get("afterCursor"))
          seenCursors.push(afterCursor)
          if (seenCursors.length === 1) {
            return {
              ok: true,
              status: 200,
              json: async () => ({ ok: true, events: [], cursor: 12, gap: true }),
            } as Response
          }
          controller.abort()
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, events: [sampleEvent], cursor: 13, gap: false }),
          } as Response
        }) as unknown as typeof fetch,
      }
    )

    await client.subscribeAgentEvents(
      (event) => received.push(event),
      controller.signal,
      async (latestCursor) => {
        resyncCursors.push(latestCursor)
        return latestCursor
      }
    )
    expect(seenCursors).toEqual([0, 12])
    expect(resyncCursors).toEqual([12])
    expect(received).toEqual([sampleEvent])

    const spinClient = createLocalHostStateClient(
      { baseUrl: "http://127.0.0.1:47823", devToken: "tok" },
      {
        fetch: (async () =>
          ({
            ok: true,
            status: 200,
            json: async () => ({ ok: true, events: [], cursor: 5, gap: true }),
          }) as Response) as unknown as typeof fetch,
      }
    )
    const spinResync = jest.fn(async (latestCursor: number) => latestCursor)
    await expect(
      spinClient.subscribeAgentEvents(() => undefined, new AbortController().signal, spinResync)
    ).rejects.toThrow("host_state_agent_events_resync_required")
    expect(spinResync).toHaveBeenCalledTimes(5)
  })

  it("replays retained events returned alongside a gap response after resyncing state (F08)", async () => {
    const controller = new AbortController()
    const makeEnvelope = (seq: number) => ({
      schemaVersion: 1,
      eventId: `event-${seq}`,
      sequence: seq,
      sessionId: "session-a",
      runId: "run-1",
      turnId: "turn-1",
      attemptId: "attempt-1",
      hostRef: "host-a",
      runtime: "anthropic-agent-sdk",
      timestamp: "2026-08-14T00:00:00.000Z",
      event: { kind: "text-delta", delta: `msg-${seq}` },
    })

    const files = new Map<string, string>()
    const home = "/tmp/cognia-host-state-gap-replay"
    const endpointFile = `${home}/cli-endpoint.json`
    files.set(endpointFile, JSON.stringify({ baseUrl: "http://127.0.0.1:47823", devToken: "tok" }))
    const io = {
      home,
      homedir: home,
      env: { COGNIA_CLI_ENDPOINT_FILE: endpointFile },
      readFile: (file: string) => files.get(file) ?? null,
      writeFile: (file: string, value: string) => {
        files.set(file, value)
      },
      removeFile: (file: string) => {
        files.delete(file)
      },
    }

    const receivedOrder: string[] = []
    let agentPollCount = 0
    let snapshotCount = 0
    const snapshotBody = (revision: number) => {
      const state = {
        ...createEmptyHostStateSession("target-a", "session-a"),
        revision,
      }
      return {
        ok: true,
        result: {
          channel: state.channel,
          hostId: "host-a",
          hostGeneration: 3,
          cutHostSeq: 7,
          revision,
          digest: hostStateDigest(state),
          state,
        },
      }
    }

    const fetcher = jest.fn(async (url: string) => {
      if (url.endsWith("/api/dev/health")) {
        return { ok: true, status: 200, json: async () => ({ ok: true }) } as Response
      }
      if (url.endsWith("/api/dev/host-state/status")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, result: writableStatus() }),
        } as Response
      }
      if (url.endsWith("/api/dev/host-state/snapshot")) {
        snapshotCount += 1
        return { ok: true, status: 200, json: async () => snapshotBody(snapshotCount) } as Response
      }
      if (url.includes("/api/dev/host-state/agent-events")) {
        agentPollCount += 1
        if (agentPollCount === 1) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, events: [makeEnvelope(1)], cursor: 1, gap: false }),
          } as Response
        }
        if (agentPollCount === 2) {
          // Host ring evicted 2..13 but retained 14 and 15 alongside gap=true.
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              events: [makeEnvelope(14), makeEnvelope(15)],
              cursor: 15,
              gap: true,
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, events: [makeEnvelope(16)], cursor: 16, gap: false }),
        } as Response
      }
      throw new Error(`unexpected url ${url}`)
    })

    const connection = await attachLocalHost(
      {
        targetId: "target-a",
        sessionId: "session-a",
        signal: controller.signal,
        onHostStateSnapshot: (snap) => {
          receivedOrder.push(`snapshot:${snap.revision}`)
        },
        onAgentEvent: (env) => {
          receivedOrder.push(env.eventId)
          if (env.eventId === "event-16") controller.abort()
        },
      },
      { ...io, fetch: fetcher as unknown as typeof fetch }
    )

    await Promise.allSettled(connection.subscriptions)

    // Snapshot resync runs BEFORE replaying retained 14 and 15, and 14/15 are NOT skipped.
    expect(receivedOrder).toEqual([
      "snapshot:1",
      "event-1",
      "snapshot:2",
      "event-14",
      "event-15",
      "event-16",
    ])
  })

  it("drops late resync snapshots after /detach and passes AbortSignal to snapshot requests (F09)", async () => {
    const controller = new AbortController()
    const files = new Map<string, string>()
    const home = "/tmp/cognia-host-state-detach-race"
    const endpointFile = `${home}/cli-endpoint.json`
    files.set(endpointFile, JSON.stringify({ baseUrl: "http://127.0.0.1:47823", devToken: "tok" }))
    const io = {
      home,
      homedir: home,
      env: { COGNIA_CLI_ENDPOINT_FILE: endpointFile },
      readFile: (file: string) => files.get(file) ?? null,
      writeFile: (file: string, value: string) => {
        files.set(file, value)
      },
      removeFile: (file: string) => {
        files.delete(file)
      },
    }

    let snapshotCalls = 0
    let releaseLateSnapshot!: () => void
    const lateSnapshotGate = new Promise<void>((resolve) => {
      releaseLateSnapshot = resolve
    })
    let lateSnapshotStarted!: () => void
    const lateSnapshotInFlight = new Promise<void>((resolve) => {
      lateSnapshotStarted = resolve
    })
    const snapshotSignals: Array<AbortSignal | undefined> = []
    let agentPolls = 0

    const snapshotPayload = (revision: number) => {
      const state = {
        ...createEmptyHostStateSession("target-a", "session-a"),
        revision,
      }
      return {
        ok: true,
        result: {
          channel: state.channel,
          hostId: "host-a",
          hostGeneration: 3,
          cutHostSeq: 7,
          revision,
          digest: hostStateDigest(state),
          state,
        },
      }
    }

    const fetcher = jest.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/dev/health")) {
        return { ok: true, status: 200, json: async () => ({ ok: true }) } as Response
      }
      if (url.endsWith("/api/dev/host-state/status")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, result: writableStatus() }),
        } as Response
      }
      if (url.endsWith("/api/dev/host-state/snapshot")) {
        snapshotCalls += 1
        snapshotSignals.push(init?.signal ?? undefined)
        if (snapshotCalls === 2) {
          lateSnapshotStarted()
          // Simulate a fetch implementation that resolves after detach rather than aborting synchronously.
          await lateSnapshotGate
        }
        return {
          ok: true,
          status: 200,
          json: async () => snapshotPayload(snapshotCalls),
        } as Response
      }
      if (url.includes("/api/dev/host-state/agent-events")) {
        agentPolls += 1
        if (agentPolls === 1) {
          // Trigger gap resync snapshot.
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, events: [], cursor: 10, gap: true }),
          } as Response
        }
        return new Promise<Response>(() => {})
      }
      throw new Error(`unexpected url ${url}`)
    })

    const onSnapshot = jest.fn()
    const connection = await attachLocalHost(
      {
        targetId: "target-a",
        sessionId: "session-a",
        signal: controller.signal,
        onHostStateSnapshot: onSnapshot,
        onAgentEvent: jest.fn(),
      },
      { ...io, fetch: fetcher as unknown as typeof fetch }
    )

    expect(onSnapshot).toHaveBeenCalledTimes(1)
    expect(readAttachedHost(io)).not.toBeNull()

    await lateSnapshotInFlight
    // Simulate `/detach` while the resync snapshot request is still in flight.
    controller.abort()
    detachLocalHost(io)
    expect(files.has(attachedHostStatePath(home))).toBe(false)

    // Now the late snapshot response arrives.
    releaseLateSnapshot()
    await Promise.allSettled(connection.subscriptions)

    // The snapshot request received the AbortSignal, did NOT rewrite attached-host.json,
    // and did NOT notify the TUI with the stale snapshot.
    expect(snapshotSignals[1]).toBe(controller.signal)
    expect(files.has(attachedHostStatePath(home))).toBe(false)
    expect(readAttachedHost(io)).toBeNull()
    expect(onSnapshot).toHaveBeenCalledTimes(1)
  })
})

describe("attached binding on disk", () => {
  const tempHomes: string[] = []
  afterAll(() => {
    for (const dir of tempHomes) fs.rmSync(dir, { recursive: true, force: true })
  })

  test.each(["detach", "re-attach", "replace-while-pane-attached"] as const)(
    "scopes delivery to the live binding during %s",
    async (change) => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-binding-"))
      tempHomes.push(home)
      const endpointFile = path.join(home, "cli-endpoint.json")
      fs.writeFileSync(
        endpointFile,
        JSON.stringify({ baseUrl: "http://127.0.0.1:47823", devToken: "tok" })
      )
      const controller = new AbortController()
      const envelope = (seq: number) => ({
        schemaVersion: 1,
        eventId: `event-${seq}`,
        sequence: seq,
        sessionId: "session-a",
        runId: "run-1",
        turnId: "turn-1",
        attemptId: "attempt-1",
        hostRef: "host-a",
        runtime: "anthropic-agent-sdk",
        timestamp: "2026-08-14T00:00:00.000Z",
        event: { kind: "text-delta", delta: `msg-${seq}` },
      })
      const state = createEmptyHostStateSession("target-a", "session-a")
      let releaseSecondPoll!: () => void
      const secondPollGate = new Promise<void>((resolve) => {
        releaseSecondPoll = resolve
      })
      let secondPollStarted!: () => void
      const secondPollInFlight = new Promise<void>((resolve) => {
        secondPollStarted = resolve
      })
      let thirdPollStarted!: () => void
      const thirdPollInFlight = new Promise<void>((resolve) => {
        thirdPollStarted = resolve
      })
      let polls = 0
      const fetcher = jest.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/api/dev/health")) {
          return { ok: true, status: 200, json: async () => ({ ok: true }) } as Response
        }
        if (url.endsWith("/api/dev/host-state/status")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, result: writableStatus() }),
          } as Response
        }
        if (url.endsWith("/api/dev/host-state/snapshot")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              result: {
                channel: state.channel,
                hostId: "host-a",
                hostGeneration: 3,
                cutHostSeq: 7,
                revision: state.revision,
                digest: hostStateDigest(state),
                state,
              },
            }),
          } as Response
        }
        if (url.includes("/api/dev/host-state/agent-events")) {
          polls += 1
          if (polls === 2) {
            secondPollStarted()
            await secondPollGate
          }
          if (polls >= 3) {
            thirdPollStarted()
            // Park until the test cancels the attachment, as a real long poll does.
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
                once: true,
              })
            })
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, events: [envelope(polls)], cursor: polls, gap: false }),
          } as Response
        }
        throw new Error(`unexpected url ${url}`)
      })
      const received: string[] = []
      let firstDelivered!: () => void
      const firstEvent = new Promise<void>((resolve) => {
        firstDelivered = resolve
      })
      // Real disk: no injected reader, so the binding check keys on the file.
      const deps = {
        home,
        ...(change === "replace-while-pane-attached" ? { pane: { remember: true } } : {}),
        homedir: home,
        env: { COGNIA_CLI_ENDPOINT_FILE: endpointFile },
        fetch: fetcher as unknown as typeof fetch,
      }
      const connection = await attachLocalHost(
        {
          targetId: "target-a",
          sessionId: "session-a",
          signal: controller.signal,
          onAgentEvent: (event) => {
            received.push(event.eventId)
            if (event.eventId === "event-1") firstDelivered()
          },
        },
        deps
      )
      await Promise.all([firstEvent, secondPollInFlight])

      const file = attachedHostStatePath(home)
      if (change === "detach") {
        detachLocalHost(deps)
      } else {
        // Another `/attach` replaces the record atomically, as every writer does.
        const next = { ...connection.record, attachedAt: connection.record.attachedAt + 1 }
        fs.writeFileSync(`${file}.tmp`, JSON.stringify(next))
        fs.renameSync(`${file}.tmp`, file)
      }
      // The next event arrives well inside the old 500 ms verdict window.
      releaseSecondPoll()
      await thirdPollInFlight
      controller.abort()
      await Promise.allSettled(connection.subscriptions)

      if (change === "replace-while-pane-attached") {
        expect(received).toEqual(["event-1", "event-2"])
        expect(readAttachedHost(deps)).toEqual(connection.record)
        detachLocalHost(deps)
        expect(readAttachedHost(deps)).toBeNull()
        expect(readAttachedHost({ home })?.attachedAt).toBe(connection.record.attachedAt + 1)
      } else {
        expect(received).toEqual(["event-1"])
      }
    }
  )
})

describe("transient host-state files (A04)", () => {
  it("keeps an incognito outbox and attachment in memory, apart from the saved ones", () => {
    const os = jest.requireActual<typeof import("node:os")>("node:os")
    const fs = jest.requireActual<typeof import("node:fs")>("node:fs")
    const path = jest.requireActual<typeof import("node:path")>("node:path")
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-transient-host-"))
    try {
      const saved: AttachedHostStateRecord = {
        accountId: "account-a",
        runtimeTargetId: "target-saved",
        hostId: "host-a",
        hostGeneration: 3,
        sessionId: "session-saved",
        attachedAt: 1,
      }
      fs.writeFileSync(attachedHostStatePath(home), JSON.stringify(saved))
      const deps = createTransientHostStateDeps(home)
      // The saved attachment is not what an incognito session sees.
      expect(readAttachedHost(deps)).toBeNull()
      queueAttachedHostStateAction(
        { ...saved, runtimeTargetId: "target-incognito", sessionId: "session-incognito" },
        {
          kind: "message.enqueue",
          messageId: "message-a",
          text: "INCOGNITO_MARKER",
          attachments: [],
        },
        deps
      )
      expect(readAttachedHostStateOutbox(deps)).toEqual([
        expect.objectContaining({ status: "pending" }),
      ])
      expect(fs.readdirSync(home)).toEqual([path.basename(attachedHostStatePath(home))])
      detachLocalHost(deps)
      expect(readAttachedHost({ home })).toEqual(saved)
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
})

describe("attached outbox reconciliation", () => {
  const record = {
    accountId: "account-a",
    runtimeTargetId: "target-a",
    hostId: "host-a",
    hostGeneration: 3,
    sessionId: "session-a",
    attachedAt: 1,
  }
  function setup() {
    let disk: string | null = null
    const io = {
      home: "/tmp/cognia-queue",
      readFile: () => disk,
      writeFile: (_: string, data: string) => {
        disk = data
      },
    }
    const submit = jest.fn(async ({ actions }: { actions: { actionId: string }[] }) => ({
      results: actions.map(({ actionId }) => ({
        actionId,
        outcome: "applied",
        hostGeneration: 3,
        hostSeq: 1,
      })),
    }))
    const client = { status: async () => writableStatus(), submit } as never
    const queue = (text: string) =>
      queueAttachedHostStateAction(
        record,
        { kind: "message.enqueue", messageId: text, text, attachments: [] },
        io
      )
    return {
      io,
      submit,
      queue,
      flush: (sessionId = record.sessionId) =>
        flushAttachedHostStateOutbox({ record: { ...record, sessionId }, client }, io),
    }
  }
  it("keeps newer writes and sequence numbers across overlapping flushes", async () => {
    const { io, queue, flush, submit } = setup()
    const a = queue("a")
    const first = flush()
    const b = queue("b")
    await Promise.all([first, flush()])
    expect(readAttachedHostStateOutbox(io).map((row) => row.action)).toEqual([a, b])
    expect(submit.mock.calls.flatMap(([{ actions }]) => actions)).toEqual([a, b])
    expect(queue("c").clientSeq).toBe(3)
  })
  it("leaves another session pending on the same Host", async () => {
    const { io, queue, flush, submit } = setup()
    queue("a")
    await flush("session-b")
    expect(submit).not.toHaveBeenCalled()
    expect(readAttachedHostStateOutbox(io)[0].status).toBe("pending")
  })
  it("bounds sent receipts without evicting pending records or reusing sequence numbers", async () => {
    const { io, queue, flush } = setup()
    const first = queue("seed")
    const file = JSON.parse(io.readFile()!)
    file.rows = Array.from({ length: 500 }, (_, i) => ({
      status: "sent",
      action: { ...first, actionId: "sent-" + i, clientSeq: i + 1 },
    }))
    file.nextClientSeq = 501
    io.writeFile("", JSON.stringify(file))
    expect(queue("keep").clientSeq).toBe(501)
    await flush()
    const rows = readAttachedHostStateOutbox(io)
    expect(rows.length).toBeLessThan(500)
    expect(rows.at(-1)?.action.clientSeq).toBe(501)
    expect(queue("next").clientSeq).toBe(502)
  })
})

it.each(["{", "null", ""])(
  "rejects a malformed persisted host and outbox without leaking parser details (%s)",
  (raw) => {
    const deps = { readFile: () => raw }
    expect(() => readAttachedHost(deps)).toThrow("attached_host_record_malformed")
    expect(() => readAttachedHostStateOutbox(deps)).toThrow("attached_host_outbox_malformed")
  }
)
