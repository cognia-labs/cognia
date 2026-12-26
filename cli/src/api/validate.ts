/**
 * Turn typed flags and `--data` into a request body, or refuse before sending.
 *
 * Every companion request schema is `additionalProperties: false` and the host
 * enforces it at runtime, so an unrecognised field is a guaranteed 422. The
 * generated index already knows the whole shape, which means the CLI can turn
 * that round trip into a local refusal that names the field it did not
 * recognise and the ones it did. The same is true of a missing required field
 * and of an enum the host would reject.
 */

import Ajv, { type ValidateFunction } from "ajv"
import fs from "node:fs"

import { GLOBAL_FLAG_NAMES } from "../cli/format"
import { resolveLocal } from "./paging"
import type { ApiCommandEntry, ApiCommandFlag } from "./types"

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

let validatorInstance: Ajv | null = null

function getValidator(): Ajv {
  if (validatorInstance) return validatorInstance
  const validator = new Ajv({ strict: false, allErrors: true, logger: false })
  validator.addFormat("uuid", UUID_RE)
  validator.addFormat("uri", {
    validate: (value: string) => {
      try {
        return Boolean(new URL(value).protocol)
      } catch {
        return false
      }
    },
  })
  validator.addFormat("date-time", {
    validate: (value: string) =>
      /^\d{4}-\d\d-\d\dT.+(?:Z|[+-]\d\d:\d\d)$/i.test(value) && Number.isFinite(Date.parse(value)),
  })
  for (const name of ["int64", "uint64", "uint32", "uint16", "uint", "int32"])
    validator.addFormat(name, {
      type: "number",
      validate: (value: number) =>
        Number.isSafeInteger(value) && (!name.startsWith("u") || value >= 0),
    })
  validator.addFormat("double", { type: "number", validate: Number.isFinite })
  validatorInstance = validator
  return validator
}
const compiled = new WeakMap<object, ValidateFunction>()

export function validateContract(
  entry: ApiCommandEntry,
  value: unknown,
  direction: "input" | "output" = "input"
): BodyRefusal | undefined {
  const schema = direction === "input" ? entry.inputSchema : entry.outputSchema
  if (!schema) return undefined
  let check = compiled.get(schema)
  if (!check) {
    check = getValidator().compile(schema)
    compiled.set(schema, check)
  }
  if (check(value)) return undefined
  return {
    ok: false,
    error: `${entry.name} violates its ${direction} schema`,
    details: check.errors?.map((error) => `${error.instancePath || "/"}: ${error.message}`),
    fix: [`cognia-agent api schema ${entry.name}`],
  }
}

export interface BodyRefusal {
  ok: false
  error: string
  details?: string[]
  fix: string[]
}

export interface BodyAccepted {
  ok: true
  body: Record<string, unknown>
}

export type BodyResult = BodyAccepted | BodyRefusal

/** Read `--data`: inline JSON, `@file`, or `-` for stdin. */
export interface DataSourceDeps {
  readFile?: (target: string) => string
  readStdin?: () => string
}

export function parseDataFlag(
  raw: string,
  deps: DataSourceDeps = {}
): { ok: true; value: unknown } | BodyRefusal {
  let text = raw
  try {
    if (raw === "-") {
      // Descriptor 0 rather than `process.stdin`, so a piped body is read
      // synchronously and the caller stays a plain function.
      const readStdin = deps.readStdin ?? (() => fs.readFileSync(0, "utf8"))
      text = readStdin()
    } else if (raw.startsWith("@")) {
      const readFile = deps.readFile ?? ((target: string) => fs.readFileSync(target, "utf8"))
      text = readFile(raw.slice(1))
    }
  } catch (error) {
    return {
      ok: false,
      error: `cannot read --data ${raw}`,
      details: [error instanceof Error ? error.message : String(error)],
      fix: ["point --data at a readable file, or pass the JSON inline"],
    }
  }
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch (error) {
    return {
      ok: false,
      error: "--data is not valid JSON",
      details: [error instanceof Error ? error.message : String(error)],
      fix: ["pass a JSON object, or use @file to read one from disk"],
    }
  }
}

function coerce(
  flag: ApiCommandFlag,
  raw: string | boolean
): { value: unknown } | { error: string } {
  if (flag.nullable && raw === "null") return { value: null }
  if (flag.type === "boolean") {
    if (typeof raw === "boolean") return { value: raw }
    if (raw === "true") return { value: true }
    if (raw === "false") return { value: false }
    return { error: `--${flag.flag} takes true or false, got "${raw}"` }
  }
  if (typeof raw === "boolean") {
    return { error: `--${flag.flag} needs a value` }
  }
  if (flag.nullable && raw === "null") return { value: null }
  if (flag.type === "integer" || flag.type === "number") {
    const parsed = Number(raw)
    if (!Number.isFinite(parsed)) return { error: `--${flag.flag} takes a number, got "${raw}"` }
    if (flag.type === "integer" && !Number.isInteger(parsed)) {
      return { error: `--${flag.flag} takes a whole number, got "${raw}"` }
    }
    return { value: parsed }
  }
  if (flag.type === "json") {
    try {
      return { value: JSON.parse(raw) as unknown }
    } catch {
      return {
        error: `--${flag.flag} takes JSON (this field is an object or array), got "${raw}"`,
      }
    }
  }
  return { value: raw }
}

function nearestFlag(entry: ApiCommandEntry, name: string): string | undefined {
  const candidates = entry.flags.map((flag) => flag.flag).filter((flag) => flag.length > 0)
  let best: { flag: string; score: number } | undefined
  for (const candidate of candidates) {
    let shared = 0
    while (
      shared < candidate.length &&
      shared < name.length &&
      candidate[shared] === name[shared]
    ) {
      shared++
    }
    if (shared >= 3 && (!best || shared > best.score)) best = { flag: candidate, score: shared }
  }
  return best?.flag
}

export interface BuildBodyInput {
  entry: ApiCommandEntry
  /** The parsed flag map, globals included. */
  flags: Record<string, string | boolean>
  /** Already-parsed `--data`, when one was given. */
  data?: unknown
}

export function buildRequestBody(input: BuildBodyInput): BodyResult {
  const { entry, flags, data } = input

  if (data !== undefined && (typeof data !== "object" || data === null || Array.isArray(data))) {
    return {
      ok: false,
      error: "--data must be a JSON object, because a request body is a set of named fields",
      fix: [`cognia-agent api schema ${entry.name} --template`],
    }
  }

  const body: Record<string, unknown> = { ...((data as Record<string, unknown>) ?? {}) }
  const byFlag = new Map(
    entry.flags.filter((flag) => flag.flag.length > 0).map((flag) => [flag.flag, flag])
  )

  if (entry.bodyKind === "composed") {
    const stray = Object.keys(flags).filter(
      (name) => !GLOBAL_FLAG_NAMES.has(name) && !name.startsWith("_")
    )
    if (stray.length > 0) {
      return {
        ok: false,
        error: `${entry.name} takes alternative request shapes, so it has no per-field flags`,
        details: [`unused: ${stray.map((name) => `--${name}`).join(", ")}`],
        fix: [
          `pass the whole body with --data, e.g. cognia-agent api call ${entry.name} --data '{}'`,
        ],
      }
    }
    if (data === undefined) {
      return {
        ok: false,
        error: `${entry.name} needs --data`,
        details: ["its request body is a choice between shapes, which flags cannot express"],
        fix: [`cognia-agent api describe ${entry.name}`],
      }
    }
    return validateContract(entry, body) ?? { ok: true, body }
  }

  const unknown: string[] = []
  for (const [name, raw] of Object.entries(flags)) {
    if (GLOBAL_FLAG_NAMES.has(name)) continue
    const flag = byFlag.get(name)
    if (!flag) {
      unknown.push(name)
      continue
    }
    const coerced = coerce(flag, raw)
    if ("error" in coerced) {
      return {
        ok: false,
        error: coerced.error,
        ...(flag.enum ? { details: [`allowed: ${flag.enum.join(", ")}`] } : {}),
        fix: [`cognia-agent api describe ${entry.name}`],
      }
    }
    body[flag.name] = coerced.value
  }

  if (unknown.length > 0) {
    const suggestions = unknown
      .map((name) => {
        const near = nearestFlag(entry, name)
        return near
          ? `--${name} is not a field of ${entry.name} (did you mean --${near}?)`
          : undefined
      })
      .filter((line): line is string => line !== undefined)
    return {
      ok: false,
      error: `${entry.name} has no field for ${unknown.map((name) => `--${name}`).join(", ")}`,
      details: suggestions.length > 0 ? suggestions : undefined,
      fix: [
        `cognia-agent api describe ${entry.name}`,
        "the host rejects unknown fields outright, so this would have failed on the wire",
      ],
    }
  }

  // Enum membership, checked only for what the caller actually supplied. A
  // value that came in through --data gets the same check as one from a flag.
  for (const flag of entry.flags) {
    const value = body[flag.name]
    if (value === undefined) continue
    if (value === null && flag.nullable) continue
    if (flag.enum && typeof value === "string" && !flag.enum.includes(value)) {
      return {
        ok: false,
        error: `${flag.name} does not accept "${value}"`,
        details: [`allowed: ${flag.enum.join(", ")}`],
        fix: [`cognia-agent api describe ${entry.name}`],
      }
    }
  }

  const missing = entry.flags
    .filter((flag) => flag.required && body[flag.name] === undefined)
    .map((flag) => flag)
  if (missing.length > 0) {
    return {
      ok: false,
      error: `${entry.name} is missing ${missing.map((flag) => flag.name).join(", ")}`,
      fix: missing.map((flag) =>
        flag.flag.length > 0
          ? `pass --${flag.flag} <${flag.type}>`
          : `include "${flag.name}" in --data`
      ),
    }
  }

  for (const group of entry.requireOneOf ?? []) {
    if (group.some((name) => body[name] !== undefined)) continue
    // Both spellings make the same flag, and only one of the two owns it.
    const flag = entry.flags.find((candidate) => candidate.flag && group.includes(candidate.name))
    return {
      ok: false,
      error: `${entry.name} needs one of ${group.join(" or ")}`,
      details: ["these are alternative spellings of the same field"],
      fix: [
        flag
          ? `pass --${flag.flag} <${flag.type}>`
          : `include "${canonicalAlias(group)}" in --data`,
      ],
    }
  }

  return validateContract(entry, body) ?? { ok: true, body }
}

type Schema = Record<string, unknown>

function asSchema(value: unknown): Schema {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Schema)
    : {}
}

/** The spelling of an alias pair a template uses: the contract's camelCase one. */
function canonicalAlias(group: readonly string[]): string {
  return group.find((name) => !name.includes("_")) ?? group[0]!
}

/** The one-of-these alias groups a schema states (`allOf: [{ anyOf: [{ required: [a] }, …] }]`). */
function aliasGroups(schema: Schema): string[][] {
  if (!Array.isArray(schema.allOf)) return []
  return schema.allOf
    .map((branch) => asSchema(branch).anyOf)
    .filter(Array.isArray)
    .map((options) =>
      options.flatMap((option) => {
        const { required } = asSchema(option)
        return Array.isArray(required) && required.length === 1 ? [String(required[0])] : []
      })
    )
    .filter((names) => names.length > 1)
}

/** An empty value of the right type for one required field, within its bounds. */
function placeholder(raw: unknown, root: Schema, depth: number): unknown {
  const schema = resolveLocal(raw, root)
  if ("const" in schema) return schema.const
  if ("default" in schema) return schema.default
  if (Array.isArray(schema.enum)) return schema.enum.find((value) => value !== null) ?? null
  const type = Array.isArray(schema.type)
    ? schema.type.find((name) => name !== "null")
    : schema.type
  if (type === "string") return ""
  if (type === "boolean") return false
  if (type === "array") return []
  if (type === "integer" || type === "number") {
    const low = Number(schema.minimum ?? Number(schema.exclusiveMinimum ?? -Infinity) + 1)
    const high = Number(schema.maximum ?? Number(schema.exclusiveMaximum ?? Infinity) - 1)
    return Math.min(high, Math.max(low, 0))
  }
  const alternatives = schema.oneOf ?? schema.anyOf
  if (type === undefined && Array.isArray(alternatives)) {
    const first = alternatives.find((option) => resolveLocal(option, root).type !== "null")
    return placeholder(first, root, depth)
  }
  // A recursive shape stops at an empty container instead of nesting forever.
  return depth > 6 ? {} : requiredBody(schema, root, depth + 1)
}

/** The fields a body must carry, taking the first shape of one that has alternatives. */
function requiredBody(raw: unknown, root: Schema, depth = 0): Record<string, unknown> {
  const schema = resolveLocal(raw, root)
  const alternatives = schema.oneOf ?? schema.anyOf
  const branch = Array.isArray(alternatives) ? resolveLocal(alternatives[0], root) : {}
  const properties = { ...asSchema(schema.properties), ...asSchema(branch.properties) }
  const names = new Set(
    [schema.required, branch.required].flatMap((names) => (Array.isArray(names) ? names : []))
  )
  // Only one spelling of an alias pair belongs in a template. Sending both is
  // not wrong, but it invites editing one and forgetting the other.
  for (const group of [...aliasGroups(schema), ...aliasGroups(branch)])
    if (!group.some((name) => names.has(name))) names.add(canonicalAlias(group))
  const body: Record<string, unknown> = {}
  for (const name of [...Object.keys(properties), ...names])
    if (names.has(name) && !(name in body)) body[name] = placeholder(properties[name], root, depth)
  return body
}

/**
 * A fillable request body for `api schema --template`: every field the call
 * needs, each with an empty value of its type. A field that may be left out is
 * left out ({@link optionalFields} names them), because a made-up value for it
 * would be sent as if the caller had chosen it.
 */
export function requestTemplate(entry: ApiCommandEntry): Record<string, unknown> {
  const schema = entry.inputSchema ?? {}
  return requiredBody(schema, schema)
}

/** The fields {@link requestTemplate} leaves for the caller to add, one spelling each. */
export function optionalFields(entry: ApiCommandEntry): string[] {
  const template = requestTemplate(entry)
  const groups = entry.requireOneOf ?? []
  return entry.flags
    .map((flag) => flag.name)
    .filter((name) => !(name in template) && !groups.some((group) => group.includes(name)))
}

export interface OutputCoverage {
  /**
   * What `--strict-output` can check: `fields` when the whole result is typed,
   * `partial` when some of it is left open, `open` when all of it is.
   */
  level: "fields" | "partial" | "open"
  /** Why the open parts are open, in the contract's own words. */
  reasons: string[]
}

/** How much of a command's result its contract describes. */
export function outputCoverage(entry: ApiCommandEntry): OutputCoverage {
  const schema = entry.outputSchema ?? {}
  const reasons = new Set<string>()
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit)
    if (value === null || typeof value !== "object") return
    for (const [key, child] of Object.entries(value)) {
      if (key === "x-cognia-opaque-reason" && typeof child === "string") reasons.add(child)
      else visit(child)
    }
  }
  visit(schema)
  const open = Object.keys(schema).length === 0 || "x-cognia-opaque-reason" in schema
  return {
    level: open ? "open" : reasons.size > 0 ? "partial" : "fields",
    reasons: [...reasons],
  }
}
