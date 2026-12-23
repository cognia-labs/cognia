import { formatInputArgs, inputText, parseInputArgs, splitInputArgs } from "./input-args"

const schema = {
  type: "object",
  required: ["query"],
  properties: {
    query: { type: "string" },
    limit: { type: "integer", default: 10 },
    ratio: { type: "number" },
    dry: { type: "boolean" },
    tone: { type: "string", enum: ["formal", "casual"] },
    level: { enum: [1, 2] },
    tags: { type: "array", items: { type: "string" } },
    note: { type: ["string", "null"] },
  },
}

const values = (args: string) => {
  const parsed = parseInputArgs(args, schema)
  return parsed.ok ? parsed.values : parsed.error
}

describe("splitInputArgs", () => {
  it.each([
    ["Daily Digest", "Daily Digest", ""],
    ["Daily Digest --query AI news", "Daily Digest", "--query AI news"],
    ["wf_1 --", "wf_1", "--"],
    ["--query x", "", "--query x"],
    // Dashes that are part of a name do not start a flag.
    ["Report -- weekly", "Report -- weekly", ""],
    ["pre--release", "pre--release", ""],
  ])("splits %j", (line, target, args) => {
    expect(splitInputArgs(line)).toEqual({ target, args })
  })
})

describe("parseInputArgs", () => {
  it("reads a value up to the next flag, by the field's type", () => {
    expect(
      values(
        '--query today\'s AI news --limit 5 --ratio -0.5 --dry --tone casual --level 2 --tags ["a","b"] --note hi'
      )
    ).toEqual({
      query: "today's AI news",
      limit: 5,
      ratio: -0.5,
      dry: true,
      tone: "casual",
      level: 2,
      tags: ["a", "b"],
      note: "hi",
    })
  })

  it("keeps defaults, and lets the line and `=` replace them", () => {
    expect(values("--query a")).toEqual({ query: "a", limit: 10 })
    expect(values("--query=a b --limit=3 --dry=false")).toEqual({
      query: "a b",
      limit: 3,
      dry: false,
    })
  })

  it("takes a quoted value whole, and leaves other quotes in the text", () => {
    expect(values('--query "say \\"hi\\" --now" --limit 1')).toMatchObject({
      query: 'say "hi" --now',
      limit: 1,
    })
    expect(values("--query 'a --b'")).toMatchObject({ query: "a --b" })
    expect(values('--query ""')).toMatchObject({ query: "" })
    expect(values('--query "a" and "b"')).toMatchObject({ query: '"a" and "b"' })
    expect(values("--query a -- b")).toMatchObject({ query: "a -- b" })
  })

  it("names what is wrong with a flag instead of dropping it", () => {
    expect(values("--qurey x")).toEqual({
      code: "unknown-input",
      name: "qurey",
      known: Object.keys(schema.properties),
    })
    expect(values("--query x --topic y")).toMatchObject({ code: "unknown-input", name: "topic" })
    expect(values("--query --limit 1")).toEqual({ code: "missing-value", name: "query" })
    expect(values("--limit 1.5")).toEqual({
      code: "wrong-type",
      name: "limit",
      expected: "integer",
    })
    expect(values("--ratio x")).toMatchObject({ code: "wrong-type", name: "ratio" })
    expect(values("--dry yes")).toMatchObject({ code: "wrong-type", name: "dry" })
    expect(values("--tags {}")).toMatchObject({ code: "wrong-type", name: "tags" })
    expect(values("--tags [")).toMatchObject({ code: "wrong-type", name: "tags" })
    expect(values("--tone loud")).toEqual({
      code: "not-an-option",
      name: "tone",
      options: ["formal", "casual"],
    })
  })

  it("is complete once the line gives something and nothing required is missing", () => {
    const state = (args: string, from: Record<string, unknown> = schema) => {
      const parsed = parseInputArgs(args, from)
      return parsed.ok ? [parsed.complete, parsed.missing] : parsed.error.code
    }
    expect(state("")).toEqual([false, ["query"]])
    expect(state("--limit 1")).toEqual([false, ["query"]])
    expect(state("--query x")).toEqual([true, []])
    // `--` says "start without the optional ones"; it cannot waive a required one.
    const optional = { ...schema, required: [] }
    expect(state("", optional)).toEqual([false, []])
    expect(state("--", optional)).toEqual([true, []])
    expect(state("--", schema)).toEqual([false, ["query"]])
    expect(state("--", {})).toEqual([true, []])
    expect(state("--query x", {})).toBe("unknown-input")
  })

  it("says where a nested value does not fit", () => {
    expect(values("--tags [1]")).toMatchObject({
      code: "does-not-fit",
      name: "tags",
      detail: expect.stringContaining("tags.0"),
    })
  })
})

it("leaves a default that breaks its own schema to the form", () => {
  const broken = { type: "object", properties: { limit: { type: "integer", default: "ten" } } }
  expect(parseInputArgs("--", broken)).toMatchObject({ ok: true, complete: false })
})

describe("formatInputArgs", () => {
  it("writes a line that reads back as the same values", () => {
    const filled = {
      query: 'a "b" --c \\ d',
      limit: 5,
      dry: false,
      tone: "formal",
      level: 1,
      tags: ["x --y", "z"],
      note: "'quoted'",
    }
    const texts = Object.fromEntries(
      Object.entries(filled).map(([name, value]) => [name, inputText(value)])
    )
    expect(values(formatInputArgs(texts))).toEqual(filled)
  })

  it("leaves blank fields out, and still says the form was answered", () => {
    expect(formatInputArgs({ query: "x", note: "  " })).toBe("--query x")
    expect(formatInputArgs({ note: "" })).toBe("--")
  })
})
