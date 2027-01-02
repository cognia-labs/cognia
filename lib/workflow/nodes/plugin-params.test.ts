import { pluginParamsSchemaProblems, validatePluginParams } from "./plugin-params"

const schema = {
  type: "object",
  required: ["mode", "retries"],
  additionalProperties: false,
  properties: {
    mode: { type: "string", enum: ["fast", "safe"] },
    retries: { type: "integer", minimum: 0, exclusiveMaximum: 5 },
    query: { type: "string", minLength: 2, maxLength: 4, pattern: "^a" },
    tags: { type: "array", minItems: 1, maxItems: 2, items: { type: "string" } },
    target: {
      type: "object",
      required: ["host"],
      properties: { host: { type: "string" }, port: { type: "number", exclusiveMinimum: 0 } },
    },
    homepage: { type: "string", format: "uri" },
  },
}
const valid = { mode: "fast", retries: 1 }

const fieldsOf = (params: Record<string, unknown>, stage: "authored" | "resolved" = "resolved") =>
  validatePluginParams(schema, params, stage).fields

it("checks a plugin schema and local references on WebViews with opaque custom schemes", () => {
  const NativeURL = globalThis.URL
  const params = {
    type: "object",
    definitions: { count: { type: "integer", minimum: 1 } },
    properties: { retries: { $ref: "#/definitions/count" } },
  }
  try {
    globalThis.URL = class extends NativeURL {
      constructor(input: string | URL, base?: string | URL) {
        super(input, base === "resolve://" ? undefined : base)
      }
    }
    expect(pluginParamsSchemaProblems(params)).toEqual([])
    expect(pluginParamsSchemaProblems({ type: "unknown" })).toEqual([
      expect.stringContaining("Invalid draft-07 schema"),
    ])
    expect(validatePluginParams(params, { retries: 2 }, "resolved").hasErrors).toBe(false)
    expect(validatePluginParams(params, { retries: 0 }, "resolved").fields).toHaveProperty(
      "retries"
    )
  } finally {
    globalThis.URL = NativeURL
  }
})

describe("validatePluginParams", () => {
  it("accepts params that match the schema", () => {
    expect(
      validatePluginParams(
        schema,
        { ...valid, query: "abc", tags: ["x"], target: { host: "h", port: 1 } },
        "resolved"
      )
    ).toEqual({ fields: {}, summary: [], hasErrors: false })
  })

  it.each([
    ["a missing field", { mode: "fast" }, "retries", { key: "required" }],
    ["an unresolved field", { ...valid, retries: undefined }, "retries", { key: "required" }],
    ["a field nobody declared", { ...valid, extra: 1 }, "extra", { key: "unknownField" }],
    [
      "a value outside the enum",
      { ...valid, mode: "slow" },
      "mode",
      { key: "allowedValues", params: { values: "fast, safe" } },
    ],
    [
      "the wrong type",
      { ...valid, retries: "1" },
      "retries",
      { key: "invalidType", params: { expected: "integer" } },
    ],
    [
      "a number under the minimum",
      { ...valid, retries: -1 },
      "retries",
      { key: "minValue", params: { min: 0 } },
    ],
    [
      "a number at the exclusive maximum",
      { ...valid, retries: 5 },
      "retries",
      { key: "belowValue", params: { max: 5 } },
    ],
    [
      "text that is too short",
      { ...valid, query: "a" },
      "query",
      { key: "minLength", params: { min: 2 } },
    ],
    [
      "text that is too long",
      { ...valid, query: "aaaaa" },
      "query",
      { key: "maxLength", params: { max: 4 } },
    ],
    ["text off the pattern", { ...valid, query: "bcd" }, "query", { key: "invalidFormat" }],
    ["too few items", { ...valid, tags: [] }, "tags", { key: "minItems", params: { min: 1 } }],
    [
      "too many items",
      { ...valid, tags: ["a", "b", "c"] },
      "tags",
      { key: "maxItems", params: { max: 2 } },
    ],
    [
      "a bad item, on its field",
      { ...valid, tags: [1] },
      "tags",
      { key: "invalidType", params: { expected: "string" } },
    ],
    [
      "a nested missing field, on its field",
      { ...valid, target: {} },
      "target",
      { key: "required" },
    ],
    [
      "a nested number at its exclusive minimum",
      { ...valid, target: { host: "h", port: 0 } },
      "target",
      { key: "aboveValue", params: { min: 0 } },
    ],
  ])("reports %s", (_what, params, field, error) => {
    expect(fieldsOf(params)).toEqual({ [field]: error })
  })

  it("names the exact place of a nested failure in the summary", () => {
    expect(
      validatePluginParams(schema, { ...valid, target: { host: 1 } }, "resolved").summary
    ).toEqual(["target.host: is not of a type(s) string"])
  })

  it("treats format as a form hint", () => {
    expect(fieldsOf({ ...valid, homepage: "not a uri" })).toEqual({})
  })

  it("leaves what an expression will produce to the run", () => {
    const authored = {
      mode: "{{ $trigger.payload.mode }}",
      retries: "{{ $trigger.payload.retries }}",
      tags: ["{{ $trigger.payload.tag }}"],
      target: { host: "{{ $trigger.payload.host }}", port: "{{ $trigger.payload.port }}" },
    }
    expect(fieldsOf(authored, "authored")).toEqual({})
    // The same text as a resolved value is just a wrong value.
    expect(Object.keys(fieldsOf(authored)).sort()).toEqual(["mode", "retries", "target"])
  })

  it("still judges the shape around an expression", () => {
    expect(
      fieldsOf({ mode: "{{ $trigger.payload.mode }}", target: { port: "{{ $x }}" } }, "authored")
    ).toEqual({ retries: { key: "required" }, target: { key: "required" } })
  })

  it("does not decide a combined schema while an expression is open", () => {
    const either = {
      type: "object",
      anyOf: [{ properties: { a: { const: 1 } } }, { properties: { a: { const: 2 } } }],
    }
    expect(validatePluginParams(either, { a: "{{ $x }}" }, "authored").hasErrors).toBe(false)
    expect(validatePluginParams(either, { a: 3 }, "authored").fields).toEqual({
      _root: { key: "invalid" },
    })
  })

  it("follows references inside the schema and fails on one that leads nowhere", () => {
    const withRef = (target: string) => ({
      type: "object",
      properties: { on: { $ref: target } },
      definitions: { flag: { type: "boolean" } },
    })
    expect(
      validatePluginParams(withRef("#/definitions/flag"), { on: "yes" }, "resolved").fields
    ).toEqual({ on: { key: "invalidType", params: { expected: "boolean" } } })
    expect(validatePluginParams(withRef("#/definitions/gone"), { on: true }, "resolved")).toEqual({
      fields: { _root: { key: "invalid" } },
      summary: [expect.stringContaining("params schema cannot be evaluated")],
      hasErrors: true,
    })
  })
})

describe("pluginParamsSchemaProblems", () => {
  it("has nothing to say about a draft-07 schema or a form hint", () => {
    expect(
      pluginParamsSchemaProblems({
        ...schema,
        properties: { ...schema.properties, prefixItems: { type: "string", "x-widget": "code" } },
      })
    ).toEqual([])
  })

  it("names constraints newer than draft-07, wherever they are", () => {
    expect(
      pluginParamsSchemaProblems({
        type: "object",
        dependentRequired: { a: ["b"] },
        properties: { list: { type: "array", prefixItems: [{ type: "string" }] } },
        default: { unevaluatedProperties: false },
      })
    ).toEqual([
      expect.stringContaining("#/dependentRequired"),
      expect.stringContaining("#/properties/list/prefixItems"),
    ])
  })

  it("names a schema that is not one", () => {
    expect(pluginParamsSchemaProblems({ type: "object", required: "a" })).toEqual([
      expect.stringContaining("Invalid draft-07 schema"),
    ])
  })
})
