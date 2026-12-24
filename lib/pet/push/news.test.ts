jest.mock("@/lib/prompts/resolve", () => ({
  resolvePromptAsync: async () => ({ text: "system" }),
}))

import { parseNewPages, pickNewPages } from "./news"

const page = (name: string, content = "text") => ({
  title: name,
  url: `https://e/${name}`,
  content,
})
const topic = {
  id: "t",
  topic: "curling",
  addedAt: 0,
  lastResearchedAt: null,
  seenUrls: [],
  seenTitles: ["worlds move to june"],
}
const pick = (answer: string | null | Error, pages = [page("a"), page("b"), page("c")]) => {
  const complete = jest.fn(async (_input: { user: string }) => {
    if (answer instanceof Error) throw answer
    return answer
  })
  return {
    complete,
    result: pickNewPages(
      { session: { id: "c1" } as never, settings: null, topic, pages },
      { complete }
    ),
  }
}

describe("pickNewPages", () => {
  it("tells what the model finds new, knowing what was told before", async () => {
    const { complete, result } = pick('Sure: {"new":[3,1,9]}')
    await expect(result).resolves.toEqual([page("c"), page("a")])
    const sent = JSON.parse(complete.mock.calls[0]![0].user)
    expect(sent).toMatchObject({ topic: "curling", told: ["worlds move to june"] })
    expect(sent.pages[1]).toEqual({ number: 2, title: "b", url: "https://e/b", text: "text" })
    await expect(pick('{"new":[]}').result).resolves.toEqual([])
  })

  it("keeps every page when there is no readable answer", async () => {
    for (const answer of [null, "no idea", '{"new":"all"}', new Error("offline")]) {
      await expect(pick(answer).result).resolves.toHaveLength(3)
    }
  })

  it("leaves out a page that may not leave, and asks nothing when none may", async () => {
    const mail = page("m", "write to ann@example.com")
    await expect(pick(null, [page("a"), mail]).result).resolves.toEqual([page("a")])
    const none = pick(null, [mail])
    await expect(none.result).resolves.toEqual([])
    expect(none.complete).not.toHaveBeenCalled()
  })
})

describe("parseNewPages", () => {
  it.each(["", "none", "{", "}{", "{}"])("reads nothing in %j", (raw) =>
    expect(parseNewPages(raw, 3)).toBeNull()
  )
})
