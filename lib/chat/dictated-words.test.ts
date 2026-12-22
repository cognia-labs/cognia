import { joinDictatedWords } from "./dictated-words"

describe("joinDictatedWords", () => {
  it.each([
    ["hello", "world", "hello world"],
    ["hello ", "world", "hello world"],
    ["", "world", "world"],
    ["version", "2", "version 2"],
    ["\u4f60\u597d", "\u4e16\u754c", "\u4f60\u597d\u4e16\u754c"],
    ["hello", ", world", "hello, world"],
  ])("joins %j and %j", (left, right, joined) => {
    expect(joinDictatedWords(left, right)).toBe(joined)
  })
})
