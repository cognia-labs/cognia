// Generate the CLI's API command index from the frozen protocol contracts.
//
// The index is what turns `cognia-agent api …` and the derived `<group>
// <action>` commands into a complete, typed surface over the host command
// plane. It joins three generated sources, none of which is edited by hand:
//
//   - protocol/companion-commands.json ...... target/capability/risk/approval
//   - docs/api/headless-service-api.openapi.yaml ... /internal/_rpc request schemas
//   - docs/api/mobile-companion-api.openapi.yaml ... /api/_rpc request schemas
//
// Both specs are themselves produced by `pnpm companion-api:gen`, which fails
// if any RPC would fall back to a generic request shape. That is what lets the
// CLI validate a call locally instead of discovering a 422 on the wire.
//
// Usage:
//   node scripts/build/gen-cli-api-index.mjs           # write
//   node scripts/build/gen-cli-api-index.mjs --check   # fail on drift

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import YAML from "yaml"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const OUT = path.join(root, "cli/src/api/generated/command-index.ts")
const SCHEMA_VERSION = 1

const HEADLESS_SPEC = "docs/api/headless-service-api.openapi.yaml"
const DEVICE_SPEC = "docs/api/mobile-companion-api.openapi.yaml"
const HEADLESS_PREFIX = "/internal/_rpc/"
const DEVICE_PREFIX = "/api/_rpc/"

/** Flags the global parser owns. A field with one of these names keeps its
 *  schema name but is only reachable through `--data`, never as a bare flag,
 *  so `api call x --format y` can never be ambiguous. */
const RESERVED_FLAGS = new Set(
  Object.entries(JSON.parse(fs.readFileSync(path.join(root, "cli/src/cli/api-flags.json"), "utf8")))
    .filter(([, flag]) => !flag.fieldMayUse)
    .map(([name]) => name)
)

/** The value an RFC 6901 pointer (`#/a/b~1c`) names in `document`. */
function resolvePointer(document, pointer) {
  if (!pointer.startsWith("#/")) throw new Error(`unsupported schema reference: ${pointer}`)
  let value = document
  for (const segment of pointer.slice(2).split("/")) {
    const key = decodeURIComponent(segment).replaceAll("~1", "/").replaceAll("~0", "~")
    value = value !== null && typeof value === "object" && Object.hasOwn(value, key) ? value[key] : undefined
  }
  if (value === undefined) throw new Error(`unresolved schema reference: ${pointer}`)
  return value
}

/**
 * Lift one schema out of its specification so it compiles on its own.
 *
 * Every reference in a specification is a pointer from the document's root: to
 * a shared component, or, for a schema that carries its own recursive `$defs`,
 * back into the request body it sits in. Outside the document neither resolves,
 * so each target is copied under the result's `$defs` and the reference is
 * pointed there. A reference with no target fails the generation instead of
 * becoming a schema that accepts anything.
 */
export function standaloneSchema(schema, spec) {
  if (!schema || typeof schema !== "object") return {}
  const definitions = {}
  const names = new Map()
  const define = pointer => {
    const known = names.get(pointer)
    if (known) return known
    const base = pointer.split("/").at(-1)
    let name = base
    for (let copy = 2; name in definitions; copy++) name = `${base}_${copy}`
    names.set(pointer, name)
    definitions[name] = {}
    definitions[name] = rewrite(resolvePointer(spec, pointer))
    return name
  }
  const rewrite = value => {
    if (Array.isArray(value)) return value.map(rewrite)
    if (!value || typeof value !== "object") return value
    return Object.fromEntries(
      Object.entries(value)
        // Whatever refers to these is pointed at its own copy above.
        .filter(([key, child]) => !(key === "$defs" && child && typeof child === "object"))
        .map(([key, child]) => [
          key,
          key === "$ref" && typeof child === "string" ? `#/$defs/${define(child)}` : rewrite(child),
        ])
    )
  }
  const result = rewrite(schema)
  return Object.keys(definitions).length ? { ...result, $defs: definitions } : result
}

/** `sessionId` -> `session-id`, `session_id` -> `session-id`, `a2uiEnabled` -> `a2ui-enabled`. */
export function toFlagName(property) {
  return property
    .replace(/_/g, "-")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
    .toLowerCase()
}

/** `plugin_backup_create` -> { group: "plugin", action: "backup-create" }. */
export function splitCommandName(name) {
  const cut = name.indexOf("_")
  if (cut < 0) return { group: name, action: "" }
  return { group: name.slice(0, cut), action: name.slice(cut + 1).replace(/_/g, "-") }
}

function firstLine(text) {
  if (typeof text !== "string") return undefined
  const line = text.replace(/\s+/g, " ").trim()
  return line.length > 0 ? line.slice(0, 160) : undefined
}

/** JSON Schema `type` may be a union with "null" (the "explicit null clears it"
 *  pattern the manifest leans on). Reduce it to one CLI-facing kind. */
function flagType(schema) {
  const raw = Array.isArray(schema.type)
    ? schema.type.filter((entry) => entry !== "null")
    : schema.type
      ? [schema.type]
      : []
  const type = raw[0]
  if (type === "object" || type === "array") return "json"
  if (type === "boolean" || type === "integer" || type === "number" || type === "string") return type
  // Untyped, $ref, or a per-property oneOf/anyOf: the value is passed through
  // as JSON so an author is never blocked by a shape we did not model.
  return "json"
}

function isNullable(schema) {
  return Array.isArray(schema.type) && schema.type.includes("null")
}

function enumValues(schema) {
  if (!Array.isArray(schema.enum)) return undefined
  const values = schema.enum.filter((entry) => entry !== null).map((entry) => String(entry))
  return values.length > 0 ? values : undefined
}

/** `allOf: [{ anyOf: [{required:[a]},{required:[b]}] }]` is how the specs say
 *  "one of these alias spellings is required" (151 commands). It is a
 *  requirement group, not an alternative body, so it becomes a local
 *  validation rule rather than a reason to give up on flags. */
function requireOneOfGroups(schema) {
  if (!Array.isArray(schema.allOf)) return undefined
  const groups = []
  for (const branch of schema.allOf) {
    if (!Array.isArray(branch.anyOf)) continue
    const names = []
    for (const option of branch.anyOf) {
      if (Array.isArray(option.required) && option.required.length === 1) {
        names.push(option.required[0])
      }
    }
    if (names.length > 1) groups.push(names)
  }
  return groups.length > 0 ? groups : undefined
}

function readRpcSchemas(relativeSpec, prefix) {
  const spec = YAML.parse(fs.readFileSync(path.join(root, relativeSpec), "utf8"))
  const byCommand = new Map()
  for (const [route, item] of Object.entries(spec.paths ?? {})) {
    if (!route.startsWith(prefix) || route.includes("{")) continue
    const operation = item.post
    if (!operation) continue
    // `operation.summary` is always "<name> (<capability>)", which the manifest
    // already carries, so it is dropped. The request schema's own description
    // is the only prose worth keeping (7 commands have one).
    byCommand.set(route.slice(prefix.length), {
      schema: standaloneSchema(operation.requestBody?.content?.["application/json"]?.schema, spec),
      outputSchema: (() => {
        const output = operation.responses?.["200"]?.content?.["application/json"]?.schema
        return standaloneSchema(output?.properties?.result ?? output, spec)
      })(),
    })
  }
  return byCommand
}

export function buildFlags(schema) {
  // A top-level oneOf/anyOf is a genuinely alternative body (8 commands).
  // Deriving flags from one arbitrary branch would be a lie, so those commands
  // take `--data` only and say so.
  if (schema && (schema.oneOf || schema.anyOf)) return { bodyKind: "composed", flags: [] }
  const properties = schema?.properties ?? {}
  const required = new Set(Array.isArray(schema?.required) ? schema.required : [])
  const flags = []
  const seen = new Set()
  for (const [property, propertySchema] of Object.entries(properties)) {
    const value = propertySchema && typeof propertySchema === "object" ? propertySchema : {}
    let flag = property === "idempotencyKey" ? "body-idempotency-key" : toFlagName(property)
    // Two schema properties can kebab-case to the same flag, and a property can
    // collide with a global flag. Both keep the property reachable via --data
    // and drop only the shorthand, so no field becomes unreachable.
    const reserved = RESERVED_FLAGS.has(flag) || seen.has(flag)
    if (reserved) flag = ""
    else seen.add(flag)
    flags.push({
      name: property,
      flag,
      type: flagType(value),
      ...(required.has(property) ? { required: true } : {}),
      ...(isNullable(value) ? { nullable: true } : {}),
      ...(enumValues(value) ? { enum: enumValues(value) } : {}),
      ...(firstLine(value.description) ? { description: firstLine(value.description) } : {}),
    })
  }
  return { bodyKind: "fields", flags }
}

/**
 * The result schema a plane's calls are checked against. The device spec
 * answers every `/api/_rpc/{name}` with an untyped `RpcResult`, but the Host
 * serves one result contract on both planes: its authenticated catalog hands
 * a device the service catalog's `outputSchema` for each command
 * (`discovery_schemas` in crates/cognia-companion/src/catalog.rs). Offline
 * `--strict-output` on the device wire must check the same thing.
 */
export function planeOutputSchema(onHeadless, onDevice) {
  const service = onHeadless?.outputSchema
  if (service && Object.keys(service).length > 0) return service
  return onDevice?.outputSchema ?? {}
}

function build() {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(root, "protocol/companion-commands.json"), "utf8")
  )
  const headless = readRpcSchemas(HEADLESS_SPEC, HEADLESS_PREFIX)
  const device = readRpcSchemas(DEVICE_SPEC, DEVICE_PREFIX)

  const entries = []
  for (const descriptor of manifest.commands) {
    const onHeadless = headless.get(descriptor.name)
    const onDevice = device.get(descriptor.name)
    if (!onHeadless && !onDevice) continue // internal-only, never reachable over a wire
    const wires = []
    if (onHeadless) wires.push("internal")
    if (onDevice) wires.push("http")
    // The two specs are generated from one dispatcher, so the request shape is
    // the same. Prefer headless because it is the superset.
    const source = onHeadless ?? onDevice
    const { bodyKind, flags } = buildFlags(source.schema)
    const { group, action } = splitCommandName(descriptor.name)
    entries.push({
      name: descriptor.name,
      group,
      action,
      ...(firstLine(source.schema?.description)
        ? { description: firstLine(source.schema.description) }
        : {}),
      target: descriptor.target,
      capability: descriptor.capability,
      risk: descriptor.risk,
      approval: descriptor.approval,
      idempotency: descriptor.idempotency,
      wires,
      bodyKind,
      flags,
      planes: Object.fromEntries([["internal", onHeadless], ["http", onDevice]].filter(([, value]) => value).map(([wire, value]) => [wire, {
        ...buildFlags(value.schema),
        inputSchema: value.schema,
        outputSchema: planeOutputSchema(onHeadless, onDevice),
        ...(requireOneOfGroups(value.schema) ? { requireOneOf: requireOneOfGroups(value.schema) } : {}),
      }])),
      ...(requireOneOfGroups(source.schema) ? { requireOneOf: requireOneOfGroups(source.schema) } : {}),
    })
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return entries
}

function compactEntry(full) {
  const { planes, ...rest } = full
  const internal = planes?.internal
  const http = planes?.http
  const sharedOutput = internal?.outputSchema ?? http?.outputSchema ?? {}
  const compactPlane = (plane, base) => {
    const out = {}
    if (!base || plane.bodyKind !== base.bodyKind) out.bodyKind = plane.bodyKind
    if (!base || JSON.stringify(plane.flags) !== JSON.stringify(base.flags)) out.flags = plane.flags
    if (!base || JSON.stringify(plane.inputSchema) !== JSON.stringify(base.inputSchema))
      out.inputSchema = plane.inputSchema
    if (JSON.stringify(plane.outputSchema) !== JSON.stringify(sharedOutput))
      out.outputSchema = plane.outputSchema
    if (
      plane.requireOneOf &&
      (!base || JSON.stringify(plane.requireOneOf) !== JSON.stringify(base.requireOneOf))
    ) {
      out.requireOneOf = plane.requireOneOf
    } else if (!plane.requireOneOf && base?.requireOneOf) {
      out.requireOneOf = null
    }
    return out
  }
  const compactPlanes = {}
  if (internal) {
    // `internal` is the primary wire: inherit top-level bodyKind/flags/requireOneOf.
    compactPlanes.internal = compactPlane(internal, {
      bodyKind: full.bodyKind,
      flags: full.flags,
      requireOneOf: full.requireOneOf,
    })
  }
  if (http) {
    // When `internal` also exists, inherit from `internal`; otherwise inherit from top-level.
    const base = internal ?? {
      bodyKind: full.bodyKind,
      flags: full.flags,
      requireOneOf: full.requireOneOf,
    }
    compactPlanes.http = compactPlane(http, base)
  }
  return {
    ...rest,
    ...(Object.keys(sharedOutput).length > 0 ? { _o: sharedOutput } : {}),
    planes: compactPlanes,
  }
}

function render(entries) {
  const compact = entries.map(compactEntry)
  const payload = JSON.stringify(JSON.stringify(compact))
  return `// @generated by scripts/build/gen-cli-api-index.mjs. Do not edit.
//
// Run \`pnpm cli:api:gen\` after changing protocol/companion-commands.json or
// regenerating the Companion OpenAPI specs. \`pnpm cli:api:check\` fails on drift.

import type { ApiCommandEntry } from "../types"

export const API_CONTRACT_VERSION = ${JSON.parse(fs.readFileSync(path.join(root, "protocol/companion-commands.json"), "utf8")).contractVersion}
export const API_INDEX_SCHEMA_VERSION = ${SCHEMA_VERSION}

type CompactPlane = Omit<Partial<NonNullable<NonNullable<ApiCommandEntry["planes"]>["internal"]>>, "requireOneOf"> & {
  requireOneOf?: string[][] | null
}
type CompactEntry = Omit<ApiCommandEntry, "planes"> & {
  _o?: Record<string, unknown>
  planes?: { internal?: CompactPlane; http?: CompactPlane }
}

function inflate(raw: CompactEntry): ApiCommandEntry {
  const { _o, planes, ...rest } = raw
  const sharedOutput = _o ?? {}
  const hydratedPlanes: NonNullable<ApiCommandEntry["planes"]> = {}
  if (planes?.internal) {
    const p = planes.internal
    const req = p.requireOneOf === null ? undefined : (p.requireOneOf ?? rest.requireOneOf)
    hydratedPlanes.internal = {
      bodyKind: p.bodyKind ?? rest.bodyKind,
      flags: p.flags ?? rest.flags,
      inputSchema: p.inputSchema ?? {},
      outputSchema: p.outputSchema ?? sharedOutput,
      ...(req ? { requireOneOf: req } : {}),
    }
  }
  if (planes?.http) {
    const p = planes.http
    const base = hydratedPlanes.internal
    const req =
      p.requireOneOf === null
        ? undefined
        : (p.requireOneOf ?? base?.requireOneOf ?? rest.requireOneOf)
    hydratedPlanes.http = {
      bodyKind: p.bodyKind ?? base?.bodyKind ?? rest.bodyKind,
      flags: p.flags ?? base?.flags ?? rest.flags,
      inputSchema: p.inputSchema ?? base?.inputSchema ?? {},
      outputSchema: p.outputSchema ?? sharedOutput,
      ...(req ? { requireOneOf: req } : {}),
    }
  }
  return { ...rest, planes: hydratedPlanes }
}

export const API_COMMANDS: readonly ApiCommandEntry[] = (
  JSON.parse(${payload}) as CompactEntry[]
).map(inflate)
`
}

function main() {

const entries = build()
const rendered = render(entries)

if (process.argv.includes("--check")) {
  const current = fs.existsSync(OUT) ? fs.readFileSync(OUT, "utf8") : ""
  if (current !== rendered) {
    console.error(
      "gen-cli-api-index: cli/src/api/generated/command-index.ts is out of date.\n" +
        "  Fix: pnpm cli:api:gen"
    )
    process.exit(1)
  }
  const internal = entries.filter((entry) => entry.wires.includes("internal")).length
  const http = entries.filter((entry) => entry.wires.includes("http")).length
  console.log(`gen-cli-api-index: up to date (${entries.length} commands, ${internal} internal, ${http} http)`)
  process.exit(0)
}

fs.mkdirSync(path.dirname(OUT), { recursive: true })
fs.writeFileSync(OUT, rendered)
const internal = entries.filter((entry) => entry.wires.includes("internal")).length
const http = entries.filter((entry) => entry.wires.includes("http")).length
console.log(
  `gen-cli-api-index: wrote ${path.relative(root, OUT)} (${entries.length} commands, ${internal} internal, ${http} http, ${(rendered.length / 1024).toFixed(0)} KB)`
)

}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
