jest.mock("@/lib/prompts/resolve", () => ({
  resolvePromptAsync: async () => ({ text: "system" }),
}))

import { findTopicToOffer, parseTopic } from "./topic"

const state = {
  watchList: [{ id: "1", topic: "Chess", addedAt: 0, lastResearchedAt: null, seenUrls: [] }],
  declinedTopics: ["golf"],
}
const input = { session: { id: "c1" } as never, settings: null, state }

const find = (answer: string | null, memories = ["Follows curling"]) => {
  const complete = jest.fn(async (_input: { user: string }) => answer)
  return {
    complete,
    result: findTopicToOffer(input, { memories: async () => memories, complete }),
  }
}

describe("findTopicToOffer", () => {
  it("offers what the memories name, leaving out what is watched or declined", async () => {
    const { complete, result } = find('Sure: {"topic":" curling  news "}')
    await expect(result).resolves.toBe("curling news")
    expect(JSON.parse(complete.mock.calls[0]![0].user)).toEqual({
      memories: ["Follows curling"],
      leaveOut: ["Chess", "golf"],
    })
    await expect(find('{"topic":"CHESS"}').result).resolves.toBeNull()
    await expect(find('{"topic":"Golf"}').result).resolves.toBeNull()
  })

  it("asks no model without a memory it may send", async () => {
    const none = find('{"topic":"x"}', [])
    await expect(none.result).resolves.toBeNull()
    const secret = find('{"topic":"x"}', ["Mail me at ann@example.com"])
    await expect(secret.result).resolves.toBeNull()
    expect(secret.complete).not.toHaveBeenCalled()
  })

  it("offers nothing without a model, an answer, or a topic safe to search", async () => {
    await expect(find(null).result).resolves.toBeNull()
    await expect(find('{"topic":"ann@example.com"}').result).resolves.toBeNull()
  })
})

describe("parseTopic", () => {
  it.each(["", "none", "{", '{"topic":1}', '{"topic":" "}', "}{"])("reads nothing in %j", (raw) =>
    expect(parseTopic(raw)).toBeNull()
  )
})
