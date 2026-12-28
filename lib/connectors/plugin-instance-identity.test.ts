import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import type {
  AdapterContext,
  PlatformAdapter,
} from "@cognia/plugin-contract/types/connectors/adapter"
import { bindPluginAdapter } from "./plugin-instance-identity"

/** What a plugin that knows only its own kind returns: one id for every instance. */
class MastodonAdapter {
  readonly id = "mastodon"
  readonly meta = { type: "mastodon" }
  #ctx: AdapterContext | undefined
  #sent = 0
  async start(ctx: AdapterContext) {
    this.#ctx = ctx
  }
  async receive(event: Partial<NormalizedInboundEvent>) {
    await this.#ctx!.emit(event as NormalizedInboundEvent)
  }
  async send() {
    this.#sent += 1
    return { ok: true, platformMessageId: String(this.#sent) }
  }
}

const instance = (id: string) => {
  const own = new MastodonAdapter()
  return { own, adapter: bindPluginAdapter(own as unknown as PlatformAdapter, id) }
}

it("keeps two connections of one kind apart (D07)", async () => {
  const [a, b] = [instance("row-a"), instance("row-b")]
  const registry = new Map([a, b].map(({ adapter }) => [adapter.id, adapter]))
  expect([...registry.keys()]).toEqual(["row-a", "row-b"])

  await a.adapter.send({} as never)
  await a.adapter.send({} as never)
  expect(await b.adapter.send({} as never)).toMatchObject({ platformMessageId: "1" })
  expect(a.adapter.send).toBe(a.adapter.send)
  expect(a.adapter.edit).toBeUndefined()
})

it("receives as the connection, whatever id the plugin put on the message", async () => {
  const { own, adapter } = instance("row-a")
  const emit = jest.fn()
  await adapter.start({ emit, adapterId: "row-a" } as unknown as AdapterContext)
  await own.receive({
    adapterId: "mastodon",
    conversationKey: "mastodon:mastodon:room:thread",
    conversationRef: { platform: "telegram", adapterId: "mastodon", chatId: "room" },
  })
  expect(emit).toHaveBeenCalledWith({
    adapterId: "row-a",
    conversationKey: "mastodon:row-a:room:thread",
    conversationRef: { platform: "telegram", adapterId: "row-a", chatId: "room" },
  })
  const already = { adapterId: "row-a", conversationKey: "mastodon:row-a:room" }
  await own.receive(already)
  expect(emit.mock.calls[1][0]).toBe(already)
})

it("leaves an adapter alone that already took its connection's id", () => {
  const adapter = { id: "row-a" } as PlatformAdapter
  expect(bindPluginAdapter(adapter, "row-a")).toBe(adapter)
})
