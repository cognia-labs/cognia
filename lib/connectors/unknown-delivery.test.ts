import type {
  HistoryFetchOpts,
  PlatformAdapter,
} from "@cognia/plugin-contract/types/connectors/adapter"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import type { OutboundJobRow } from "@/lib/db/connector-types"

const mockDelivered = new Set<string>()
jest.mock("./delivered-messages", () => ({
  wasDeliveredByUs: async (_adapterId: string, _key: string, id: string) => mockDelivered.has(id),
}))

import { askPlatform, canAskPlatform, HISTORY_READ_MAX } from "./unknown-delivery"

const SENT_AT = 1_700_000_000_000
const KEY = "slack:bot:C1"

const post = (
  messageId: string,
  plainText: string,
  { at = SENT_AT + 500, user = "BOT" }: { at?: number; user?: string } = {}
) =>
  ({
    messageId,
    plainText,
    timestamp: at,
    selfId: "BOT",
    sender: { remoteUserId: user },
  }) as NormalizedInboundEvent

function adapterWith(history: NormalizedInboundEvent[]) {
  const fetchHistory = jest.fn(async function* (_key: string, _opts: HistoryFetchOpts) {
    yield* history
  })
  return { adapter: { id: "bot", fetchHistory } as unknown as AskedAdapter, fetchHistory }
}
type AskedAdapter = PlatformAdapter & Required<Pick<PlatformAdapter, "fetchHistory">>

const job = (text: string, extra: Partial<OutboundJobRow> = {}) =>
  ({
    id: "j1",
    adapterId: "bot",
    conversationKey: KEY,
    status: "delivery_unknown",
    claimedAt: SENT_AT,
    request: { segments: [{ type: "text", text }] },
    ...extra,
  }) as OutboundJobRow

const LONG = "The shipment left the warehouse this morning and arrives on Friday."

beforeEach(() => mockDelivered.clear())

describe("askPlatform", () => {
  it("finds the message in the chat, however the platform restyled it", async () => {
    const { adapter, fetchHistory } = adapterWith([
      post("m2", "Something else entirely, said by the bot"),
      post("m1", `Bot\nThe *shipment* left the warehouse this morning and arrives on  Friday.`),
    ])
    await expect(askPlatform(adapter, job(LONG))).resolves.toEqual({
      found: true,
      messageIds: ["m1"],
    })
    expect(fetchHistory).toHaveBeenCalledWith(KEY, { max: HISTORY_READ_MAX, includeOwn: true })
  })

  it("puts a long text back together from the posts it was split into", async () => {
    const { adapter } = adapterWith([
      post("p2", LONG.slice(30), { at: SENT_AT + 900 }),
      post("p1", LONG.slice(0, 30), { at: SENT_AT + 800 }),
    ])
    await expect(askPlatform(adapter, job(LONG))).resolves.toEqual({
      found: true,
      messageIds: ["p1", "p2"],
    })
  })

  it("does not take part of a split text for all of it", async () => {
    const { adapter } = adapterWith([post("p1", LONG.slice(0, 30))])
    await expect(askPlatform(adapter, job(LONG))).resolves.toMatchObject({ found: false })
  })

  it.each([
    ["somebody else quoting it", post("m1", LONG, { user: "alice" })],
    ["the same text from before the send", post("m1", LONG, { at: SENT_AT - 60_000 })],
  ])("does not take %s for the message", async (_name, other) => {
    const { adapter } = adapterWith([other])
    await expect(askPlatform(adapter, job(LONG))).resolves.toMatchObject({ found: false })
  })

  it("does not take a post another send already owns", async () => {
    mockDelivered.add("m1")
    const { adapter } = adapterWith([post("m1", LONG)])
    await expect(askPlatform(adapter, job(LONG))).resolves.toMatchObject({ found: false })
    // A confirmed part of this very message is still its own.
    await expect(
      askPlatform(adapter, job(LONG, { deliveredParts: [{ id: "m1" }] }))
    ).resolves.toEqual({ found: true, messageIds: ["m1"] })
  })

  it("wants the whole text to match when it is short", async () => {
    const { adapter } = adapterWith([post("m1", "ok, starting the long report")])
    await expect(askPlatform(adapter, job("ok"))).resolves.toMatchObject({ found: false })
    const same = adapterWith([post("m1", "OK."), post("m2", "ok!")])
    await expect(askPlatform(same.adapter, job("ok"))).resolves.toEqual({
      found: true,
      messageIds: ["m2"],
    })
  })

  it("says whether the history reached back to the send", async () => {
    const busy = Array.from({ length: HISTORY_READ_MAX }, (_, i) =>
      post(`b${i}`, "chatter", { user: "alice", at: SENT_AT + 1_000 + i })
    )
    await expect(askPlatform(adapterWith(busy).adapter, job(LONG))).resolves.toEqual({
      found: false,
      searched: false,
    })
    await expect(askPlatform(adapterWith([]).adapter, job(LONG))).resolves.toEqual({
      found: false,
      searched: true,
    })
  })
})

describe("canAskPlatform", () => {
  const { adapter } = adapterWith([])

  it("needs a readable history and a text to look for", () => {
    expect(canAskPlatform(adapter, job(LONG))).toBe(true)
    expect(canAskPlatform(undefined, job(LONG))).toBe(false)
    expect(canAskPlatform({ id: "bot" } as PlatformAdapter, job(LONG))).toBe(false)
    expect(canAskPlatform(adapter, job("👍"))).toBe(false)
    expect(canAskPlatform(adapter, job(LONG, { claimedAt: undefined }))).toBe(false)
  })

  it("does not look for an edit, whose post was already there", () => {
    const edit = job(LONG)
    edit.request.editTargetMessageId = "m1"
    expect(canAskPlatform(adapter, edit)).toBe(false)
  })
})
