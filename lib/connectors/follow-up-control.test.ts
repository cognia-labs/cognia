import type { AdapterInstanceRow, OutboundJobRow } from "@/lib/db/connector-types"
import type { ExecutionRun, ExecutionRunBinding } from "@cognia/plugin-contract/types/execution/run"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import {
  FOLLOW_UP_CONTROL_RECOVERY_REASON,
  LarkFollowUpControlDispatchError,
  maybeHandleRunControlFollowUp,
} from "./follow-up-control"

const event = (text: string): NormalizedInboundEvent => ({
  platform: "lark",
  adapterId: "lark-1",
  selfId: "bot-1",
  messageId: "om-click",
  conversationRef: { platform: "lark", adapterId: "lark-1", channelId: "chat-1" },
  conversationKey: "lark:lark-1:chat-1",
  sender: {
    id: "identity-user",
    platform: "lark",
    adapterId: "lark-1",
    remoteUserId: "ou-user",
    displayName: "User",
  },
  channel: { id: "chat-1", kind: "private" },
  segments: [{ type: "text", text }],
  plainText: text,
  mentions: { selfMentioned: false, users: [] },
  timestamp: 500,
  raw: {},
})

const binding = {
  id: "binding-1",
  runId: "run-1",
  adapterId: "lark-1",
  conversationKey: "lark:lark-1:chat-1",
  status: "active",
  deliveryMode: "native",
  platformMessageId: "om-progress",
  presentationState: {
    followUpControl: {
      platformMessageId: "om-progress",
      runId: "run-1",
      revision: 1,
      createdAt: 100,
      expiresAt: 700,
      items: [
        { action: "stop", content: "Stop", localizedContent: "停止" },
        { action: "status", content: "View status", localizedContent: "查看状态" },
      ],
    },
  },
  lastProjectedRevision: 1,
  createdAt: 100,
  updatedAt: 200,
} as ExecutionRunBinding

const run = {
  id: "run-1",
  kind: "agent-turn",
  sourceId: "source-1",
  title: "Agent run",
  status: "running",
  initiator: { platformIdentityId: "identity-user", remoteUserId: "ou-user" },
  currentRevision: 4,
  latestSnapshot: {
    runId: "run-1",
    kind: "agent-turn",
    title: "Agent run",
    status: "running",
    revision: 4,
    startedAt: 1,
    updatedAt: 400,
    progress: { completed: 1, total: 2, trustworthy: true },
    activeSteps: [],
    recentSteps: [],
    pendingSteps: [],
    pendingStepCount: 1,
    elapsedMs: 399,
    artifacts: [],
    allowedActions: ["stop"],
  },
  startedAt: 1,
  updatedAt: 400,
} as ExecutionRun

// Only the two fields the follow-up control path reads; the row has a dozen
// more that this test has no opinion about.
const adapter = {
  id: "lark-1",
  settings: { runOperatorUserIds: ["ou-operator"] },
} as unknown as AdapterInstanceRow

describe("Lark follow-up controls", () => {
  const secondBinding = (): ExecutionRunBinding => ({
    ...binding,
    id: "binding-2",
    runId: "run-2",
    platformMessageId: "om-second",
    updatedAt: 600,
    presentationState: {
      followUpControl: {
        ...(binding.presentationState!.followUpControl as object),
        runId: "run-2",
        platformMessageId: "om-second",
      },
    },
  })

  it("asks for a task choice instead of stopping whichever task updated last", async () => {
    const execute = jest.fn()
    const consume = jest.fn()
    const enqueue = jest.fn()
    expect(
      await maybeHandleRunControlFollowUp(event("Stop"), adapter, {
        now: () => 500,
        listBindings: async () => [binding, secondBinding()],
        getRun: async (id) => ({ ...run, id, title: id }),
        execute,
        consume,
        enqueue,
      })
    ).toBe(true)
    expect(execute).not.toHaveBeenCalled()
    expect(consume).not.toHaveBeenCalled()
    expect(enqueue.mock.calls[0][0].request.segments[0].text).toContain("[run:run-1] Stop")
  })

  it.each(["token", "reply"])("targets the older task using an explicit %s", async (selection) => {
    const execute = jest.fn(async () => ({ accepted: true }))
    const selected =
      selection === "token"
        ? event("[run:run-1] Stop")
        : { ...event("Stop"), replyTo: { messageId: "om-progress", snippet: "" } }
    await maybeHandleRunControlFollowUp(selected, adapter, {
      now: () => 500,
      listBindings: async () => [binding, secondBinding()],
      getRun: async (id) => ({ ...run, id }),
      execute,
      consume: jest.fn(),
      enqueue: jest.fn(),
    })
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "run-1" }),
      expect.anything()
    )
  })

  it("binds QQ stream control to the initiating user and still checks the actor and revision", async () => {
    const inbound = {
      ...event("停止"),
      platform: "qq-official",
      conversationRef: { platform: "qq-official", adapterId: binding.adapterId, scene: "c2c" },
    } as NormalizedInboundEvent
    const stream = {
      ...binding,
      recipientUserId: inbound.sender.remoteUserId,
      platformMessageId: undefined,
      presentationState: { replyStreamKey: run.id },
    }
    const execute = jest.fn(async () => ({ accepted: false, reason: "unauthorized" }))
    const deps = {
      listBindings: async () => [stream],
      getRun: async () => run,
      execute,
      enqueue: jest.fn(),
      consume: jest.fn(),
    }
    expect(
      await maybeHandleRunControlFollowUp(
        { ...inbound, conversationRef: { ...inbound.conversationRef, scene: "group" } },
        adapter,
        deps
      )
    ).toBe(false)
    expect(
      await maybeHandleRunControlFollowUp({ ...inbound, platform: "telegram" }, adapter, deps)
    ).toBe(false)
    expect(
      await maybeHandleRunControlFollowUp(
        { ...inbound, sender: { ...inbound.sender, remoteUserId: "other" } },
        adapter,
        deps
      )
    ).toBe(false)
    expect(
      await maybeHandleRunControlFollowUp(
        { ...inbound, plainText: "stop after lunch" },
        adapter,
        deps
      )
    ).toBe(false)
    expect(execute).not.toHaveBeenCalled()
    expect(await maybeHandleRunControlFollowUp(inbound, adapter, deps)).toBe(true)
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "stop",
        expectedRevision: 4,
        actor: expect.objectContaining({ remoteUserId: "ou-user" }),
      }),
      { operatorIds: ["ou-operator"] }
    )
    expect(deps.consume).not.toHaveBeenCalled()
  })
  it("does not consume a refused control", async () => {
    const consume = jest.fn()
    await maybeHandleRunControlFollowUp(event("Stop"), adapter, {
      now: () => 500,
      listBindings: async () => [binding],
      getRun: async () => run,
      execute: async () => ({ accepted: false, reason: "unauthorized" }),
      consume,
      enqueue: jest.fn(),
    })
    expect(consume).not.toHaveBeenCalled()
  })
  it("authorizes a clicked localized control against the latest run revision", async () => {
    const execute = jest.fn(async () => ({ accepted: true }))
    const consume = jest.fn(async () => undefined)
    const handled = await maybeHandleRunControlFollowUp(event("停止"), adapter, {
      now: () => 500,
      listBindings: async () => [binding],
      getRun: async () => run,
      execute,
      consume,
      enqueue: jest.fn(),
    })

    expect(handled).toBe(true)
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "run-1",
        action: "stop",
        expectedRevision: 4,
        actor: expect.objectContaining({ remoteUserId: "ou-user" }),
      }),
      { operatorIds: ["ou-operator"] }
    )
    expect(consume).toHaveBeenCalledWith(binding, 500)
  })

  it("renders status without invoking a state-changing control", async () => {
    const enqueue = jest.fn(async () => undefined as unknown as OutboundJobRow)
    const execute = jest.fn()
    const handled = await maybeHandleRunControlFollowUp(event("View status"), adapter, {
      now: () => 500,
      listBindings: async () => [binding],
      getRun: async () => run,
      execute,
      consume: jest.fn(async () => undefined),
      enqueue,
    })

    expect(handled).toBe(true)
    expect(execute).not.toHaveBeenCalled()
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationKey: "lark:lark-1:chat-1",
        // ADR-0239: a notice into its own conversation.
        authorization: { kind: "system-notice", inboundConversationKey: "lark:lark-1:chat-1" },
        request: expect.objectContaining({
          segments: [
            expect.objectContaining({ type: "text", text: expect.stringContaining("running") }),
          ],
        }),
      })
    )
  })

  it("accepts controls in a managed thread with the same actor authorization", async () => {
    const execute = jest.fn(async () => ({ accepted: true }))
    const threadKey = "lark:lark-1:chat-1:om-root"
    const handled = await maybeHandleRunControlFollowUp(
      {
        ...event("停止"),
        channel: { id: "chat-1", kind: "thread" },
        channelData: { larkManagedThread: true },
        conversationKey: threadKey,
      },
      adapter,
      {
        now: () => 500,
        listBindings: async () => [{ ...binding, conversationKey: threadKey }],
        getRun: async () => run,
        execute,
        consume: jest.fn(async () => undefined),
        enqueue: jest.fn(),
      }
    )
    expect(handled).toBe(true)
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "run-1",
        action: "stop",
        actor: expect.objectContaining({ remoteUserId: "ou-user" }),
      }),
      { operatorIds: ["ou-operator"] }
    )
  })

  it("ignores expired registrations and unmanaged topic messages", async () => {
    const deps = {
      now: () => 800,
      listBindings: jest.fn(async () => [binding]),
      getRun: jest.fn(async () => run),
      execute: jest.fn(),
      consume: jest.fn(async () => undefined),
      enqueue: jest.fn(),
    }
    await expect(maybeHandleRunControlFollowUp(event("Stop"), adapter, deps)).resolves.toBe(false)
    await expect(
      maybeHandleRunControlFollowUp(
        { ...event("Stop"), channel: { id: "chat-1", kind: "thread" } },
        adapter,
        { ...deps, now: () => 500 }
      )
    ).resolves.toBe(false)
  })

  it("marks a matched control failure so the bus never routes its label as an AI prompt", async () => {
    await expect(
      maybeHandleRunControlFollowUp(event("Stop"), adapter, {
        now: () => 500,
        listBindings: async () => [binding],
        getRun: async () => run,
        execute: jest.fn(async () => ({ accepted: true })),
        consume: async () => {
          throw new Error("storage unavailable")
        },
        enqueue: jest.fn(),
      })
    ).rejects.toBeInstanceOf(LarkFollowUpControlDispatchError)
  })

  it("names the recovery reason the bus stores, spelled as existing job rows hold it", () => {
    expect(FOLLOW_UP_CONTROL_RECOVERY_REASON).toBe("lark_follow_up_control_failed")
    expect(new LarkFollowUpControlDispatchError(new Error("x")).recoveryReason).toBe(
      FOLLOW_UP_CONTROL_RECOVERY_REASON
    )
  })
})

describe("run control is not a one-platform feature", () => {
  // Everything below the old `event.platform !== "lark"` gate was already
  // platform-neutral: bindings are read by conversationKey, the match is
  // against the durable registration, and authorization goes through the
  // shared execution-control gate. The gate meant eleven of twelve platforms
  // had no way to stop a delegated run from the thread showing it.
  const onPlatform = (platform: string, text: string): NormalizedInboundEvent => ({
    ...event(text),
    platform: platform as NormalizedInboundEvent["platform"],
  })

  it.each(["telegram", "discord", "matrix", "wecom", "onebot"])(
    "accepts a typed control on %s",
    async (platform) => {
      const execute = jest.fn(async () => ({ accepted: true }))
      const handled = await maybeHandleRunControlFollowUp(onPlatform(platform, "Stop"), adapter, {
        now: () => 500,
        listBindings: async () => [binding],
        getRun: async () => run,
        execute,
        consume: jest.fn(async () => undefined),
        enqueue: jest.fn(),
      })

      expect(handled).toBe(true)
      expect(execute).toHaveBeenCalledWith(
        expect.objectContaining({ runId: "run-1", action: "stop" }),
        { operatorIds: ["ou-operator"] }
      )
    }
  )

  it("still ignores group messages on every platform", async () => {
    // A bare "stop" is a plausible thing to say in a group for reasons that
    // have nothing to do with a run, and the match is by exact label. Groups
    // keep the card buttons, which carry an explicit action id.
    const execute = jest.fn(async () => ({ accepted: true }))
    const handled = await maybeHandleRunControlFollowUp(
      { ...onPlatform("discord", "Stop"), channel: { id: "chat-1", kind: "group" } },
      adapter,
      {
        now: () => 500,
        listBindings: async () => [binding],
        getRun: async () => run,
        execute,
        consume: jest.fn(async () => undefined),
        enqueue: jest.fn(),
      }
    )
    expect(handled).toBe(false)
    expect(execute).not.toHaveBeenCalled()
  })
})

describe("steering through the follow-up lane", () => {
  const steerBinding = {
    ...binding,
    presentationState: {
      followUpControl: {
        platformMessageId: "om-progress",
        runId: "run-1",
        revision: 1,
        createdAt: 100,
        expiresAt: 700,
        items: [
          { action: "stop", content: "Stop", localizedContent: "停止" },
          { action: "status", content: "View status", localizedContent: "查看状态" },
          { action: "steer", content: "steer:", localizedContent: "调整：", match: "prefix" },
        ],
      },
    },
  } as ExecutionRunBinding

  const steerableRun = {
    ...run,
    latestSnapshot: { ...run.latestSnapshot!, allowedActions: ["stop", "steer"] },
  } as ExecutionRun

  it("carries the correction on the command and leaves the registration alive", async () => {
    const execute = jest.fn(async () => ({ accepted: true }))
    const consume = jest.fn(async () => undefined)

    const handled = await maybeHandleRunControlFollowUp(
      event("steer: prefer the smaller diff"),
      adapter,
      {
        now: () => 500,
        listBindings: async () => [steerBinding],
        getRun: async () => steerableRun,
        execute,
        consume,
        enqueue: jest.fn(),
      }
    )

    expect(handled).toBe(true)
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ action: "steer", steerMessage: "prefer the smaller diff" }),
      { operatorIds: ["ou-operator"] }
    )
    // A button is one-shot; steering is not. Consuming the registration would
    // silently make the second correction of a long run do nothing.
    expect(consume).not.toHaveBeenCalled()
  })

  it("hands a degraded steer back to the inbound pipeline instead of answering it", async () => {
    // The run kind CAN steer, it just could not right now — the user's text is
    // intact. Returning false lets the ordinary pipeline queue it as a turn, so
    // a correction is never dropped and never sent twice.
    const enqueue = jest.fn(async () => undefined as unknown as OutboundJobRow)
    const handled = await maybeHandleRunControlFollowUp(event("steer: change course"), adapter, {
      now: () => 500,
      listBindings: async () => [steerBinding],
      getRun: async () => steerableRun,
      execute: jest.fn(async () => ({ accepted: false, reason: "steer_degraded" })),
      consume: jest.fn(async () => undefined),
      enqueue,
    })

    expect(handled).toBe(false)
    expect(enqueue).not.toHaveBeenCalled()
  })

  it("still answers a genuine refusal rather than replaying it as a turn", async () => {
    const enqueue = jest.fn(async () => undefined as unknown as OutboundJobRow)
    const handled = await maybeHandleRunControlFollowUp(event("steer: change course"), adapter, {
      now: () => 500,
      listBindings: async () => [steerBinding],
      getRun: async () => steerableRun,
      execute: jest.fn(async () => ({ accepted: false, reason: "forbidden" })),
      consume: jest.fn(async () => undefined),
      enqueue,
    })

    expect(handled).toBe(true)
    expect(enqueue).toHaveBeenCalled()
  })

  it("blocks steer follow-up verbs when allowSteer is false while keeping stop and status operable (F1)", async () => {
    const execute = jest.fn(async () => ({ accepted: true }))
    const enqueue = jest.fn(async () => undefined as unknown as OutboundJobRow)

    await expect(
      maybeHandleRunControlFollowUp(event("steer: sneak into active run"), adapter, {
        now: () => 500,
        listBindings: async () => [steerBinding],
        getRun: async () => steerableRun,
        execute,
        consume: jest.fn(async () => undefined),
        enqueue,
        allowSteer: false,
      })
    ).resolves.toBe(false)
    expect(execute).not.toHaveBeenCalled()

    await expect(
      maybeHandleRunControlFollowUp(event("Stop"), adapter, {
        now: () => 500,
        listBindings: async () => [steerBinding],
        getRun: async () => steerableRun,
        execute,
        consume: jest.fn(async () => undefined),
        enqueue,
        allowSteer: false,
      })
    ).resolves.toBe(true)
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "run-1", action: "stop" }),
      expect.anything()
    )
  })

  it("A02: accepts text Stop command against a degraded fallback run binding", async () => {
    const execute = jest.fn(async () => ({ accepted: true }))
    const enqueue = jest.fn(async () => undefined as unknown as OutboundJobRow)
    const degradedBinding = { ...steerBinding, status: "degraded" as const }
    await expect(
      maybeHandleRunControlFollowUp(event("Stop"), adapter, {
        now: () => 500,
        listBindings: async () => [degradedBinding],
        getRun: async () => steerableRun,
        execute,
        consume: jest.fn(async () => undefined),
        enqueue,
      })
    ).resolves.toBe(true)
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "run-1", action: "stop" }),
      expect.anything()
    )
  })
})
