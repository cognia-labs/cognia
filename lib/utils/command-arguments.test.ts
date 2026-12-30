import { formatArgumentLines, parseArgumentLines, shellQuote } from "./command-arguments"

it("round-trips a list with spaces, treats CRLF as a separator, and omits blank lines", () => {
  const argv = ["--title", "one  title", "--name=sam"]
  expect(parseArgumentLines(formatArgumentLines(argv))).toEqual(argv)
  expect(parseArgumentLines("  --title\r\none  title\r\n \r\n--name=sam ")).toEqual(argv)
  expect(parseArgumentLines(formatArgumentLines(undefined))).toBeUndefined()
})

it("preserves argument boundaries, including an empty argument, for the selected shell", () => {
  expect(shellQuote("")).toBe("''")
  expect(shellQuote("it's here")).toBe("'it'\\''s here'")
  expect(shellQuote("two words", "windows")).toBe('"two words"')
})
