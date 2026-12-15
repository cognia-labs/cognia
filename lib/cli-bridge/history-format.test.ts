import {
  HISTORY_FILE_NAME,
  HISTORY_LIMIT,
  capHistory,
  parseHistory,
  serializeHistory,
} from "./history-format"

describe("history-format constants", () => {
  it("matches Claude Code's 100-entry cap and the CLI filename", () => {
    expect(HISTORY_LIMIT).toBe(100)
    expect(HISTORY_FILE_NAME).toBe("history.json")
  })
})

describe("serializeHistory / parseHistory round-trip", () => {
  it("round-trips plain entries oldest → newest", () => {
    const entries = ["first", "second", "third"]
    const body = serializeHistory(entries)
    expect(body.endsWith("\n")).toBe(true)
    expect(parseHistory(body)).toEqual(entries)
  })

  it("escapes and restores multi-line entries as a single line on disk", () => {
    const entries = ["line one\nline two", "with a \\ backslash"]
    const body = serializeHistory(entries)
    // The multi-line entry must not introduce extra physical lines.
    expect(body.split("\n").filter((l) => l.length > 0)).toHaveLength(2)
    expect(parseHistory(body)).toEqual(entries)
  })

  // T22: a literal backslash-n must never come back as a line break.
  const tricky = [
    String.raw`C:\new\table\note.png`,
    String.raw`print("a\nb")`,
    String.raw`\\server\share\n`,
    "real\nnewline",
    "backslash at line end \\\nnext line",
    "\\",
    "trailing backslash \\",
    String.raw`\\n and \n and \\\n`,
  ]

  it.each(tricky)("round-trips %j exactly", (entry) => {
    const body = serializeHistory([entry])
    expect(body.split("\n")).toHaveLength(2)
    expect(parseHistory(body)).toEqual([entry])
  })

  it("round-trips a mixed history across repeated save/load cycles", () => {
    let entries = [...tricky]
    for (let i = 0; i < 3; i++) entries = parseHistory(serializeHistory(entries))
    expect(entries).toEqual(tricky)
  })

  it("reads bodies exactly as existing history files store them", () => {
    // Bytes the serializer has always written (`\` → `\\`, newline → `\n`).
    const onDisk = [
      String.raw`plain entry`,
      String.raw`line one\nline two`,
      String.raw`C:\\new\\table`,
      String.raw`print("a\\nb")`,
      String.raw`ends with a backslash\\\nthen a new line`,
      String.raw`with a \\ backslash`,
    ].join("\n")
    expect(parseHistory(`${onDisk}\n`)).toEqual([
      "plain entry",
      "line one\nline two",
      String.raw`C:\new\table`,
      String.raw`print("a\nb")`,
      "ends with a backslash\\\nthen a new line",
      String.raw`with a \ backslash`,
    ])
  })

  it("keeps a backslash that starts no escape as written", () => {
    expect(parseHistory(String.raw`C:\tmp\x` + "\n")).toEqual([String.raw`C:\tmp\x`])
    expect(parseHistory("dangling \\\n")).toEqual(["dangling \\"])
  })

  it("drops blank padding lines on parse", () => {
    expect(parseHistory("a\n\nb\n")).toEqual(["a", "b"])
    expect(parseHistory("")).toEqual([])
  })
})

describe("capHistory", () => {
  it("keeps the newest HISTORY_LIMIT entries (tail)", () => {
    const entries = Array.from({ length: HISTORY_LIMIT + 5 }, (_, i) => `e${i}`)
    const capped = capHistory(entries)
    expect(capped).toHaveLength(HISTORY_LIMIT)
    expect(capped[0]).toBe("e5")
    expect(capped[capped.length - 1]).toBe(`e${HISTORY_LIMIT + 4}`)
  })

  it("returns the list unchanged when under the cap", () => {
    const entries = ["a", "b"]
    expect(capHistory(entries)).toBe(entries)
  })
})
