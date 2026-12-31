import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import type { ExecutionRun } from "@cognia/plugin-contract/types/execution/run"

import { handleHandoffCommand, type HandoffCommandDeps } from "./handoff"

// The default brief deliverer's collaborators, for the ADR-0239 test below.
const mockEnqueueGoverned = jest.fn(async () => ({ id: "job-1" }))
jest.mock("@/lib/connectors/delivery-gateway", () => ({
  enqueueGoverned: (...args: unknown[]) => mockEnqueueGoverned(...(args as [])),
}))
jest.mock("@/lib/execution/delegation-handoff", () => ({
  renderHandoffBrief: () => "brief",
}))
jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({
    executionRunBindings: {
      where: () => ({
        equals: () => ({
          toArray: async () => [
            {
              runId: "execution:delegation:d1",
              deliveryTarget: {
                conversationRef: { platform: "lark", adapterId: "lark-1", channelId: "chat-1" },
              },
            },
          ],
        }),
      }),
    },
  }),
}))

const event = (): NormalizedInboundEvent =>
  ({
    platform: "lark",
    adapterId: "lark-1",
    selfId: "bot-1",
    messageId: "om-1",
    conversationRef: { platform: "lark", adapterId: "lark-1", channelId: "chat-1" },
    conversationKey: "lark:lark-1:chat-1",
    sender: {
      id: "identity-user",
      platform: "lark",
      adapterId: "lark-1",
      remoteUserId: "ou-user",
      displayName: "Dana",
    },
    channel: { id: "chat-1", kind: "private" },
    segments: [],
    plainText: "",
    mentions: { selfMentioned: false, users: [] },
    timestamp: 1,
    raw: {},
  }) as NormalizedInboundEvent

const delegation = (over: Partial<ExecutionRun> = {}): ExecutionRun =>
  ({
    id: "execution:delegation:d1",
    kind: "delegation",
    sourceId: "d1",
    title: "Migrate billing",
    status: "running",
    currentRevision: 4,
    startedAt: 1,
    updatedAt: 2,
    ...over,
  }) as ExecutionRun

function deps(over: Partial<HandoffCommandDeps> = {}): HandoffCommandDeps {
  return {
    listBindings: async () => [{ runId: "execution:delegation:d1", adapterId: "lark-1" }],
    getRun: async () => delegation(),
    listPendingInterrupts: async () => [],
    handOff: jest.fn(async () => ({ handedOff: true, interruptId: "i-1" })),
    execute: jest.fn(async () => ({ accepted: true })),
    operatorIds: [],
    ...over,
  }
}

describe("/handoff", () => {
  it("hands the running delegation to whoever typed it when given no name", async () => {
    const reply = jest.fn(async () => undefined)
    const handOff = jest.fn(async () => ({ handedOff: true, interruptId: "i-1" }))

    await handleHandoffCommand({ event: event(), arg: "", reply, deps: deps({ handOff }) })

    expect(handOff).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "execution:delegation:d1",
        assignee: expect.objectContaining({ kind: "human", id: "ou-user", label: "Dana" }),
      })
    )
    expect(reply).toHaveBeenCalledWith(expect.stringContaining("Dana"), "applied", undefined)
  })

  it("delivers the brief as a notice answering the command, in its chat (ADR-0239)", async () => {
    const handOff = jest.fn(
      async (input: {
        deliverBrief: (brief: {
          conversationKey: string
          adapterId: string
          brief: { runId: string }
          idempotencyKey: string
        }) => Promise<void>
      }) => {
        await input.deliverBrief({
          conversationKey: "lark:lark-1:chat-1",
          adapterId: "lark-1",
          brief: { runId: "execution:delegation:d1" },
          idempotencyKey: "brief-1",
        })
        return { handedOff: true, interruptId: "i-1" }
      }
    )
    await handleHandoffCommand({
      event: event(),
      arg: "",
      reply: jest.fn(async () => undefined),
      deps: deps({ handOff: handOff as unknown as HandoffCommandDeps["handOff"] }),
    })
    expect(mockEnqueueGoverned).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationKey: "lark:lark-1:chat-1",
        authorization: { kind: "system-notice", inboundConversationKey: "lark:lark-1:chat-1" },
      })
    )
  })

  it("D12-04: rejects unresolved free-text assignee and binds verified @mention identity", async () => {
    const handOff = jest.fn(async () => ({ handedOff: true, interruptId: "i-1" }))
    const reply = jest.fn(async () => undefined)
    await handleHandoffCommand({
      event: event(),
      arg: "Sam",
      reply,
      deps: deps({ handOff }),
    })
    expect(handOff).not.toHaveBeenCalled()
    expect(reply).toHaveBeenCalledWith(
      expect.stringContaining("Sam"),
      "denied",
      expect.objectContaining({ reason: "assignee_not_resolved" })
    )

    const mentionedEvent: NormalizedInboundEvent = {
      ...event(),
      mentions: {
        selfMentioned: false,
        users: ["ou-sam"],
      },
    }
    await handleHandoffCommand({
      event: mentionedEvent,
      arg: "@Sam",
      reply,
      deps: deps({ handOff }),
    })
    expect(handOff).toHaveBeenCalledWith(
      expect.objectContaining({ assignee: { kind: "human", id: "ou-sam", label: "Sam" } })
    )
  })

  it("says so when nothing in this chat is delegated", async () => {
    const reply = jest.fn(async () => undefined)
    await handleHandoffCommand({
      event: event(),
      arg: "",
      reply,
      deps: deps({ getRun: async () => delegation({ status: "completed" }) }),
    })

    expect(reply).toHaveBeenCalledWith(expect.stringContaining("No delegated task"), "unknown")
  })

  it("only ever reaches a run bound to this conversation", async () => {
    // The binding is what makes a run belong to this thread, and it is the
    // same lookup the callback guard uses — so `/handoff` cannot reach a run
    // the caller could not already control from here.
    const reply = jest.fn(async () => undefined)
    const handOff = jest.fn()
    await handleHandoffCommand({
      event: event(),
      arg: "",
      reply,
      deps: deps({ listBindings: async () => [], handOff: handOff as never }),
    })

    expect(handOff).not.toHaveBeenCalled()
    expect(reply).toHaveBeenCalledWith(expect.stringContaining("No delegated task"), "unknown")
  })

  it("refuses to hand off twice", async () => {
    const reply = jest.fn(async () => undefined)
    const handOff = jest.fn()
    await handleHandoffCommand({
      event: event(),
      arg: "Sam",
      reply,
      deps: deps({
        listPendingInterrupts: async () => [{ id: "i-1", type: "human_handoff", createdAt: 1 }],
        handOff: handOff as never,
      }),
    })

    expect(handOff).not.toHaveBeenCalled()
    expect(reply).toHaveBeenCalledWith(expect.stringContaining("already handed off"), "unknown")
  })

  it("hands back through the same control gate every other verb uses", async () => {
    const execute = jest.fn(async () => ({ accepted: true }))
    const reply = jest.fn(async () => undefined)

    await handleHandoffCommand({
      event: event(),
      arg: "back start with the tests",
      reply,
      deps: deps({
        listPendingInterrupts: async () => [{ id: "i-1", type: "human_handoff", createdAt: 1 }],
        execute: execute as never,
      }),
    })

    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "execution:delegation:d1",
        action: "resume",
        interruptId: "i-1",
        expectedRevision: 4,
        steerMessage: "start with the tests",
      }),
      { operatorIds: [] }
    )
    expect(reply).toHaveBeenCalledWith(expect.stringContaining("Handed back"), "applied", undefined)
  })

  it("reports a refused handback rather than claiming it landed", async () => {
    const reply = jest.fn(async () => undefined)
    await handleHandoffCommand({
      event: event(),
      arg: "back",
      reply,
      deps: deps({
        listPendingInterrupts: async () => [{ id: "i-1", type: "human_handoff", createdAt: 1 }],
        execute: (async () => ({ accepted: false, reason: "forbidden" })) as never,
      }),
    })

    expect(reply).toHaveBeenCalledWith(expect.stringContaining("not accepted"), "denied", {
      reason: "forbidden",
    })
  })

  it("refuses a handback on a task nobody holds", async () => {
    const reply = jest.fn(async () => undefined)
    const execute = jest.fn()
    await handleHandoffCommand({
      event: event(),
      arg: "back",
      reply,
      deps: deps({ execute: execute as never }),
    })

    expect(execute).not.toHaveBeenCalled()
    expect(reply).toHaveBeenCalledWith(expect.stringContaining("not handed off"), "unknown")
  })

  it("surfaces denied status when handoff is held because active children could not stop (O3)", async () => {
    const reply = jest.fn(async () => undefined)
    const handOff = jest.fn(async () => ({
      handedOff: false,
      reason: "child_stop_failed" as const,
      blockedChildIds: ["execution:job:child-1"],
    }))
    await handleHandoffCommand({
      event: event(),
      arg: "",
      reply,
      deps: deps({ handOff }),
    })

    expect(reply).toHaveBeenCalledWith(
      expect.stringContaining("Could not stop active child tasks"),
      "denied",
      { reason: "child_stop_failed", blockedChildIds: ["execution:job:child-1"] }
    )
  })

  describe("which delegation is meant (H01)", () => {
    const one = delegation({
      id: "execution:delegation:one",
      title: "Migrate billing",
      initiator: { remoteUserId: "ou-user" },
    })
    const two = delegation({
      id: "execution:delegation:two",
      title: "Rewrite docs",
      initiator: { remoteUserId: "ou-other" },
    })
    const three = delegation({
      id: "execution:delegation:three",
      title: "Clean up",
      initiator: { remoteUserId: "ou-user" },
    })
    const runs = new Map([one, two, three].map((run) => [run.id, run]))
    const several = (over: Partial<HandoffCommandDeps> = {}, ids = [...runs.keys()]) =>
      deps({
        // Newest first: the one the command must not pick for being newest.
        listBindings: async () =>
          ids.map((runId) => ({ runId, platformMessageId: `card:${runId}` })).reverse(),
        getRun: async (runId) => runs.get(runId),
        ...over,
      })
    const run = async (
      arg: string,
      over: Partial<HandoffCommandDeps>,
      quoted?: string,
      ids?: string[]
    ) => {
      const reply = jest.fn(async (..._args: unknown[]) => undefined)
      const handOff = jest.fn(async (_input: { runId: string }) => ({
        handedOff: true,
        interruptId: "i-1",
      }))
      const used = several({ handOff: handOff as never, ...over }, ids)
      await handleHandoffCommand({
        event: {
          ...event(),
          ...(quoted ? { replyTo: { messageId: quoted, snippet: "" } } : {}),
        },
        arg,
        reply,
        deps: used,
      })
      return { reply, handedOff: handOff.mock.calls.map(([input]) => input.runId) }
    }

    it("takes the quoted card's task, not the newest one", async () => {
      expect((await run("", {}, "card:execution:delegation:one")).handedOff).toEqual([one.id])
      expect((await run("run:three", {})).handedOff).toEqual([three.id])
    })

    it("asks when several fit, offering only what the sender may hand over", async () => {
      const { reply, handedOff } = await run("", {})
      expect(handedOff).toEqual([])
      expect(reply).toHaveBeenCalledWith(
        expect.stringContaining("/handoff run:execution:delegation:one"),
        "unknown",
        expect.objectContaining({
          reason: "ambiguous_candidate",
          candidateRunIds: [three.id, one.id],
        })
      )
      expect(String(reply.mock.calls[0][0])).not.toContain("Rewrite docs")
    })

    it("refuses somebody else's task, and lets an operator hand it over", async () => {
      const refused = await run("run:two", {})
      expect(refused.handedOff).toEqual([])
      expect(refused.reply).toHaveBeenCalledWith(expect.any(String), "denied", {
        reason: "forbidden",
      })
      expect((await run("run:two", { operatorIds: ["ou-user"] })).handedOff).toEqual([two.id])
    })

    it("does not swap an ended or unknown task for another one", async () => {
      const ended = { ...one, status: "completed" as const }
      const old = await run(
        "",
        { getRun: async (id) => (id === one.id ? ended : runs.get(id)) },
        "card:execution:delegation:one"
      )
      expect(old.handedOff).toEqual([])
      expect(old.reply).toHaveBeenCalledWith(expect.any(String), "unknown", {
        reason: "delegation_ended",
      })
      expect((await run("run:nowhere", {})).reply).toHaveBeenCalledWith(
        expect.stringContaining("nowhere"),
        "unknown",
        { reason: "run_not_found" }
      )
    })

    it("reads a quote of the message that opened the thread as no choice at all", async () => {
      const first = { ...three, status: "completed" as const }
      const { handedOff } = await run(
        "",
        {
          listBindings: async () => [
            { runId: one.id, sourceMessageId: "om-later" },
            { runId: three.id, sourceMessageId: "om-root" },
          ],
          getRun: async (id) => (id === three.id ? first : runs.get(id)),
        },
        "om-root"
      )
      expect(handedOff).toEqual([one.id])
    })

    it("hands over the delegation a quoted child run works for", async () => {
      const child = {
        ...delegation({ id: "execution:agent-turn:c", parentRunId: one.id }),
        kind: "agent-turn" as const,
      }
      const { handedOff } = await run(
        "",
        {
          listBindings: async () => [
            { runId: child.id, platformMessageId: "card:child" },
            { runId: three.id, platformMessageId: "card:three" },
          ],
          getRun: async (id) => (id === child.id ? child : runs.get(id)),
        },
        "card:child"
      )
      expect(handedOff).toEqual([one.id])
    })

    it("hands back the task the sender holds, though others are handed over too", async () => {
      const execute = jest.fn(async (_command: { runId: string; steerMessage?: string }) => ({
        accepted: true,
      }))
      const listPendingInterrupts = async (runId: string) => [
        {
          id: `i:${runId}`,
          type: "human_handoff",
          subject: { assigneeId: runId === two.id ? "ou-user" : "ou-sam" },
        },
      ]
      await run("back all done", { execute: execute as never, listPendingInterrupts })
      expect(execute.mock.calls[0][0]).toMatchObject({
        runId: two.id,
        interruptId: `i:${two.id}`,
        steerMessage: "all done",
      })
      await run("back run:three", { execute: execute as never, listPendingInterrupts })
      expect(execute.mock.calls[1][0]).toMatchObject({ runId: three.id })
      expect(execute.mock.calls[1][0].steerMessage).toBeUndefined()
    })
  })

  it("says who holds the task and that the brief did not arrive, as two facts (H01)", async () => {
    const reply = jest.fn(async () => undefined)
    await handleHandoffCommand({
      event: event(),
      arg: "",
      reply,
      deps: deps({
        handOff: jest.fn(async () => ({
          handedOff: true,
          interruptId: "i-1",
          briefDelivered: false,
        })),
      }),
    })
    expect(reply).toHaveBeenCalledWith(
      expect.stringMatching(/Dana[\s\S]*没能发到会话/),
      "applied",
      {
        briefDelivered: false,
      }
    )
  })

  it("says which subtasks did not go on after a hand-back (H02)", async () => {
    const reply = jest.fn(async () => undefined)
    await handleHandoffCommand({
      event: event(),
      arg: "back",
      reply,
      deps: deps({
        listPendingInterrupts: async () => [{ id: "i-1", type: "human_handoff" }],
        execute: jest.fn(async () => ({ accepted: true, haltedRunIds: ["t-1", "t-2"] })),
      }),
    })
    expect(reply).toHaveBeenCalledWith(expect.stringContaining("2 个子任务没有继续"), "applied", {
      haltedRunIds: ["t-1", "t-2"],
    })
  })
})
