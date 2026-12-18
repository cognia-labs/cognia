import {
  isValidPluginId,
  isValidPluginVersion,
  parsePluginConfigEnvReference,
  PLUGIN_CONFIG_KEYCHAIN_REFERENCE,
  validatePluginConfig,
} from "./basic-validation"

describe("basic plugin validation", () => {
  it("validates plugin ids and rejects reserved directory names", () => {
    expect(isValidPluginId("cognia-sample")).toBe(true)
    expect(isValidPluginId("a")).toBe(true)
    expect(isValidPluginId(".host-state")).toBe(false)
    expect(isValidPluginId("_backups")).toBe(false)
    expect(isValidPluginId("Bad_Id")).toBe(false)
    expect(isValidPluginId("a".repeat(129))).toBe(false)
  })

  it("validates strict trimmed semver plugin versions", () => {
    expect(isValidPluginVersion("1.2.3")).toBe(true)
    expect(isValidPluginVersion("0.1.0-alpha.1")).toBe(true)
    expect(isValidPluginVersion("v1.2.3")).toBe(false)
    expect(isValidPluginVersion(" 1.2.3")).toBe(false)
    expect(isValidPluginVersion("not-a-version")).toBe(false)
  })

  it("validates plugin config schemas without loading the IDE manifest validator", () => {
    const schema = {
      type: "object" as const,
      required: ["endpoint"],
      properties: {
        endpoint: { type: "string" as const, minLength: 4 },
        retries: { type: "integer" as const, minimum: 0, maximum: 5 },
      },
    }
    expect(validatePluginConfig({ endpoint: "https://example.com", retries: 2 }, schema)).toEqual({
      valid: true,
      errors: [],
      warnings: [],
    })
    const invalid = validatePluginConfig({ retries: 1.5, extra: true }, schema)
    expect(invalid.valid).toBe(false)
    expect(invalid.errors.map((e) => e.code)).toEqual(["required", "invalid_type"])
    expect(invalid.warnings).toEqual(["Unknown config field: extra"])
  })
})

it("reports malformed schema patterns as validation errors", () => {
  const result = validatePluginConfig(
    { field: "sample" },
    { type: "object", properties: { field: { type: "string", pattern: "[" } } }
  )
  expect(result.valid).toBe(false)
  expect(result.errors).toEqual([expect.objectContaining({ field: "field", code: "pattern" })])
})

describe("config value references", () => {
  it("parses only well-formed $ENV references", () => {
    expect(parsePluginConfigEnvReference("$ENV:OPENAI_API_KEY")).toBe("OPENAI_API_KEY")
    expect(parsePluginConfigEnvReference("$ENV:_private1")).toBe("_private1")
    expect(parsePluginConfigEnvReference("$ENV:1BAD")).toBeNull()
    expect(parsePluginConfigEnvReference("$ENV:")).toBeNull()
    expect(parsePluginConfigEnvReference(" $ENV:KEY")).toBeNull()
    expect(parsePluginConfigEnvReference("prefix $ENV:KEY")).toBeNull()
    expect(parsePluginConfigEnvReference("$ENV:KEY-WITH-DASH")).toBeNull()
    expect(parsePluginConfigEnvReference(42)).toBeNull()
  })

  const schema = {
    type: "object" as const,
    properties: {
      apiKey: { type: "string" as const, secret: true, pattern: "^sk-", minLength: 10 },
      endpoint: { type: "string" as const, format: "url" as const, pattern: "^https://" },
      region: { type: "string" as const, enum: ["eu", "us"] },
      plain: { type: "string" as const, pattern: "^ok$" },
    },
  }

  it("skips format checks for an environment reference on any string field", () => {
    const result = validatePluginConfig(
      { apiKey: "$ENV:KEY", endpoint: "$ENV:ENDPOINT", region: "$ENV:REGION" },
      schema
    )
    expect(result).toEqual({ valid: true, errors: [], warnings: [] })
  })

  it("accepts the keychain stand-in only on secret fields", () => {
    expect(validatePluginConfig({ apiKey: PLUGIN_CONFIG_KEYCHAIN_REFERENCE }, schema).valid).toBe(
      true
    )
    const literal = validatePluginConfig({ plain: PLUGIN_CONFIG_KEYCHAIN_REFERENCE }, schema)
    expect(literal.errors).toEqual([expect.objectContaining({ field: "plain", code: "pattern" })])
  })

  it("still type-checks a reference against a non-string field", () => {
    const result = validatePluginConfig(
      { count: "$ENV:COUNT" },
      { type: "object", properties: { count: { type: "number" } } }
    )
    expect(result.errors).toEqual([expect.objectContaining({ code: "invalid_type" })])
  })
})
