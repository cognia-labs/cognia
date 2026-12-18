/**
 * Lightweight plugin ID, version, and config-value validators.
 *
 * Kept separate from `./validation` so callers that only check an ID, semver,
 * or config object never drag the 10 MB standalone IDE manifest schema
 * validator into the root/chat bundle.
 */

import { valid } from "semver"
import type { PluginConfigProperty, PluginConfigSchema } from "../../../types/plugin"

export interface ValidationError {
  field: string
  code: string
  message: string
}

export interface ConfigValidationResult {
  valid: boolean
  errors: ValidationError[]
  warnings: string[]
}

export const PLUGIN_ID_PATTERN = /^[a-z0-9]([a-z0-9-_.]*[a-z0-9])?$/

export const RESERVED_PLUGIN_IDS = new Set([".host-state", "_marketplace_cache", "_backups"])

export const MAX_PLUGIN_ID_LENGTH = 128

/** The plugin id rule every manifest is held to; exported so packagers apply the same one. */
export function isValidPluginId(id: string): boolean {
  return (
    id.length <= MAX_PLUGIN_ID_LENGTH && PLUGIN_ID_PATTERN.test(id) && !RESERVED_PLUGIN_IDS.has(id)
  )
}

/** The manifest `version` rule, for code that validates plugin versions outside a manifest. */
export function isValidPluginVersion(version: string): boolean {
  return /^\d/.test(version) && version === version.trim() && valid(version) !== null
}

/** Bounds for `manifest.configTest.timeoutMs`, in milliseconds. */
export const CONFIG_TEST_TIMEOUT_MS = { min: 1000, max: 120_000, default: 15_000 } as const

/**
 * The value a saved config holds in place of a secret the host keeps in the OS
 * keychain. It means "set, stored elsewhere", never the secret itself, and is
 * only meaningful on a `secret: true` field.
 */
export const PLUGIN_CONFIG_KEYCHAIN_REFERENCE = "$KEYCHAIN"

/** `$ENV:NAME`, with `NAME` a portable environment variable name. */
const PLUGIN_CONFIG_ENV_REFERENCE = /^\$ENV:([A-Za-z_][A-Za-z0-9_]*)$/

/**
 * The environment variable a `$ENV:NAME` config value refers to, or null when
 * `value` is not such a reference. Whether the host resolves it is the host's
 * decision (only references the person typed, on the desktop); this only
 * reads the syntax.
 */
export function parsePluginConfigEnvReference(value: unknown): string | null {
  if (typeof value !== "string") return null
  const match = PLUGIN_CONFIG_ENV_REFERENCE.exec(value)
  return match ? match[1] : null
}

/**
 * True when a saved string stands for a value kept elsewhere: an environment
 * reference anywhere, or the keychain stand-in on a secret field. Format
 * checks (length, pattern, enum) describe the real value, so they do not
 * apply to the reference.
 */
function isConfigReference(value: string, schema: PluginConfigProperty): boolean {
  if (parsePluginConfigEnvReference(value) !== null) return true
  return schema.secret === true && value === PLUGIN_CONFIG_KEYCHAIN_REFERENCE
}

export function validatePluginConfig(
  config: Record<string, unknown>,
  schema?: PluginConfigSchema
): ConfigValidationResult {
  const errors: ValidationError[] = []
  const warnings: string[] = []

  // If no schema provided, any config is valid
  if (!schema) {
    return { valid: true, errors: [], warnings: [] }
  }

  // Check required fields
  if (schema.required) {
    for (const required of schema.required) {
      if (config[required] === undefined) {
        errors.push({
          field: required,
          code: "required",
          message: `Missing required config field: ${required}`,
        })
      }
    }
  }

  // Validate each property
  for (const [key, value] of Object.entries(config)) {
    const propSchema = schema.properties[key]
    if (!propSchema) {
      warnings.push(`Unknown config field: ${key}`)
      continue
    }

    const propErrors = validateConfigValueWithErrors(key, value, propSchema)
    errors.push(...propErrors)
  }

  return { valid: errors.length === 0, errors, warnings }
}

function validateConfigValueWithErrors(
  name: string,
  value: unknown,
  schema: PluginConfigProperty
): ValidationError[] {
  const errors: ValidationError[] = []

  // Type check. "integer" accepts a JS number whose value is a whole number;
  // everything else maps 1:1 onto the JS runtime type tag.
  const actualType = Array.isArray(value) ? "array" : typeof value
  const expectedRuntimeType = schema.type === "integer" ? "number" : schema.type
  if (actualType !== expectedRuntimeType) {
    errors.push({
      field: name,
      code: "invalid_type",
      message: `Config field "${name}" expected type "${schema.type}" but got "${actualType}"`,
    })
    return errors
  }
  if (schema.type === "integer" && typeof value === "number" && !Number.isInteger(value)) {
    errors.push({
      field: name,
      code: "invalid_type",
      message: `Config field "${name}" must be an integer`,
    })
  }

  if (schema.type === "string" && typeof value === "string" && isConfigReference(value, schema)) {
    return errors
  }

  // Enum check
  if (schema.enum && !schema.enum.includes(value)) {
    errors.push({
      field: name,
      code: "enum",
      message: `Config field "${name}" value must be one of: ${schema.enum.join(", ")}`,
    })
  }

  // String validations
  if (schema.type === "string" && typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push({
        field: name,
        code: "minLength",
        message: `Config field "${name}" must be at least ${schema.minLength} characters`,
      })
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push({
        field: name,
        code: "maxLength",
        message: `Config field "${name}" must be at most ${schema.maxLength} characters`,
      })
    }
    if (schema.pattern) {
      let regex: RegExp | undefined
      try {
        regex = new RegExp(schema.pattern)
      } catch {
        errors.push({
          field: name,
          code: "pattern",
          message: `Config field "${name}" has an invalid schema pattern`,
        })
      }
      if (regex && !regex.test(value)) {
        errors.push({
          field: name,
          code: "pattern",
          message: `Config field "${name}" does not match pattern: ${schema.pattern}`,
        })
      }
    }
  }

  // Number validations (apply to both "number" and "integer")
  if ((schema.type === "number" || schema.type === "integer") && typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push({
        field: name,
        code: "minimum",
        message: `Config field "${name}" must be at least ${schema.minimum}`,
      })
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push({
        field: name,
        code: "maximum",
        message: `Config field "${name}" must be at most ${schema.maximum}`,
      })
    }
  }

  // Array validations
  if (schema.type === "array" && Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i++) {
      const itemErrors = validateConfigValueWithErrors(`${name}[${i}]`, value[i], schema.items)
      errors.push(...itemErrors)
    }
  }

  // Object validations
  if (
    schema.type === "object" &&
    typeof value === "object" &&
    value !== null &&
    schema.properties
  ) {
    for (const [key, propSchema] of Object.entries(schema.properties)) {
      const propValue = (value as Record<string, unknown>)[key]
      if (propValue !== undefined) {
        const propErrors = validateConfigValueWithErrors(`${name}.${key}`, propValue, propSchema)
        errors.push(...propErrors)
      }
    }
  }

  return errors
}
