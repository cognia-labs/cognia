import {
  isUndeliveredSteer,
  STEER_PREFIX,
  buildQueuedTurnPayload,
  buildSteerPayload,
  frameSteer,
  frameSteerQueue,
  isHeldSteer,
  resolveSteerDisplayState,
  steerBlocksOf,
  steerMetaOf,
  steerTextOf,
  streamingReplyIndex,
  stripSteerPrefix,
  type SteerMessageMeta,
} from "./steer"
import type { SendContentBlock } from "@cognia/agent-config-types"

const img = (data: string): SendContentBlock => ({
  type: "image",
  source: { type: "base64", media_type: "image/png", data },
})

describe("frameSteer", () => {
  it("prefixes and trims a single message", () => {
    expect(frameSteer("  use TypeScript  ")).toBe(`${STEER_PREFIX}use TypeScript`)
  })

  it("frames an empty string as the bare prefix", () => {
    expect(frameSteer("")).toBe(STEER_PREFIX)
  })
})

describe("frameSteerQueue", () => {
  it("joins multiple entries most-recent last with blank-line separators", () => {
    expect(frameSteerQueue(["first", "second"])).toBe(`${STEER_PREFIX}first\n\nsecond`)
  })

  it("trims and drops blank entries", () => {
    expect(frameSteerQueue(["  a  ", "   ", "b"])).toBe(`${STEER_PREFIX}a\n\nb`)
  })

  it("collapses an all-blank queue to the bare prefix", () => {
    expect(frameSteerQueue(["  ", ""])).toBe(STEER_PREFIX)
  })

  it("handles a single entry", () => {
    expect(frameSteerQueue(["only"])).toBe(`${STEER_PREFIX}only`)
  })
})

describe("steerTextOf", () => {
  it("trims a plain string send", () => {
    expect(steerTextOf("  hello  ")).toBe("hello")
  })

  it("reads the first text block of a block array", () => {
    expect(steerTextOf([img("AAAA"), { type: "text", text: " do it " }])).toBe("do it")
  })

  it("is empty when there is no text block", () => {
    expect(steerTextOf([img("AAAA")])).toBe("")
  })
})

describe("steerBlocksOf", () => {
  it("is empty for a plain string", () => {
    expect(steerBlocksOf("hi")).toEqual([])
  })

  it("returns only the non-text blocks", () => {
    const image = img("AAAA")
    expect(steerBlocksOf([image, { type: "text", text: "x" }])).toEqual([image])
  })
})

describe("buildSteerPayload", () => {
  it("returns a plain framed string when no entry carries blocks", () => {
    expect(buildSteerPayload([{ text: "a" }, { text: "b" }])).toBe(`${STEER_PREFIX}a\n\nb`)
  })

  it("aggregates every entry's blocks ahead of one framed text block", () => {
    const a = img("AAAA")
    const b = img("BBBB")
    expect(
      buildSteerPayload([
        { text: "first", blocks: [a] },
        { text: "second", blocks: [b] },
      ])
    ).toEqual([a, b, { type: "text", text: `${STEER_PREFIX}first\n\nsecond` }])
  })
})

describe("stripSteerPrefix", () => {
  it("removes the model-facing framing so the user reads their own words", () => {
    expect(stripSteerPrefix(`${STEER_PREFIX}use TypeScript`)).toBe("use TypeScript")
  })

  it("leaves unframed text alone", () => {
    expect(stripSteerPrefix("use TypeScript")).toBe("use TypeScript")
  })

  it("only strips a leading occurrence", () => {
    expect(stripSteerPrefix(`talk about ${STEER_PREFIX}later`)).toBe(
      `talk about ${STEER_PREFIX}later`
    )
  })
})

describe("isUndeliveredSteer", () => {
  const row = (state: string, role = "user") => ({
    role,
    metadata: { steer: { entryId: "e1", state } },
  })

  it("names a follow-up no model has read: waiting, held, or refused", () => {
    expect(isUndeliveredSteer(row("queued"))).toBe(true)
    expect(isUndeliveredSteer(row("failed"))).toBe(true)
  })

  it("passes a delivered follow-up and every other row", () => {
    expect(isUndeliveredSteer(row("accepted"))).toBe(false)
    expect(isUndeliveredSteer(row("applied"))).toBe(false)
    expect(isUndeliveredSteer({ role: "user", metadata: {} })).toBe(false)
    expect(isUndeliveredSteer(row("queued", "assistant"))).toBe(false)
  })
})

describe("steerMetaOf", () => {
  it("reads well-formed steer metadata", () => {
    expect(steerMetaOf({ steer: { entryId: "e1", state: "queued" } })).toEqual({
      entryId: "e1",
      state: "queued",
    })
  })

  it("returns null for anything that is not steer metadata", () => {
    expect(steerMetaOf(undefined)).toBeNull()
    expect(steerMetaOf(null)).toBeNull()
    expect(steerMetaOf("nope")).toBeNull()
    expect(steerMetaOf({})).toBeNull()
    expect(steerMetaOf({ steer: null })).toBeNull()
    // Partial shapes must not pass — the renderer switches on `state`.
    expect(steerMetaOf({ steer: { entryId: "e1" } })).toBeNull()
    expect(steerMetaOf({ steer: { state: "queued" } })).toBeNull()
  })
})

describe("resolveSteerDisplayState", () => {
  const meta = (state: SteerMessageMeta["state"]): SteerMessageMeta => ({ entryId: "e1", state })

  it("passes terminal states through untouched", () => {
    expect(
      resolveSteerDisplayState(meta("applied"), { sessionBusy: true, stillQueued: true })
    ).toBe("applied")
    expect(resolveSteerDisplayState(meta("failed"), { sessionBusy: true, stillQueued: true })).toBe(
      "failed"
    )
  })

  it("keeps an accepted steer pending only while the turn is still running", () => {
    expect(
      resolveSteerDisplayState(meta("accepted"), { sessionBusy: true, stillQueued: false })
    ).toBe("accepted")
    // Idle means that turn ended (including via a restart); the sidecar had
    // taken it, so the model saw it.
    expect(
      resolveSteerDisplayState(meta("accepted"), { sessionBusy: false, stillQueued: false })
    ).toBe("applied")
  })

  it("keeps a queued steer waiting only while it can still be delivered", () => {
    expect(resolveSteerDisplayState(meta("queued"), { sessionBusy: true, stillQueued: true })).toBe(
      "queued"
    )
  })

  it("keeps a steer a run holds queued while its turn runs, outside the session queue", () => {
    const held: SteerMessageMeta = { entryId: "e1", state: "queued", heldReceiptIds: ["r1"] }
    expect(isHeldSteer(held)).toBe(true)
    expect(isHeldSteer(meta("queued"))).toBe(false)
    expect(resolveSteerDisplayState(held, { sessionBusy: true, stillQueued: false })).toBe("queued")
    // A turn that ended without settling it (a restart) leaves nothing to deliver it.
    expect(resolveSteerDisplayState(held, { sessionBusy: false, stillQueued: false })).toBe(
      "failed"
    )
  })

  it("fails a queued steer once no settle can deliver it", () => {
    // Run ended without draining.
    expect(
      resolveSteerDisplayState(meta("queued"), { sessionBusy: false, stillQueued: true })
    ).toBe("failed")
    // After a restart the memory-only queue is empty, so nothing is left to
    // deliver it — this is the reload case.
    expect(
      resolveSteerDisplayState(meta("queued"), { sessionBusy: false, stillQueued: false })
    ).toBe("failed")
    expect(
      resolveSteerDisplayState(meta("queued"), { sessionBusy: true, stillQueued: false })
    ).toBe("failed")
  })
})

it("keeps extracted attachment text out of steering prose and retains it for replay", () => {
  const attachment = { type: "text" as const, text: "[Attachment source] the extracted report" }
  const content = [attachment, { type: "text" as const, text: "Please compare these" }]
  expect(steerTextOf(content, 1)).toBe("Please compare these")
  expect(steerBlocksOf(content, 1)).toEqual([attachment])
  expect(
    buildSteerPayload([{ text: steerTextOf(content, 1), blocks: steerBlocksOf(content, 1) }])
  ).toEqual([attachment, { type: "text", text: `${STEER_PREFIX}Please compare these` }])
})

describe("buildQueuedTurnPayload", () => {
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "x" } }

  it("sends a queued message in the person's own words", () => {
    expect(buildQueuedTurnPayload({ text: "  next task  ", intent: "queue" })).toBe("next task")
  })

  it("keeps a queued message's files ahead of its text", () => {
    expect(
      buildQueuedTurnPayload({ text: "look", blocks: [image as never], intent: "queue" })
    ).toEqual([image, { type: "text", text: "look" }])
    expect(
      buildQueuedTurnPayload({ text: " ", blocks: [image as never], intent: "queue" })
    ).toEqual([image])
  })

  it("keeps the steer framing for a steer that could not join its turn", () => {
    expect(buildQueuedTurnPayload({ text: "use v2", intent: "steer" })).toBe(
      `${STEER_PREFIX}use v2`
    )
    expect(buildQueuedTurnPayload({ text: "use v2" })).toBe(`${STEER_PREFIX}use v2`)
  })
})

describe("streamingReplyIndex", () => {
  type Row = { id: string; role: string; metadata?: unknown }
  const reply: Row = { id: "a1", role: "assistant" }
  const asked: Row = { id: "u1", role: "user" }
  const followUp = (id: string): Row => ({
    id,
    role: "user",
    metadata: { steer: { entryId: id, state: "queued" } },
  })
  const notice: Row = { id: "n1", role: "system", metadata: { notice: true } }
  const isNotice = (row: Row) => row.id.startsWith("n")

  it("is the last row when the reply is last", () => {
    expect(streamingReplyIndex([asked, reply])).toBe(1)
  })

  it("stays on the reply when follow-ups typed mid-reply land below it", () => {
    // The bug: the reply stopped counting as streaming (and became selectable
    // half-written) the moment a follow-up bubble was shown under it.
    expect(streamingReplyIndex([asked, reply, followUp("s1"), followUp("s2")])).toBe(1)
  })

  it("steps over the rows the list draws as notices", () => {
    expect(streamingReplyIndex([asked, reply, notice, followUp("s1")], isNotice)).toBe(1)
    // A notice shaped like an assistant row is still a notice, not the reply.
    const assistantNotice: Row = { id: "n2", role: "assistant" }
    expect(streamingReplyIndex([asked, reply, assistantNotice], isNotice)).toBe(1)
  })

  it("is -1 when the reply has not started", () => {
    expect(streamingReplyIndex([reply, asked])).toBe(-1)
    expect(streamingReplyIndex([asked, followUp("s1")])).toBe(-1)
    expect(streamingReplyIndex([])).toBe(-1)
  })
})
