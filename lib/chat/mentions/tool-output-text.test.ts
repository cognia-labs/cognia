import {
  NESTED_OUTPUT_OMITTED,
  TOOL_OUTPUT_MAX_CHARS,
  isToolPart,
  projectToolOutputText,
  readToolOutput,
} from "./tool-output-text"

describe("isToolPart", () => {
  // Two dialects, both live: `tool-<name>` from SDK-declared tools and
  // `dynamic-tool` from imported transcripts, CLI sessions and MCP.
  it.each([["tool-Read"], ["tool-bash"], ["dynamic-tool"]])("accepts %s", (type) => {
    expect(isToolPart({ type })).toBe(true)
  })

  it.each([["text"], ["reasoning"], ["file"], ["sources"], [undefined]])("rejects %s", (type) => {
    expect(isToolPart({ type })).toBe(false)
  })
})

describe("projectToolOutputText", () => {
  it("is empty for a call that has not returned", () => {
    expect(projectToolOutputText({ type: "tool-Read", state: "input-available" })).toBe("")
    expect(projectToolOutputText({ type: "tool-Read", output: null })).toBe("")
  })

  it("returns a plain string output as-is", () => {
    expect(projectToolOutputText({ output: "line one\nline two" })).toBe("line one\nline two")
  })

  it("reads MCP content blocks", () => {
    expect(
      projectToolOutputText({
        output: {
          content: [
            { type: "text", text: "first" },
            { type: "text", text: "second" },
          ],
        },
      })
    ).toBe("first\nsecond")
  })

  // Dropping a screenshot without a word reads to the model as a tool that
  // returned nothing, which is a different (and wrong) claim.
  it("announces a non-text block rather than dropping it", () => {
    expect(
      projectToolOutputText({
        output: {
          content: [
            { type: "image", data: "…" },
            { type: "text", text: "after" },
          ],
        },
      })
    ).toBe("[image]\nafter")
  })

  it("walks a structured output, each value under its field path", () => {
    expect(
      projectToolOutputText({ output: { stdout: "ok", exitCode: 0, nested: { note: "done" } } })
    ).toBe("stdout: ok\nexitCode: 0\nnested.note: done")
  })

  // The bug: `{ success: false, amount: 21, days: 7 }` read as "false 21 7".
  it("keeps which number and which flag is which", () => {
    expect(
      projectToolOutputText({ output: { success: false, refund: { amount: 21, days: 7 } } })
    ).toBe("success: false\nrefund.amount: 21\nrefund.days: 7")
  })

  it("keeps null and empty values, which say something", () => {
    expect(projectToolOutputText({ output: { error: null, stderr: "", code: 0 } })).toBe(
      'error: null\nstderr: ""\ncode: 0'
    )
  })

  it("starts a multi-line value on its own line", () => {
    expect(projectToolOutputText({ output: { stdout: "a\nb", exitCode: 1 } })).toBe(
      "stdout:\na\nb\nexitCode: 1"
    )
  })

  it("treats an array as siblings, not as a nesting level, and keeps the positions", () => {
    expect(projectToolOutputText({ output: { rows: [{ a: "x" }, { a: "y" }] } })).toBe(
      "rows[0].a: x\nrows[1].a: y"
    )
    expect(projectToolOutputText({ output: ["a.ts", "b.ts"] })).toBe("[0]: a.ts\n[1]: b.ts")
  })

  it("marks what lies deeper than it reads instead of dropping it silently", () => {
    const output = { a: { b: { c: { d: { e: { f: "deep" } } } } }, top: 1 }
    expect(projectToolOutputText({ output })).toBe(`a.b.c.d.e: ${NESTED_OUTPUT_OMITTED}\ntop: 1`)
  })

  it("says a failed MCP call failed", () => {
    expect(
      projectToolOutputText({
        output: { isError: true, content: [{ type: "text", text: "quota exceeded" }] },
      })
    ).toBe("isError: true\nquota exceeded")
  })

  // An output arrives as JSON but is handed over as a live object callers may
  // have decorated, so the cycle is guarded rather than assumed away.
  it("survives a cyclic output", () => {
    const output: Record<string, unknown> = { note: "hi" }
    output.self = output
    expect(projectToolOutputText({ output })).toBe("note: hi\nself: [circular]")
  })

  it("reads an object reached by two fields twice, not as a cycle", () => {
    const shared = { id: 7 }
    expect(projectToolOutputText({ output: { from: shared, to: shared } })).toBe(
      "from.id: 7\nto.id: 7"
    )
  })

  it("keeps a failed call's error — a referenced failure is still a result", () => {
    expect(
      projectToolOutputText({ state: "output-error", errorText: "ENOENT: no such file" })
    ).toBe("Error: ENOENT: no such file")
  })

  it("is empty for an error with nothing in it", () => {
    expect(projectToolOutputText({ state: "output-error" })).toBe("")
  })

  it("marks the cut visibly, saying how much is shown of how much", () => {
    const out = projectToolOutputText({ output: "x".repeat(TOOL_OUTPUT_MAX_CHARS + 500) })
    expect(out).toContain(
      `[tool output truncated: the first ${TOOL_OUTPUT_MAX_CHARS} of ${TOOL_OUTPUT_MAX_CHARS + 500} characters are shown]`
    )
    expect(out.length).toBeLessThan(TOOL_OUTPUT_MAX_CHARS + 120)
  })

  // The error path used to cut at the cap with no note at all.
  it("marks a long error's cut the same way", () => {
    const out = projectToolOutputText({
      state: "output-error",
      errorText: "e".repeat(TOOL_OUTPUT_MAX_CHARS + 10),
    })
    expect(out.startsWith("Error: eee")).toBe(true)
    expect(out).toContain(
      `[tool output truncated: the first ${TOOL_OUTPUT_MAX_CHARS} of ${TOOL_OUTPUT_MAX_CHARS + 17} characters are shown]`
    )
  })

  it("never splits a surrogate pair at the cut", () => {
    const out = projectToolOutputText({ output: `${"x".repeat(9)}🪶tail` }, 10)
    expect(out.startsWith(`${"x".repeat(9)}\n…[tool output truncated: the first 9 of`)).toBe(true)
  })

  it("leaves an output at the cap untouched", () => {
    const out = projectToolOutputText({ output: "x".repeat(TOOL_OUTPUT_MAX_CHARS) })
    expect(out).not.toContain("truncated")
  })

  it("honours a caller's larger cap", () => {
    const body = "y".repeat(TOOL_OUTPUT_MAX_CHARS + 2_000)
    expect(projectToolOutputText({ output: body }, 20_000)).toBe(body)
    const cut = projectToolOutputText({ output: body }, 1_000)
    expect(cut.startsWith("y".repeat(1_000))).toBe(true)
    expect(cut).toContain("[tool output truncated: the first 1000 of")
  })
})

describe("readToolOutput", () => {
  // The bug: the index measured the cut text in UTF-16 units — "第一句 🪶"
  // reported as 6 B, and a 13,000-character output as the 8,025 it kept.
  it("measures the whole output in UTF-8 bytes, before any cut", () => {
    expect(readToolOutput({ output: "第一句 🪶" })).toEqual({
      text: "第一句 🪶",
      bytes: 14,
      chars: 6,
      truncated: false,
    })
    const long = readToolOutput({ output: "a".repeat(13_000) })
    expect(long.bytes).toBe(13_000)
    expect(long.chars).toBe(13_000)
    expect(long.truncated).toBe(true)
    expect(long.text.length).toBeLessThan(13_000)
  })

  it("keeps an empty list or object, which says that there are none", () => {
    expect(readToolOutput({ output: { query: "tea", matches: [], meta: {} } }).text).toBe(
      "query: tea\nmatches: []\nmeta: {}"
    )
    expect(readToolOutput({ output: [] }).text).toBe("")
  })

  it("measures an error the same way", () => {
    expect(readToolOutput({ state: "output-error", errorText: "坏了" })).toMatchObject({
      text: "Error: 坏了",
      bytes: 13,
      truncated: false,
    })
  })

  it("is empty with no size when there is nothing yet", () => {
    expect(readToolOutput({ state: "input-available" })).toEqual({
      text: "",
      bytes: 0,
      chars: 0,
      truncated: false,
    })
  })
})
