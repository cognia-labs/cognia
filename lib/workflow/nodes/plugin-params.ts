/**
 * The params contract of a plugin-contributed node or trigger: the JSON Schema
 * (draft-07) the plugin registered as `paramsSchema`.
 *
 * One reading of that schema serves every place that judges the params:
 *
 * - `"authored"`: what the author wrote, checked by the inspector, the
 *   diagnostics and publishing. A value that holds an expression has no type
 *   yet, so it is left to the run.
 * - `"resolved"`: what the step is about to receive, after expressions.
 *
 * `format` is a form hint (`textarea`, `expression`, `password`, …), so it is
 * not a constraint here.
 */

import { Validator, type Schema, type ValidationError } from "jsonschema"
import type {
  FieldError,
  NodeValidationResult,
} from "@cognia/plugin-contract/lib/workflow/nodes/validate-params"
import { draft07SchemaError } from "@cognia/plugin-contract/lib/plugin/library/schema"

export type PluginParamsStage = "authored" | "resolved"

/** Constraints newer than draft-07, which the validator reads past. */
const LATER_DRAFT_CONSTRAINTS = new Set([
  "dependentRequired",
  "dependentSchemas",
  "maxContains",
  "minContains",
  "prefixItems",
  "unevaluatedItems",
  "unevaluatedProperties",
])

/** Keywords whose value is data, not a schema. */
const DATA_KEYWORDS = new Set(["const", "default", "enum", "examples"])

/** Keywords whose value maps names to schemas. */
const NAMED_SCHEMAS = new Set([
  "$defs",
  "definitions",
  "dependencies",
  "patternProperties",
  "properties",
])

/** Failures that depend on an object's or array's shape, not on its values. */
const SHAPE_KEYWORDS = new Set([
  "additionalProperties",
  "dependencies",
  "maxItems",
  "maxProperties",
  "minItems",
  "minProperties",
  "propertyNames",
  "required",
  "type",
])

/** Each `paramsSchema` problem a plugin author has to know about. */
export function pluginParamsSchemaProblems(schema: Record<string, unknown>): string[] {
  const invalid = draft07SchemaError(schema)
  if (invalid) return [invalid]
  const unenforced: string[] = []
  const walk = (value: unknown, path: string): void => {
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${path}/${index}`))
      return
    }
    if (!value || typeof value !== "object") return
    for (const [keyword, child] of Object.entries(value)) {
      if (LATER_DRAFT_CONSTRAINTS.has(keyword)) unenforced.push(`${path}/${keyword}`)
      if (DATA_KEYWORDS.has(keyword)) continue
      if (NAMED_SCHEMAS.has(keyword) && child && typeof child === "object") {
        for (const [name, named] of Object.entries(child)) {
          walk(named, `${path}/${keyword}/${name}`)
        }
        continue
      }
      walk(child, `${path}/${keyword}`)
    }
  }
  walk(schema, "#")
  return unenforced.map((location) => `${location} is not a draft-07 keyword and is not enforced`)
}

/** Judge `params` against the schema its plugin registered. */
export function validatePluginParams(
  schema: Record<string, unknown>,
  params: Record<string, unknown>,
  stage: PluginParamsStage
): NodeValidationResult {
  const validator = new Validator()
  validator.attributes.format = () => null as never
  let errors: ValidationError[]
  try {
    errors = validator.validate(params, schema as Schema).errors
  } catch (error) {
    return {
      fields: { _root: { key: "invalid" } },
      summary: [
        `_root: the plugin's params schema cannot be evaluated: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ],
      hasErrors: true,
    }
  }
  const fields: Record<string, FieldError> = {}
  const summary: string[] = []
  for (const error of errors) {
    if (stage === "authored" && awaitsExpression(error)) continue
    const field = failingField(error)
    fields[field] ??= toFieldError(error)
    const where = error.path.length > 1 ? error.path.join(".") : field
    summary.push(`${where}: ${error.message}`)
  }
  return { fields, summary, hasErrors: summary.length > 0 }
}

/** Whether the failure is about a value an expression will only produce at run time. */
function awaitsExpression(error: ValidationError): boolean {
  if (typeof error.instance === "string") return holdsExpression(error.instance)
  return !SHAPE_KEYWORDS.has(error.name) && holdsExpression(error.instance)
}

function holdsExpression(value: unknown): boolean {
  if (typeof value === "string") return value.includes("{{")
  if (Array.isArray(value)) return value.some(holdsExpression)
  return !!value && typeof value === "object" && Object.values(value).some(holdsExpression)
}

/** The top-level field the form shows the failure on. */
function failingField(error: ValidationError): string {
  if (error.path.length > 0) return String(error.path[0])
  const names = error.name === "required" || error.name === "additionalProperties"
  return names && typeof error.argument === "string" ? error.argument : "_root"
}

function toFieldError(error: ValidationError): FieldError {
  const limit = Number(error.argument)
  switch (error.name) {
    case "required":
      return { key: "required" }
    case "additionalProperties":
      return { key: "unknownField" }
    case "type":
      return { key: "invalidType", params: { expected: [error.argument].flat().join(" / ") } }
    case "enum":
      return { key: "allowedValues", params: { values: [error.argument].flat().join(", ") } }
    case "pattern":
      return { key: "invalidFormat" }
    case "minimum":
      return { key: "minValue", params: { min: limit } }
    case "maximum":
      return { key: "maxValue", params: { max: limit } }
    case "exclusiveMinimum":
      return { key: "aboveValue", params: { min: limit } }
    case "exclusiveMaximum":
      return { key: "belowValue", params: { max: limit } }
    case "minLength":
      return { key: "minLength", params: { min: limit } }
    case "maxLength":
      return { key: "maxLength", params: { max: limit } }
    case "minItems":
      return { key: "minItems", params: { min: limit } }
    case "maxItems":
      return { key: "maxItems", params: { max: limit } }
    default:
      return { key: "invalid" }
  }
}
