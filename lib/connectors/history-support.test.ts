import type { PlatformAdapter } from "@cognia/plugin-contract/types/connectors/adapter"
import type { AdapterInstanceRow } from "@/lib/db/connector-types"
import { canReadHistory, missedMessagesOf, resentForMs } from "./history-support"

const row = (type: AdapterInstanceRow["type"], extra: object = {}) =>
  ({ id: "a", type, settings: {}, ...extra }) as unknown as AdapterInstanceRow
const adapter = (extra: object) =>
  ({ meta: { capabilities: ["history.fetch"] }, ...extra }) as unknown as PlatformAdapter

describe("what happens to messages a connection missed", () => {
  it.each([
    ["lark", { fetchHistoryPage: jest.fn() }, "caught_up"],
    ["slack", { fetchHistoryPage: jest.fn() }, "caught_up"],
    ["onebot", { fetchHistory: jest.fn() }, "readable"],
    ["telegram", { meta: { capabilities: [] } }, "resent"],
    ["matrix", { meta: { capabilities: [] } }, "resent"],
    ["wecom", { meta: { capabilities: [] } }, "lost"],
    ["dingtalk", { meta: { capabilities: [] } }, "lost"],
  ] as const)("%s", (type, extra, expected) => {
    expect(missedMessagesOf(row(type), adapter(extra))).toBe(expected)
  })

  it("needs a server that can be asked, not only an adapter that would", () => {
    const onebot = adapter({ fetchHistory: jest.fn() })
    expect(canReadHistory(row("onebot"), onebot)).toBe(true)
    expect(canReadHistory(row("onebot", { implMetadata: { protocol: "v11" } }), onebot)).toBe(true)
    expect(canReadHistory(row("onebot", { implMetadata: { protocol: "v12" } }), onebot)).toBe(false)
    expect(missedMessagesOf(row("onebot", { implMetadata: { protocol: "v12" } }), onebot)).toBe(
      "lost"
    )
    expect(canReadHistory(row("onebot"), adapter({}))).toBe(false)
  })

  it("knows how long a platform keeps them", () => {
    expect(resentForMs("telegram")).toBe(86_400_000)
    expect(resentForMs("matrix")).toBe(Infinity)
    expect(resentForMs("lark")).toBe(0)
  })
})
