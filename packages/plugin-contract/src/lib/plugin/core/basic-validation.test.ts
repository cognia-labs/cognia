import { isValidPluginId, isValidPluginVersion, validatePluginConfig } from "./basic-validation"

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
