/**
 * @jest-environment jsdom
 */

import type { SendOptions } from "@cognia/agent-config-types"
import type { UIMessage } from "ai"
import type { ContextRef } from "@/lib/chat/mentions/types"
import type { PromptPreambleSummary } from "@/lib/chat/prompt-preamble"

type WebSearchContext = SendOptions["webSearchContext"]

interface SliceLike {
  status?: string
  steerQueue: Array<{
    queuedAtPerfMs?: number
    id: string
    text: string
    blocks?: unknown[]
    attachmentManifest?: import("@/lib/chat/attachments/dispatch").AttachmentManifestEntry[]
    webSearchContext?: WebSearchContext
    replyTo?: { messageId: string; preview: string }
    citations?: ContextRef[]
    promptPreamble?: PromptPreambleSummary
    targetMemberIds?: string[]
    ephemeralSkillIds?: string[]
    origin?: "person" | "derived"
    derivedSource?: import("@/lib/execution/steer-queue").DerivedSteerSource
    dedupeKey?: string
    automatedTurn?: import("@cognia/agent-config-types/automated-turn").AutomatedTurnProducer
    intent?: "steer" | "queue"
    fallback?: "runtime" | "attachments" | "notStarted" | "fusion"
  }>
  messages?: UIMessage[]
  activeBranchByGroup?: Record<string, string>
}

const state = {
  activeSessionId: null as string | null,
  status: "idle",
  sessions: {} as Record<string, SliceLike>,
  openSessionIds: [] as string[],
  paneIdsBySession: {} as Record<string, string[]>,
  backgroundHolds: {} as Record<string, string[]>,
  lastSendBySession: {} as Record<
    string,
    { content: string; options: SendOptions; attemptIndex: number }
  >,
  setLastSend: jest.fn(
    (id: string, entry: { content: string; options: SendOptions; attemptIndex: number }) => {
      state.lastSendBySession[id] = entry
    }
  ),
  clearSteerQueue: jest.fn((id: string) => {
    if (state.sessions[id]) state.sessions[id].steerQueue = []
  }),
  replaceSessionMessages: jest.fn((id: string, messages: UIMessage[]) => {
    if (state.sessions[id]) state.sessions[id].messages = messages
  }),
  updateSteerEntry: jest.fn((id: string, entryId: string, text: string) => {
    const entry = state.sessions[id]?.steerQueue.find((e) => e.id === entryId)
    if (entry) entry.text = text
  }),
  removeSteerEntry: jest.fn((id: string, entryId: string) => {
    const slice = state.sessions[id]
    if (slice) slice.steerQueue = slice.steerQueue.filter((e) => e.id !== entryId)
  }),
  enqueueSteer: jest.fn((id: string, entry: SliceLike["steerQueue"][number]) => {
    const { insertSteerEntry } = jest.requireActual<typeof import("@/lib/execution/steer-queue")>(
      "@/lib/execution/steer-queue"
    )
    const slice = (state.sessions[id] ??= { steerQueue: [] })
    slice.steerQueue = insertSteerEntry(slice.steerQueue, entry)
  }),
}

jest.mock("@/stores/chat", () => ({
  useChatStore: { getState: () => state },
}))

const mockTrackEvent = jest.fn()
jest.mock("@/lib/telemetry/events/track-event", () => ({
  trackEvent: (...args: unknown[]) => mockTrackEvent(...args),
}))

/** Let a lazily imported reporter run. */
const flushReports = () => new Promise((resolve) => setTimeout(resolve, 0))

const mockPersistMessages = jest.fn(() => Promise.resolve())
jest.mock("@/lib/db/messages", () => ({
  persistMessages: (...args: unknown[]) => mockPersistMessages(...(args as [])),
}))

import {
  appendSteerMessage,
  commitPendingSteerEdit,
  discardPendingSteer,
  editPendingSteer,
  holdSteerMessage,
  isHeldInBackgroundOnly,
  isSessionOpen,
  liveSessionIds,
  installChatSessionSteerLane,
  markPendingSteersFailed,
  mergeSteerWebSearchIntoLastSend,
  maybeDrainSteer,
  recordLocalPersonSteer,
  recordSteerOutcome,
  promoteAcceptedSteers,
  putBackPendingSteers,
  queueDerivedSteer,
  sessionExternalLane,
  sessionStatusOf,
  setSessionExternalLane,
  setSteerMessageState,
  settleHeldSteers,
  steerArmed,
} from "./steer-runtime"
import { __resetSteerForTesting, registerHeldSteerSettler, steerRun } from "@/lib/execution/steer"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { STEER_PREFIX, steerMetaOf, type SteerState } from "@/lib/chat/steer"
import { COMPOSER_APPEND_EVENT, type ComposerAppendDetail } from "@/lib/chat/composer-append"
import {
  composeTurnText,
  promptPreambleOfParts,
  stripPromptPreamble,
} from "@/lib/chat/prompt-preamble"

/** A user message carrying steer metadata, as `send`'s optimistic append makes. */
function steerMessage(entryId: string, stateValue: SteerState, text = entryId): UIMessage {
  return {
    id: `m-${entryId}`,
    role: "user",
    parts: [{ type: "text", text }],
    metadata: { steer: { entryId, state: stateValue } },
  } as UIMessage
}

/** First text part of a message, or undefined when it has none. */
function textOf(message: UIMessage | undefined): string | undefined {
  return (message?.parts.find((p) => p.type === "text") as { text?: string } | undefined)?.text
}

/** Read back the rendered state of every steer message in a session. */
function statesOf(sessionId: string): Array<SteerState | null> {
  return (state.sessions[sessionId]?.messages ?? []).map(
    (m) => steerMetaOf(m.metadata)?.state ?? null
  )
}

beforeEach(() => {
  state.activeSessionId = null
  state.status = "idle"
  state.sessions = {}
  state.openSessionIds = []
  state.paneIdsBySession = {}
  state.lastSendBySession = {}
  state.setLastSend.mockClear()
  state.clearSteerQueue.mockClear()
  state.replaceSessionMessages.mockClear()
  state.updateSteerEntry.mockClear()
  state.removeSteerEntry.mockClear()
  mockPersistMessages.mockClear()
  mockTrackEvent.mockClear()
  steerArmed.clear()
  setSessionExternalLane("s1", null)
  setSessionExternalLane("s2", null)
})

describe("steer web-search context", () => {
  const first = {
    provider: "tavily",
    results: [
      { title: "A", url: "https://a.example", content: "first", score: 0.9 },
      { title: "B", url: "https://b.example", content: "second", score: 0.8 },
    ],
  } satisfies NonNullable<WebSearchContext>
  const second = {
    provider: "brave",
    results: [
      { title: "A duplicate", url: "https://a.example", content: "duplicate", score: 0.7 },
      { title: "C", url: "https://c.example", content: "third", score: 0.6 },
    ],
  } satisfies NonNullable<WebSearchContext>

  it("attaches a live-accepted follow-up to the running turn snapshot", () => {
    state.lastSendBySession.s1 = {
      content: "original",
      options: { webSearchContext: first },
      attemptIndex: 0,
    }

    mergeSteerWebSearchIntoLastSend("s1", second)

    expect(state.setLastSend).toHaveBeenCalledWith(
      "s1",
      expect.objectContaining({
        options: {
          webSearchContext: {
            provider: "tavily",
            results: [first.results[0], first.results[1], second.results[1]],
          },
        },
      })
    )
  })

  it("does not create a turn snapshot when the session has no running send", () => {
    mergeSteerWebSearchIntoLastSend("missing", first)
    expect(state.setLastSend).not.toHaveBeenCalled()
  })
})

describe("appendSteerMessage", () => {
  it("writes the optimistic bubble to Dexie, not just the store", async () => {
    // A steer that never leaves `queued` never reaches `patchSteerMessages`
    // either, so a store-only append meant a follow-up typed mid-turn and
    // killed by a restart vanished — the exact case the feature promises to
    // keep and mark "Not delivered".
    state.sessions["s1"] = { steerQueue: [], messages: [] }
    appendSteerMessage("s1", steerMessage("e1", "queued", "and add tests"))

    expect(statesOf("s1")).toEqual(["queued"])
    expect(mockPersistMessages).toHaveBeenCalledWith("s1", [
      expect.objectContaining({ id: "m-e1" }),
    ])
  })

  it("appends after the existing transcript rather than replacing it", () => {
    state.sessions["s1"] = {
      steerQueue: [],
      messages: [{ id: "m0", role: "user", parts: [{ type: "text", text: "first" }] } as UIMessage],
    }
    appendSteerMessage("s1", steerMessage("e1", "queued"))
    expect(state.sessions["s1"].messages?.map((m) => m.id)).toEqual(["m0", "m-e1"])
  })
})

describe("sessionExternalLane", () => {
  it("is per session, so a background pane does not read the focused pane's lane", () => {
    // `useAgentRuntimeStore` is one global "what my next turn will use"
    // selection; in split view that is whichever pane has focus, not the
    // session the follow-up was typed into.
    setSessionExternalLane("s1", "codex-1")
    expect(sessionExternalLane("s1")).toBe("codex-1")
    expect(sessionExternalLane("s2")).toBeNull()
  })

  it("clears when the turn settles, so the next turn is not steered as external", () => {
    state.sessions["s1"] = { steerQueue: [], messages: [] }
    setSessionExternalLane("s1", "codex-1")
    maybeDrainSteer("s1", jest.fn())
    expect(sessionExternalLane("s1")).toBeNull()
  })

  it("clears when the run fails, since the lane died with it", () => {
    state.sessions["s1"] = { steerQueue: [], messages: [] }
    setSessionExternalLane("s1", "codex-1")
    markPendingSteersFailed("s1", "boom")
    expect(sessionExternalLane("s1")).toBeNull()
  })
})

describe("sessionStatusOf", () => {
  it("prefers the session's own slice status", () => {
    state.sessions["s1"] = { status: "streaming", steerQueue: [] }
    expect(sessionStatusOf("s1")).toBe("streaming")
  })

  it("falls back to the active mirror for the focused session", () => {
    state.activeSessionId = "s1"
    state.status = "awaiting_approval"
    expect(sessionStatusOf("s1")).toBe("awaiting_approval")
  })

  it("reports idle for unknown background sessions", () => {
    expect(sessionStatusOf("ghost")).toBe("idle")
  })
})

describe("isSessionOpen", () => {
  it("keeps an embedded pane reachable without adding a navigation tab", () => {
    state.paneIdsBySession.embedded = ["pane"]
    expect(isSessionOpen("embedded")).toBe(true)
    expect(state.openSessionIds).toEqual([])
    delete state.paneIdsBySession.embedded
    expect(isSessionOpen("embedded")).toBe(false)
  })
  it("is true only for sessions with a visible pane", () => {
    state.openSessionIds = ["s1"]
    expect(isSessionOpen("s1")).toBe(true)
    expect(isSessionOpen("s2")).toBe(false)
  })
  it("treats a background hold as open, and as held-only without a surface", () => {
    state.backgroundHolds = { thread: ["coordinator"] }
    expect(isSessionOpen("thread")).toBe(true)
    expect(isHeldInBackgroundOnly("thread")).toBe(true)
    state.paneIdsBySession.thread = ["pane"]
    expect(isHeldInBackgroundOnly("thread")).toBe(false)
    delete state.paneIdsBySession.thread
    state.backgroundHolds = {}
    expect(isSessionOpen("thread")).toBe(false)
    expect(isHeldInBackgroundOnly("thread")).toBe(false)
  })
})

describe("liveSessionIds", () => {
  it("unions tabs, panes and holds", () => {
    expect(
      [
        ...liveSessionIds({
          openSessionIds: ["a"],
          paneIdsBySession: { b: ["p"] },
          backgroundHolds: { c: ["h"], a: ["h"] },
        }),
      ].sort()
    ).toEqual(["a", "b", "c"])
  })
})

describe("setSteerMessageState", () => {
  it("moves only the addressed entry and persists the change", () => {
    state.sessions["s1"] = {
      steerQueue: [],
      messages: [steerMessage("a", "queued"), steerMessage("b", "queued")],
    }
    setSteerMessageState("s1", "a", "accepted")
    expect(statesOf("s1")).toEqual(["accepted", "queued"])
    // The delivery state is the only record separating "the model saw this"
    // from "shown optimistically and never arrived", so it must reach disk.
    expect(mockPersistMessages).toHaveBeenCalledTimes(1)
  })

  it("records a reason when one is given", () => {
    state.sessions["s1"] = { steerQueue: [], messages: [steerMessage("a", "queued")] }
    setSteerMessageState("s1", "a", "failed", "stream closed")
    const meta = steerMetaOf(state.sessions["s1"].messages?.[0].metadata)
    expect(meta?.reason).toBe("stream closed")
  })

  it("does not rewrite or persist when the state already matches", () => {
    state.sessions["s1"] = { steerQueue: [], messages: [steerMessage("a", "accepted")] }
    setSteerMessageState("s1", "a", "accepted")
    expect(state.replaceSessionMessages).not.toHaveBeenCalled()
    expect(mockPersistMessages).not.toHaveBeenCalled()
  })

  it("leaves messages without steer metadata untouched", () => {
    const plain = { id: "p", role: "user", parts: [] } as unknown as UIMessage
    state.sessions["s1"] = { steerQueue: [], messages: [plain] }
    setSteerMessageState("s1", "a", "applied")
    expect(state.replaceSessionMessages).not.toHaveBeenCalled()
  })

  it("no-ops on a session with no messages", () => {
    setSteerMessageState("ghost", "a", "applied")
    expect(state.replaceSessionMessages).not.toHaveBeenCalled()
  })
})

describe("promoteAcceptedSteers", () => {
  it("promotes accepted to applied and leaves queued waiting", () => {
    state.sessions["s1"] = {
      steerQueue: [],
      messages: [steerMessage("a", "accepted"), steerMessage("b", "queued")],
    }
    promoteAcceptedSteers("s1")
    // `queued` was never handed to the sidecar, so the settled turn did not
    // carry it — it must keep waiting rather than claim delivery.
    expect(statesOf("s1")).toEqual(["applied", "queued"])
  })
})

describe("markPendingSteersFailed", () => {
  it("fails both queued and accepted, leaving terminal states alone", () => {
    state.sessions["s1"] = {
      steerQueue: [],
      messages: [
        steerMessage("a", "queued"),
        steerMessage("b", "accepted"),
        steerMessage("c", "applied"),
      ],
    }
    markPendingSteersFailed("s1", "boom")
    expect(statesOf("s1")).toEqual(["failed", "failed", "applied"])
  })
})

describe("steers a run holds (F06)", () => {
  afterEach(() => __resetSteerForTesting())

  function heldMessage(entryId: string, receiptIds: string[]): UIMessage {
    return {
      ...steerMessage(entryId, "queued"),
      metadata: { steer: { entryId, state: "queued", heldReceiptIds: receiptIds } },
    } as UIMessage
  }

  it("holds a bubble queued with its receipts, keeping no local copy", () => {
    state.sessions["s1"] = { steerQueue: [], messages: [steerMessage("a", "queued")] }
    holdSteerMessage("s1", "a", ["r1", "r2"])
    expect(steerMetaOf(state.sessions["s1"].messages?.[0]?.metadata)).toEqual({
      entryId: "a",
      state: "queued",
      heldReceiptIds: ["r1", "r2"],
    })
    expect(state.sessions["s1"].steerQueue).toEqual([])
    expect(mockPersistMessages).toHaveBeenCalled()
  })

  it("records what the live lane did with a person's follow-up", () => {
    state.sessions["s1"] = {
      steerQueue: [],
      messages: [
        steerMessage("a", "queued"),
        steerMessage("b", "queued"),
        steerMessage("c", "queued"),
      ],
    }
    expect(recordSteerOutcome("s1", "a", { status: "delivered", receiptIds: [] })).toBe(true)
    // A Squad that only holds it never reads as accepted (F06).
    expect(recordSteerOutcome("s1", "b", { status: "queued", receiptIds: ["r1"] })).toBe(true)
    expect(recordSteerOutcome("s1", "c", { status: "degraded", reason: "store_failed" })).toBe(
      false
    )
    expect(recordSteerOutcome("s1", "c", { status: "queued", receiptIds: [] })).toBe(false)
    const metas = (state.sessions["s1"].messages ?? []).map((m) => steerMetaOf(m.metadata))
    expect(metas).toEqual([
      { entryId: "a", state: "accepted" },
      { entryId: "b", state: "queued", heldReceiptIds: ["r1"] },
      { entryId: "c", state: "queued" },
    ])
    expect(state.sessions["s1"].steerQueue).toEqual([])
  })

  it("settles a held bubble with its run when the turn ends", async () => {
    const settler = jest.fn(async (ids: readonly string[]) =>
      ids.includes("taken") ? ("applied" as const) : ("withdrawn" as const)
    )
    registerHeldSteerSettler(settler)
    state.sessions["s1"] = {
      steerQueue: [],
      messages: [
        heldMessage("a", ["taken"]),
        heldMessage("b", ["never"]),
        steerMessage("c", "queued"),
      ],
    }
    await settleHeldSteers("s1")
    // The plain queued one belongs to the session queue's drain, not the run.
    expect(statesOf("s1")).toEqual(["applied", "failed", "queued"])
    expect(settler.mock.calls).toEqual([[["taken"]], [["never"]]])
  })

  it("leaves a held bubble as it is when no settler can answer", async () => {
    state.sessions["s1"] = { steerQueue: [], messages: [heldMessage("a", ["r1"])] }
    await settleHeldSteers("s1")
    expect(statesOf("s1")).toEqual(["queued"])
  })

  it("settles held bubbles instead of failing them blind when the run ends", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    registerHeldSteerSettler(async () => {
      await gate
      return "applied"
    })
    state.sessions["s1"] = {
      steerQueue: [],
      messages: [heldMessage("a", ["taken"]), steerMessage("b", "queued")],
    }
    markPendingSteersFailed("s1", "boom")
    // The teammate may already have taken the held one; only the run knows.
    expect(statesOf("s1")).toEqual(["queued", "failed"])
    release()
    await gate
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(statesOf("s1")).toEqual(["applied", "failed"])
  })

  it("settles held bubbles when a turn settles and promotes the accepted ones", async () => {
    registerHeldSteerSettler(async () => "withdrawn")
    state.sessions["s1"] = {
      steerQueue: [],
      messages: [steerMessage("a", "accepted"), heldMessage("b", ["never"])],
    }
    promoteAcceptedSteers("s1")
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(statesOf("s1")).toEqual(["applied", "failed"])
  })
})

describe("editPendingSteer", () => {
  it("rewrites the queue entry and the bubble together", () => {
    state.sessions["s1"] = {
      steerQueue: [{ id: "a", text: "old" }],
      messages: [steerMessage("a", "queued", "old")],
    }
    editPendingSteer("s1", "a", "new")
    expect(state.updateSteerEntry).toHaveBeenCalledWith("s1", "a", "new")
    expect(textOf(state.sessions["s1"].messages?.[0])).toBe("new")
    expect(mockPersistMessages).toHaveBeenCalled()
  })

  it("puts the original context envelope back in front of the edited text", () => {
    // The edit draft is the typed text alone, because the bubble strips the
    // envelope. Writing the draft over the whole first part would silently drop
    // every reference the follow-up was sent with — from the bubble AND from the
    // replay the queue entry drives. The envelope is reused verbatim: it is the
    // snapshot the user approved when they sent it.
    const { text, preamble } = composeTurnText(
      "typed words",
      [{ kind: "references", text: "SECRET SNAPSHOT" }],
      { nonce: "abcdef0123" }
    )
    state.sessions["s1"] = {
      steerQueue: [{ id: "a", text }],
      messages: [steerMessage("a", "queued", text)],
    }
    editPendingSteer("s1", "a", "edited words")

    const expected = `${preamble}\n\nedited words`
    expect(state.updateSteerEntry).toHaveBeenCalledWith("s1", "a", expected)
    expect(state.sessions["s1"].steerQueue[0].text).toBe(expected)
    const bubble = state.sessions["s1"].messages?.[0]
    expect(textOf(bubble)).toBe(expected)
    expect(promptPreambleOfParts(bubble?.parts)).toBe(preamble)
    expect(stripPromptPreamble(textOf(bubble) ?? "")).toBe("edited words")
    expect(textOf(bubble)).not.toContain("typed words")
  })

  it("adds a text part when the message carried only attachments", () => {
    const blocksOnly = {
      id: "m-a",
      role: "user",
      parts: [],
      metadata: { steer: { entryId: "a", state: "queued" } },
    } as unknown as UIMessage
    state.sessions["s1"] = { steerQueue: [{ id: "a", text: "" }], messages: [blocksOnly] }
    editPendingSteer("s1", "a", "describe it")
    expect(textOf(state.sessions["s1"].messages?.[0])).toBe("describe it")
  })

  it("still updates the queue when the session has no loaded messages", () => {
    state.sessions["s1"] = { steerQueue: [{ id: "a", text: "old" }] }
    editPendingSteer("s1", "a", "new")
    expect(state.updateSteerEntry).toHaveBeenCalledWith("s1", "a", "new")
    expect(state.replaceSessionMessages).not.toHaveBeenCalled()
  })
})

describe("commitPendingSteerEdit", () => {
  it("leaves a follow-up a drain already took untouched", () => {
    // The editor opened while it was queued; the drain won the race.
    state.sessions["s1"] = { steerQueue: [], messages: [steerMessage("a", "applied", "sent")] }
    expect(commitPendingSteerEdit("s1", "a", "rewritten")).toBe("stale")
    expect(editPendingSteer("s1", "a", "rewritten")).toBe(false)
    expect(commitPendingSteerEdit("s1", "a", "")).toBe("stale")
    expect(textOf(state.sessions["s1"].messages?.[0])).toBe("sent")
    expect(state.replaceSessionMessages).not.toHaveBeenCalled()
    expect(state.removeSteerEntry).not.toHaveBeenCalled()
  })

  it("keeps an attachment-only follow-up when its words are cleared", () => {
    state.sessions["s1"] = {
      steerQueue: [
        {
          id: "a",
          text: "caption",
          blocks: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: "" } },
          ],
        },
      ],
      messages: [steerMessage("a", "queued", "caption")],
    }
    expect(commitPendingSteerEdit("s1", "a", "   ")).toBe("edited")
    expect(state.sessions["s1"].steerQueue).toHaveLength(1)
    expect(state.sessions["s1"].steerQueue[0].text).toBe("")
    expect(state.sessions["s1"].messages).toHaveLength(1)
  })

  it("drops a text-only follow-up when its words are cleared", () => {
    state.sessions["s1"] = {
      steerQueue: [{ id: "a", text: "words" }],
      messages: [steerMessage("a", "queued", "words")],
    }
    expect(commitPendingSteerEdit("s1", "a", "")).toBe("discarded")
    expect(state.sessions["s1"].steerQueue).toEqual([])
    expect(state.sessions["s1"].messages).toEqual([])
  })

  it("trims and applies an ordinary edit", () => {
    state.sessions["s1"] = {
      steerQueue: [{ id: "a", text: "old" }],
      messages: [steerMessage("a", "queued", "old")],
    }
    expect(commitPendingSteerEdit("s1", "a", "  new  ")).toBe("edited")
    expect(state.sessions["s1"].steerQueue[0].text).toBe("new")
  })
})

describe("putBackPendingSteers", () => {
  it("puts a bubble-less follow-up's envelope back with the chips it holds (C06)", async () => {
    const turn = composeTurnText("and this", [
      { kind: "references", text: "Referenced context: the earlier answer" },
    ])
    const summary = { sections: ["references"], references: [] } as PromptPreambleSummary
    const entity = { kind: "entity", id: "message:s0#m1", label: "Earlier answer" } as ContextRef
    const doc = { kind: "doc", id: "doc:google:d1", label: "Spec" } as ContextRef
    state.sessions["s1"] = { steerQueue: [], messages: [] }
    const seen: ComposerAppendDetail[] = []
    const claim = (event: Event) => {
      const detail = (event as CustomEvent<ComposerAppendDetail>).detail
      detail.claimed = true
      seen.push(detail)
    }
    window.addEventListener(COMPOSER_APPEND_EVENT, claim)
    try {
      await expect(
        putBackPendingSteers("s1", ["a"], [
          { id: "a", text: turn.text, citations: [entity, doc], promptPreamble: summary },
        ] as never)
        // Without a bubble there is nothing to queue it with again.
      ).resolves.toEqual({ count: 1 })
    } finally {
      window.removeEventListener(COMPOSER_APPEND_EVENT, claim)
    }
    expect(seen).toHaveLength(1)
    expect(seen[0]?.text).toBe("and this")
    expect(seen[0]?.carried).toEqual([{ preamble: turn.preamble, summary, citations: [entity] }])
    expect(seen[0]?.citations).toEqual([doc])
    // G04: how the queued follow-up's references left the queue.
    await flushReports()
    expect(mockTrackEvent).toHaveBeenCalledWith("chat.reference.queue_settled", {
      outcome: "put_back",
      referenceCount: 2,
    })
  })
})

describe("queueing put-back follow-ups again", () => {
  const entries = [
    { id: "a", text: "first", intent: "queue" },
    { id: "b", text: "second", intent: "queue" },
  ]

  /** Put both back into a composer that answers `takeBack`, or into one that cannot. */
  async function putBack(takeBack?: () => Promise<boolean>) {
    state.sessions["s1"] = {
      steerQueue: [],
      messages: [
        { id: "m0", role: "assistant", parts: [] } as unknown as UIMessage,
        steerMessage("a", "queued", "first"),
        steerMessage("b", "queued", "second"),
      ],
    }
    const claim = (event: Event) => {
      const detail = (event as CustomEvent<ComposerAppendDetail>).detail
      detail.claimed = true
      if (takeBack) detail.onTakeBack?.(takeBack)
    }
    window.addEventListener(COMPOSER_APPEND_EVENT, claim)
    try {
      return await putBackPendingSteers("s1", ["a", "b"], entries as never)
    } finally {
      window.removeEventListener(COMPOSER_APPEND_EVENT, claim)
    }
  }

  it("queues each one as it was, in the same order, under a new row", async () => {
    const { count, requeue } = await putBack(async () => true)
    expect(count).toBe(2)
    expect(state.sessions["s1"].messages?.map((m) => m.id)).toEqual(["m0"])

    await expect(requeue?.()).resolves.toBe(true)

    expect(state.sessions["s1"].steerQueue).toEqual(entries)
    const messages = state.sessions["s1"].messages ?? []
    expect(messages.map(textOf)).toEqual([undefined, "first", "second"])
    expect(statesOf("s1")).toEqual([null, "queued", "queued"])
    // The old rows were deleted, and a deleted row's id must not come back.
    expect(messages.map((m) => m.id)).not.toContain("m-a")
    expect(messages.map((m) => m.id)).not.toContain("m-b")
    expect(mockPersistMessages).toHaveBeenLastCalledWith("s1", messages)
  })

  it("queues nothing when the composer no longer holds what came back", async () => {
    const { requeue } = await putBack(async () => false)
    await expect(requeue?.()).resolves.toBe(false)
    expect(state.sessions["s1"].steerQueue).toEqual([])
    expect(state.sessions["s1"].messages?.map((m) => m.id)).toEqual(["m0"])
  })

  it("does not offer it for a composer that cannot give the material back", async () => {
    await expect(putBack()).resolves.toEqual({ count: 2 })
  })
})

// G04: whether a queued follow-up's references reached the model.
describe("queued references leaving the queue", () => {
  const cited = [{ kind: "entity", id: "memory:m1", label: "m1" }] as ContextRef[]

  it("reports them delivered when the drained turn is accepted", async () => {
    state.sessions["s1"] = { steerQueue: [{ id: "a", text: "next", citations: cited }] }
    maybeDrainSteer(
      "s1",
      jest.fn(() => Promise.resolve(true))
    )
    await flushReports()
    expect(mockTrackEvent).toHaveBeenCalledWith("chat.reference.queue_settled", {
      outcome: "delivered",
      referenceCount: 1,
    })
  })

  it("reports them failed when the drained turn is refused", async () => {
    state.sessions["s1"] = { steerQueue: [{ id: "a", text: "next", citations: cited }] }
    maybeDrainSteer(
      "s1",
      jest.fn(() => Promise.resolve(false))
    )
    await flushReports()
    await flushReports()
    expect(mockTrackEvent).toHaveBeenCalledWith("chat.reference.queue_settled", {
      outcome: "failed",
      referenceCount: 1,
    })
  })

  it("reports nothing for a follow-up that carried no references", async () => {
    state.sessions["s1"] = { steerQueue: [{ id: "a", text: "next" }] }
    maybeDrainSteer(
      "s1",
      jest.fn(() => Promise.resolve(true))
    )
    await flushReports()
    expect(mockTrackEvent).not.toHaveBeenCalled()
  })
})

describe("a follow-up on an edited question", () => {
  const version = (id: string, index: number): UIMessage => ({
    id,
    role: "user",
    parts: [],
    metadata: { branchGroupId: "e", branchIndex: index },
  })
  const ownerOf = (entryId: string) => {
    const row = state.sessions["s1"].messages?.find(
      (message) => (message.metadata as { steer?: { entryId: string } }).steer?.entryId === entryId
    )
    return (row?.metadata as { branchOwnerId?: string }).branchOwnerId
  }

  it("hangs off the version on screen, and moves with the reader until it is sent", () => {
    state.sessions["s1"] = {
      steerQueue: [{ id: "a", text: "and then?" }],
      messages: [version("q0", 0), version("q1", 1)],
      activeBranchByGroup: { e: "q1" },
    }
    appendSteerMessage("s1", steerMessage("a", "queued"))
    expect(ownerOf("a")).toBe("q1")

    state.sessions["s1"].activeBranchByGroup = { e: "q0" }
    maybeDrainSteer(
      "s1",
      jest.fn(() => Promise.resolve(true))
    )
    expect(ownerOf("a")).toBe("q0")
  })
})

describe("discardPendingSteer", () => {
  it("drops the queue entry and its bubble", () => {
    state.sessions["s1"] = {
      steerQueue: [{ id: "a", text: "drop me" }],
      messages: [steerMessage("a", "queued"), steerMessage("b", "queued")],
    }
    discardPendingSteer("s1", "a")
    expect(state.removeSteerEntry).toHaveBeenCalledWith("s1", "a")
    expect(state.sessions["s1"].messages?.map((m) => m.id)).toEqual(["m-b"])
  })

  it("does not rewrite the transcript when no bubble matched", () => {
    state.sessions["s1"] = { steerQueue: [], messages: [steerMessage("b", "queued")] }
    discardPendingSteer("s1", "a")
    expect(state.replaceSessionMessages).not.toHaveBeenCalled()
  })
})

describe("maybeDrainSteer", () => {
  it("preserves host admission only when every drained entry was admitted by the UI", () => {
    state.sessions.s1 = { steerQueue: [{ id: "local", text: "next" }] }
    recordLocalPersonSteer("s1", "local", LOCAL_PERSON_RUN)
    const replay = jest.fn()
    maybeDrainSteer("s1", replay)
    expect(replay.mock.calls[0][3]?.localAuthorization).toBe(LOCAL_PERSON_RUN)

    state.sessions.s1 = { steerQueue: [{ id: "local", text: "reused" }] }
    maybeDrainSteer("s1", replay)
    expect(replay.mock.calls[1][3]?.localAuthorization).toBeUndefined()

    state.sessions.s1 = {
      steerQueue: [
        { id: "host", text: "person" },
        { id: "auto", text: "automation" },
      ],
    }
    recordLocalPersonSteer("s1", "host", LOCAL_PERSON_RUN)
    maybeDrainSteer("s1", replay)
    // One entry per turn: the admitted one carries its proof, the next one,
    // never admitted here, carries none.
    expect(replay.mock.calls[2][3]?.localAuthorization).toBe(LOCAL_PERSON_RUN)
    maybeDrainSteer("s1", replay)
    expect(replay.mock.calls[3][3]?.localAuthorization).toBeUndefined()
  })

  it("no-ops on an empty queue but always disarms", () => {
    steerArmed.add("s1")
    const replay = jest.fn()
    maybeDrainSteer("s1", replay)
    expect(replay).not.toHaveBeenCalled()
    expect(steerArmed.has("s1")).toBe(false)
    expect(state.clearSteerQueue).not.toHaveBeenCalled()
  })

  it("promotes accepted steers even when there is nothing queued to drain", () => {
    state.sessions["s1"] = { steerQueue: [], messages: [steerMessage("a", "accepted")] }
    maybeDrainSteer("s1", jest.fn())
    expect(statesOf("s1")).toEqual(["applied"])
  })

  it("replays one person's entry per boundary, never merging them (audit F05)", () => {
    state.sessions["s1"] = {
      steerQueue: [
        { id: "a", text: "first" },
        { id: "b", text: "second" },
      ],
    }
    const replay = jest.fn()
    maybeDrainSteer("s1", replay)
    expect(replay).toHaveBeenCalledTimes(1)
    expect(replay.mock.calls[0][0]).toBe(`${STEER_PREFIX}first`)
    expect(state.sessions.s1.steerQueue.map((entry) => entry.id)).toEqual(["b"])

    maybeDrainSteer("s1", replay)
    expect(replay.mock.calls[1][0]).toBe(`${STEER_PREFIX}second`)
    expect(state.sessions.s1.steerQueue).toEqual([])
  })

  it("replays a queued message in the person's words and a fallen-back steer framed", () => {
    state.sessions["s1"] = {
      steerQueue: [
        { id: "q", text: "next task", intent: "queue" },
        { id: "s", text: "use the other API", intent: "steer", fallback: "runtime" },
      ],
    }
    const replay = jest.fn()
    maybeDrainSteer("s1", replay)
    maybeDrainSteer("s1", replay)
    expect(replay.mock.calls.map((call) => call[0])).toEqual([
      "next task",
      `${STEER_PREFIX}use the other API`,
    ])
  })

  it("moves the drained bubble to the end, behind the entries still waiting", () => {
    const answer = {
      id: "reply",
      role: "assistant",
      parts: [{ type: "text", text: "done" }],
    } as UIMessage
    state.sessions["s1"] = {
      steerQueue: [
        { id: "a", text: "first", intent: "queue" },
        { id: "b", text: "second", intent: "queue" },
      ],
      messages: [
        steerMessage("a", "queued", "first"),
        steerMessage("b", "queued", "second"),
        answer,
      ],
    }
    mockPersistMessages.mockClear()
    maybeDrainSteer("s1", jest.fn())
    const messages = state.sessions.s1.messages ?? []
    // The replay answers the last user message: it must be the drained one.
    expect(messages.map((message) => steerMetaOf(message.metadata)?.entryId ?? message.id)).toEqual(
      ["b", "reply", "a"]
    )
    const moved = messages[2]!
    expect(moved.id).not.toBe("m-a")
    expect(mockPersistMessages).toHaveBeenCalledWith(
      "s1",
      expect.any(Array),
      expect.objectContaining({ deleteIds: ["m-a"] })
    )
  })

  it("replays each entry's own reply target with its own turn", () => {
    const replyTo = { messageId: "m1", preview: "p" }
    state.sessions["s1"] = {
      steerQueue: [
        { id: "a", text: "first" },
        { id: "b", text: "second", replyTo },
        { id: "c", text: "third", replyTo: { messageId: "m2", preview: "q" } },
      ],
    }
    const replay = jest.fn()
    maybeDrainSteer("s1", replay)
    maybeDrainSteer("s1", replay)
    maybeDrainSteer("s1", replay)
    expect(replay.mock.calls.map((call) => call[2])).toEqual([
      undefined,
      replyTo,
      { messageId: "m2", preview: "q" },
    ])
  })

  it("replays the merged search context for every drained follow-up", () => {
    const first = {
      provider: "tavily",
      results: [{ title: "A", url: "https://a.example", content: "first", score: 0.9 }],
    } satisfies NonNullable<WebSearchContext>
    const second = {
      provider: "brave",
      results: [
        { title: "A duplicate", url: "https://a.example", content: "duplicate", score: 0.7 },
        { title: "B", url: "https://b.example", content: "second", score: 0.8 },
      ],
    } satisfies NonNullable<WebSearchContext>
    state.sessions.s1 = {
      steerQueue: [
        { id: "a", text: "first", webSearchContext: first },
        { id: "b", text: "second", webSearchContext: second },
      ],
    }
    const replay = jest.fn()

    maybeDrainSteer("s1", replay)
    maybeDrainSteer("s1", replay)

    // Each follow-up's turn carries the sources found for it.
    expect(replay.mock.calls.map((call) => call[1])).toEqual([first, second])
  })

  it("replays each entry's own citations and preamble summary", () => {
    const citationA: ContextRef = { kind: "entity", id: "session:sa", label: "Sprint planning" }
    const citationB: ContextRef = { kind: "file", id: "file:src/x.ts", label: "x.ts" }
    state.sessions["s1"] = {
      steerQueue: [
        {
          id: "a",
          text: "first",
          citations: [citationA],
          promptPreamble: {
            sections: ["references"],
            references: [{ kind: "entity", entityKind: "session", title: "Sprint planning" }],
          },
        },
        {
          id: "b",
          text: "second",
          citations: [citationB],
          promptPreamble: {
            sections: ["references", "reviewReceipts"],
            references: [{ kind: "entity", entityKind: "message", title: "m1" }],
          },
        },
      ],
    }
    const replay = jest.fn()

    maybeDrainSteer("s1", replay)
    maybeDrainSteer("s1", replay)

    expect(replay.mock.calls[0][3]).toEqual({
      citations: [citationA],
      promptPreamble: {
        sections: ["references"],
        references: [{ kind: "entity", entityKind: "session", title: "Sprint planning" }],
      },
    })
    expect(replay.mock.calls[1][3]).toEqual({
      citations: [citationB],
      promptPreamble: {
        sections: ["references", "reviewReceipts"],
        references: [{ kind: "entity", entityKind: "message", title: "m1" }],
      },
    })
  })

  it("replays each follow-up to the room members it was addressed to", () => {
    // A team room follow-up picked for one member drains as its own turn; a
    // replay without the pick reaches nobody in a `mention_only` room.
    state.sessions["s1"] = {
      steerQueue: [
        { id: "a", text: "first", targetMemberIds: ["m-reviewer"] },
        { id: "b", text: "second" },
      ],
    }
    const replay = jest.fn()

    maybeDrainSteer("s1", replay)
    maybeDrainSteer("s1", replay)

    expect(replay.mock.calls[0][3]).toEqual({ targetMemberIds: ["m-reviewer"] })
    expect(replay.mock.calls[1][3]).toBeUndefined()
  })

  it("forwards only the current follow-up's skill picks through a room drain", () => {
    state.sessions["s1"] = {
      steerQueue: [
        { id: "a", text: "first", ephemeralSkillIds: ["check-release"] },
        { id: "b", text: "second", ephemeralSkillIds: ["review"] },
        { id: "c", text: "third" },
      ],
    }
    const replay = jest.fn()
    maybeDrainSteer("s1", replay)
    maybeDrainSteer("s1", replay)
    maybeDrainSteer("s1", replay)
    expect(replay.mock.calls.map((call) => call[3])).toEqual([
      { ephemeralSkillIds: ["check-release"] },
      { ephemeralSkillIds: ["review"] },
      undefined,
    ])
  })

  it("passes no references when no queued entry cited anything", () => {
    state.sessions["s1"] = { steerQueue: [{ id: "a", text: "first" }] }
    const replay = jest.fn()
    maybeDrainSteer("s1", replay)
    expect(replay.mock.calls[0][3]).toBeUndefined()
  })

  it("marks the drained entries applied before dispatching the replay", () => {
    const seenAtReplay: Array<SteerState | null> = []
    state.sessions["s1"] = {
      steerQueue: [{ id: "a", text: "first" }],
      messages: [steerMessage("a", "queued", "first")],
    }
    maybeDrainSteer("s1", () => {
      // `replay` runs synchronously into `send`, which persists the transcript;
      // flipping after would race that write.
      seenAtReplay.push(...statesOf("s1"))
    })
    expect(seenAtReplay).toEqual(["applied"])
  })
})

it.each([false, true])("settles a room steer only after admission (%s)", async (accepted) => {
  state.sessions["s1"] = {
    steerQueue: [{ id: "a", text: "follow-up" }],
    messages: [steerMessage("a", "queued")],
  }
  let resolve!: (accepted: boolean) => void
  const admission = new Promise<boolean>((done) => {
    resolve = done
  })
  maybeDrainSteer("s1", () => admission, true)
  expect(statesOf("s1")).toEqual(["queued"])
  resolve(accepted)
  await Promise.resolve()
  expect(statesOf("s1")).toEqual([accepted ? "applied" : "failed"])
})

it.each([
  ["rejects", () => Promise.reject(new Error("concurrent_stream_cap_reached"))],
  ["declines", () => Promise.resolve(false)],
])("turns a direct replay the send path %s back into failed bubbles", async (_label, replay) => {
  state.sessions["s1"] = {
    steerQueue: [{ id: "a", text: "follow-up" }],
    messages: [steerMessage("a", "queued")],
  }
  maybeDrainSteer("s1", replay)
  // Flipped before dispatch so the replay's transcript write sees it...
  expect(statesOf("s1")).toEqual(["applied"])
  await Promise.resolve()
  await Promise.resolve()
  // ...and given back once the replay is refused: the queue is gone, so the
  // bubble's Put back is the only way left to deliver it.
  expect(statesOf("s1")).toEqual(["failed"])
})

it("keeps a direct replay the send path accepted applied", async () => {
  state.sessions["s1"] = {
    steerQueue: [{ id: "a", text: "follow-up" }],
    messages: [steerMessage("a", "queued")],
  }
  maybeDrainSteer("s1", () => Promise.resolve(true))
  await Promise.resolve()
  await Promise.resolve()
  expect(statesOf("s1")).toEqual(["applied"])
})

it("keeps a rejected room steer recoverable without an unhandled rejection", async () => {
  state.sessions["s1"] = {
    steerQueue: [{ id: "a", text: "follow-up" }],
    messages: [steerMessage("a", "queued")],
  }
  maybeDrainSteer(
    "s1",
    async () => {
      throw new Error("broker down")
    },
    true
  )
  await Promise.resolve()
  expect(statesOf("s1")).toEqual(["failed"])
})

it("drains full text attachments with aligned provenance and strips raw originals", () => {
  const attachment = { type: "text", text: "[Attachment source] document content" }
  const original = new Blob(["source"])
  const descriptor = {
    filename: "report.txt",
    mediaType: "text/plain",
    kind: "document" as const,
    original,
  }
  state.sessions["s1"] = {
    steerQueue: [
      { id: "a", text: "use this", blocks: [attachment], attachmentManifest: [descriptor] },
      {
        id: "b",
        text: "also inspect this image",
        blocks: [
          { type: "image", source: { type: "base64", media_type: "image/png", data: "image" } },
        ],
      },
    ],
    messages: [],
  }
  const replay = jest.fn()
  maybeDrainSteer("s1", replay)
  maybeDrainSteer("s1", replay)
  // Each follow-up is its own turn and carries its own files.
  const [payload, , , references] = replay.mock.calls[0]
  expect(payload[0]).toEqual(attachment)
  expect(payload[1].text).toContain("use this")
  expect(references.attachmentManifest).toEqual([
    { filename: "report.txt", mediaType: "text/plain", kind: "document" },
  ])
  const [imagePayload, , , imageReferences] = replay.mock.calls[1]
  expect(imagePayload[0]).toMatchObject({ type: "image" })
  expect(imagePayload[1].text).toContain("also inspect this image")
  expect(imageReferences).toBeUndefined()
})

describe("people first (ADR-0252 §5)", () => {
  afterEach(() => __resetSteerForTesting())

  it("drains each person's follow-up on its own boundary, ahead of the derived ones", () => {
    state.sessions["s1"] = {
      steerQueue: [
        { id: "p1", text: "use the staging db" },
        { id: "d1", text: "CI failed on lint", origin: "derived", derivedSource: "ci" },
        { id: "p2", text: "and skip the docs" },
      ],
    }
    const replay = jest.fn()
    maybeDrainSteer("s1", replay)
    const payload = replay.mock.calls[0][0] as string
    expect(payload).toContain("use the staging db")
    expect(payload).not.toContain("and skip the docs")
    expect(payload).not.toContain("CI failed")
    // A person's turn is not an automation's.
    expect(replay.mock.calls[0][3]?.automatedTurn).toBeUndefined()
    expect(state.sessions.s1.steerQueue.map((entry) => entry.id)).toEqual(["d1", "p2"])

    maybeDrainSteer("s1", replay)
    expect(replay.mock.calls[1][0]).toContain("and skip the docs")
    expect(replay.mock.calls[1][0]).not.toContain("CI failed")
    expect(state.sessions.s1.steerQueue.map((entry) => entry.id)).toEqual(["d1"])
  })

  it("drains the derived entries as one brief stamped with their producer", () => {
    state.sessions["s1"] = {
      steerQueue: [
        {
          id: "d1",
          text: "CI failed on lint",
          origin: "derived",
          derivedSource: "ci",
          automatedTurn: "issue-wakeup",
        },
        { id: "d2", text: "review asked for tests", origin: "derived", derivedSource: "review" },
      ],
    }
    const replay = jest.fn()
    maybeDrainSteer("s1", replay)
    expect(replay).toHaveBeenCalledTimes(1)
    const payload = replay.mock.calls[0][0] as string
    expect(payload).toContain("[CI] CI failed on lint")
    expect(payload).toContain("[Review] review asked for tests")
    expect(payload).not.toContain("By the way (steering)")
    expect(replay.mock.calls[0][3]).toMatchObject({ automatedTurn: "issue-wakeup" })
    expect(replay.mock.calls[0][2]).toBeUndefined()
    expect(state.sessions.s1.steerQueue).toEqual([])
  })

  it("queues a derived input behind the people, as an automated row", () => {
    state.sessions["s1"] = { steerQueue: [{ id: "p1", text: "person" }], messages: [] }
    const entryId = queueDerivedSteer("s1", {
      text: "Wakeup: comment on MERC-7",
      source: "wakeup",
      producer: "issue-wakeup",
    })
    expect(state.sessions.s1.steerQueue.map((entry) => entry.id)).toEqual(["p1", entryId])
    const row = state.sessions.s1.messages!.at(-1)!
    expect(row.metadata).toMatchObject({
      steer: { entryId, state: "queued" },
      automatedTurn: { producer: "issue-wakeup" },
    })
    expect(mockPersistMessages).toHaveBeenCalled()
  })

  it("replaces an older derived input with the same key, bubble and entry", () => {
    state.sessions["s1"] = { steerQueue: [], messages: [] }
    const first = queueDerivedSteer("s1", {
      text: "review v1",
      source: "review",
      producer: "background-result",
      dedupeKey: "pr-7",
    })
    const second = queueDerivedSteer("s1", {
      text: "review v2",
      source: "review",
      producer: "background-result",
      dedupeKey: "pr-7",
    })
    expect(state.sessions.s1.steerQueue.map((entry) => entry.id)).toEqual([second])
    expect(
      state.sessions.s1.messages!.map((message) => steerMetaOf(message.metadata)?.entryId)
    ).toEqual([second])
    expect(first).not.toBe(second)
  })

  it("registers the chat lane: a derived input to a busy open conversation waits for its boundary", async () => {
    const uninstall = installChatSessionSteerLane()
    state.openSessionIds = ["s1"]
    state.sessions["s1"] = { status: "streaming", steerQueue: [], messages: [] }
    const outcome = await steerRun({
      target: { sessionId: "s1" },
      origin: "derived",
      content: "Wakeup: comment on MERC-7",
      derived: { source: "wakeup", producer: "issue-wakeup" },
    })
    expect(outcome).toMatchObject({ status: "queued" })
    expect(state.sessions.s1.steerQueue).toHaveLength(1)

    // Idle: there is no turn to join, and the caller keeps its fallback.
    state.sessions["s1"].status = "idle"
    await expect(
      steerRun({
        target: { sessionId: "s1" },
        origin: "derived",
        content: "again",
        derived: { source: "wakeup", producer: "issue-wakeup" },
      })
    ).resolves.toEqual({ status: "degraded", reason: "no_active_run" })
    uninstall()
    state.openSessionIds = []
  })
})

it("preserves earliest queuedAtPerfMs in SteerDrainReferences.submittedAt on replay (audit UI25)", () => {
  state.sessions["s-ui25"] = {
    status: "idle",
    messages: [],
    steerQueue: [{ id: "steer-ui25", text: "follow up", queuedAtPerfMs: 1234.5 }],
  }
  const replay = jest.fn(() => Promise.resolve(true))
  maybeDrainSteer("s-ui25", replay)
  expect(replay).toHaveBeenCalledWith(
    expect.anything(),
    undefined,
    undefined,
    expect.objectContaining({ submittedAt: 1234.5 }),
    ["steer-ui25"]
  )
})
