import { readOutputTail } from "./output-tail"

/** A log of ASCII text, so that bytes and characters are the same. */
function log(text: string, gone = 0) {
  const state = { text, gone }
  const read = jest.fn(
    async (
      _id: string,
      { fromOffset = 0, maxBytes = 256 * 1024 }: { fromOffset?: number; maxBytes?: number }
    ) => {
      const start = Math.min(Math.max(fromOffset, state.gone), state.text.length)
      const end = Math.min(start + maxBytes, state.text.length)
      return {
        text: state.text.slice(start, end),
        fromOffset: start,
        nextOffset: end,
        hasMore: end < state.text.length,
        ended: false,
        startedAt: 1,
      }
    }
  )
  return { state, read }
}

const lines = (count: number, from = 0) =>
  Array.from({ length: count }, (_, i) => `line ${from + i}\n`).join("")

describe("readOutputTail", () => {
  it("shows short output from its beginning and goes on from there", async () => {
    const { state, read } = log("one\ntwo\n")
    const first = await readOutputTail("i", undefined, read)
    expect(first).toEqual({ text: "one\ntwo\n", cut: false, nextOffset: 8 })
    // Nothing new is the same object, so a view does not render again.
    expect(await readOutputTail("i", first, read)).toBe(first)
    state.text += "three\n"
    expect((await readOutputTail("i", first, read)).text).toBe("one\ntwo\nthree\n")
  })

  it("opens near the end of long output, with a whole line", async () => {
    const { read } = log(lines(50_000))
    const tail = await readOutputTail("i", undefined, read)
    expect(tail.cut).toBe(true)
    expect(tail.text.length).toBeLessThanOrEqual(32 * 1024)
    expect(tail.text).toMatch(/^line \d+\n/)
    expect(tail.text.endsWith("line 49999\n")).toBe(true)
  })

  it("drops what has scrolled away, in pages if need be", async () => {
    const { state, read } = log("start\n")
    const first = await readOutputTail("i", undefined, read)
    state.text += lines(60_000)
    read.mockClear()
    const tail = await readOutputTail("i", first, read)
    expect(read.mock.calls.length).toBeGreaterThan(1)
    expect(tail.text.length).toBeLessThanOrEqual(64 * 1024)
    expect(tail).toMatchObject({ cut: true, nextOffset: state.text.length })
    expect(tail.text.endsWith("line 59999\n")).toBe(true)
  })

  it("says that output was cut off before it was read", async () => {
    const { state, read } = log("one\n")
    const first = await readOutputTail("i", undefined, read)
    state.text += "lost\nkept\n"
    state.gone = 9
    expect(await readOutputTail("i", first, read)).toEqual({
      text: "one\nkept\n",
      cut: true,
      nextOffset: 14,
    })
  })
})
