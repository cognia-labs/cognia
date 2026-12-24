import type { PetState } from "@cognia/plugin-contract/types/pet/index"

let state: PetState
jest.mock("@/lib/db/pet", () => ({
  getPetState: async () => state,
  updatePetState: async (change: (current: PetState) => PetState) => (state = change(state)),
}))

import {
  addWatchTopic,
  afterResearch,
  afterTold,
  answerTopicOffer,
  pageKey,
  removeWatchTopic,
  titleKey,
  topicStanding,
  unseenPages,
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
    // Said to the person as such, and as nothing they decided.
    await expect(answerTopicOffer("one more", true)).resolves.toBe("full")
    await expect(topicStanding("t1")).resolves.toBe("watching")
    await expect(answerTopicOffer("one more", false)).resolves.toBe("declined")
    await removeWatchTopic(state.watchList[0]!.id)
    await expect(topicStanding("another")).resolves.toBe("open")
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
    const pages = Array.from({ length: 60 }, (_, index) => ({
      url: `https://e/${index}`,
      title: `Round ${index} results`,
    }))
    const next = afterTold(afterResearch(state, id, 5), id, [...pages, ...pages])
    const [entry] = next.watchList
    expect(entry).toMatchObject({ lastResearchedAt: 5 })
    expect(entry!.seenUrls).toHaveLength(50)
    expect(entry!.seenUrls.at(-1)).toBe("https://e/59")
    expect(entry!.seenTitles).toHaveLength(50)
  })

  it("knows a page by another address, and a story by its headline elsewhere", async () => {
    await addWatchTopic("chess")
    const { id } = state.watchList[0]!
    const told = { url: "https://www.news.org/chess/1/", title: "Carlsen wins the title | News" }
    const [entry] = afterTold(state, id, [told]).watchList
    const fresh = { url: "https://news.org/chess/2", title: "Nepo answers in round nine" }
    expect(
      unseenPages(entry!, [
        { ...told, url: "http://news.org/chess/1?utm_source=x&fbclid=y#top" },
        { url: "https://other.org/a", title: "Carlsen Wins the Title! - Other Site" },
        { url: "https://other.org/a", title: "" },
        { url: "https://other.org/a?gclid=1", title: "" },
        fresh,
        { ...fresh, url: "https://mirror.org/9" },
      ])
    ).toEqual([{ url: "https://other.org/a", title: "" }, fresh])
  })

  it("keeps apart what only looks alike", () => {
    expect(pageKey("https://e.org/read?id=1&b=2")).toBe(pageKey("https://e.org/read?b=2&id=1"))
    expect(pageKey("https://e.org/read?id=1")).not.toBe(pageKey("https://e.org/read?id=2"))
    expect(pageKey("not an address")).toBe("not an address")
    expect(titleKey("News")).toBe("")
    expect(titleKey("世界冰壶锦标赛改期到六月")).toBe("世界冰壶锦标赛改期到六月")
  })
})
