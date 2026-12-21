import { parseStrictJsonObjectBlock } from "./strict-json-ast"

describe("parseStrictJsonObjectBlock", () => {
  const opts = {
    blockKey: "review",
    documentName: "workspace.json",
    invalidDocumentCode: "invalid_doc" as const,
    duplicateKeyCode: "dup_key" as const,
  }

  it("returns present: false when the block is omitted", () => {
    expect(parseStrictJsonObjectBlock({ ...opts, source: '{"other": 1}' })).toEqual({
      ok: true,
      present: false,
      pointer: "/review",
    })
  })

  it("extracts a valid block value", () => {
    expect(parseStrictJsonObjectBlock({ ...opts, source: '{"review":{"strict":true}}' })).toEqual({
      ok: true,
      present: true,
      pointer: "/review",
      value: { strict: true },
    })
  })

  it("rejects duplicate keys inside the block and at top level", () => {
    const nested = parseStrictJsonObjectBlock({
      ...opts,
      source: '{"review":{"a":1,"a":2}}',
    })
    expect(nested.ok).toBe(false)
    if (!nested.ok) {
      expect(nested.problems[0]).toMatchObject({ code: "dup_key", pointer: "/review/a" })
    }

    const top = parseStrictJsonObjectBlock({
      ...opts,
      source: '{"review":{},"review":{}}',
    })
    expect(top.ok).toBe(false)
    if (!top.ok) {
      expect(top.problems[0]).toMatchObject({ code: "dup_key", pointer: "/review" })
    }
  })

  it("rejects comments and non-object roots", () => {
    expect(parseStrictJsonObjectBlock({ ...opts, source: '/* c */ {"review":{}}' }).ok).toBe(false)
    expect(parseStrictJsonObjectBlock({ ...opts, source: "[]" }).ok).toBe(false)
  })
})
