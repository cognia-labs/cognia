import type { PetState } from "@cognia/plugin-contract/types/pet/index"

let state: PetState
jest.mock("@/lib/db/pet", () => ({
  getPetState: async () => state,
  updatePetState: async (change: (current: PetState) => PetState) => (state = change(state)),
}))

import {
  addWatchTopic,
  afterResearch,
  answerTopicOffer,
  removeWatchTopic,
  topicStanding,
  WATCH_LIST_LIMIT,
} from "./watch-list"

beforeEach(() => {
  state = { watchList: [], declinedTopics: [] } as unknown as PetState
})

describe("the watch list", () => {
  it("adds a topic once, however it is spelled", async () => {
    await expect(addWatchTopic("  Curling   news ")).resolves.toBe("added")
    await expect(addWatchTopic("curling news")).resolves.toBe("exists")
    await expect(addWatchTopic("   ")).resolves.toBe("empty")
    expect(state.watchList.map((entry) => entry.topic)).toEqual(["Curling news"])
    await removeWatchTopic(state.watchList[0]!.id)
    expect(state.watchList).toEqual([])
  })

  it("holds a bounded list", async () => {
    for (let index = 0; index < WATCH_LIST_LIMIT; index += 1) await addWatchTopic(`t${index}`)
    await expect(addWatchTopic("one more")).resolves.toBe("full")
  })

  it("remembers a no, until the person asks for the topic after all", async () => {
    await expect(topicStanding("chess")).resolves.toBe("open")
    await expect(answerTopicOffer("chess", false)).resolves.toBe("declined")
    await answerTopicOffer("Chess", false)
    expect(state.declinedTopics).toEqual(["chess"])
    await expect(answerTopicOffer("Chess", true)).resolves.toBe("watching")
    expect(state.declinedTopics).toEqual([])
  })

  it("remembers a bounded number of pages already told about", async () => {
    await addWatchTopic("chess")
    const { id } = state.watchList[0]!
    const urls = Array.from({ length: 60 }, (_, index) => `https://e/${index}`)
    const next = afterResearch(state, id, [...urls, ...urls], 5)
    expect(next.watchList[0]).toMatchObject({ lastResearchedAt: 5 })
    expect(next.watchList[0]!.seenUrls).toHaveLength(50)
    expect(next.watchList[0]!.seenUrls.at(-1)).toBe("https://e/59")
  })
})
