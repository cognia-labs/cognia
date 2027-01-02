/**
 * OpenAPI source documents: parsing, `$ref` resolution and the search for the
 * external documents an import needs.
 *
 * Only what the operations reach is resolved. A schema that refers to itself
 * is cut where it repeats, and a large one where it passes a node budget, so
 * every resolved schema is a finite tree that can be validated against and
 * shown to a model. A chain of references that never arrives anywhere is an
 * error in the document.
 */

import { parseDocument } from "yaml"

import type { JsonSchema } from "@cognia/plugin-contract/types/external-service"

export type UnknownRecord = Record<string, unknown>

export const MAX_OPENAPI_DOCUMENT_BYTES = 2 * 1024 * 1024
/** Nodes one document may make the compiler visit. */
const MAX_VISITED_NODES = 500_000
/** Nodes one request or response schema may expand to; past it, references stay unexpanded. */
const MAX_SCHEMA_NODES = 1_500

export type OpenApiCompileErrorCode =
  | "invalid-document"
  | "unsupported-version"
  | "document-too-large"
  | "document-too-complex"
  | "duplicate-operation-id"
  | "credentials-in-server-url"
  | "invalid-source-url"
  | "invalid-local-ref"
  | "unresolved-ref"
  | "cyclic-ref"
  | "relative-ref-without-source"
  | "external-ref-origin-not-approved"

/** Error thrown when an OpenAPI document fails validation, size, or reference limits. */
export class OpenApiCompileError extends Error {
  constructor(
    readonly code: OpenApiCompileErrorCode,
    readonly detail?: string
  ) {
    super(code)
    this.name = "OpenApiCompileError"
  }
}

/** One parsed document and the address its relative references are read against. */
export interface OpenApiSourceDocument {
  url?: string
  root: UnknownRecord
}

interface Located {
  value: unknown
  document: OpenApiSourceDocument
  /** Identifies the place a reference pointed at, across documents. */
  key: string
}

export type OpenApiSchemaDirection = "request" | "response"

export function isRecord(value: unknown): value is UnknownRecord {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

export function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength
}

/** Parse JSON or YAML. A document that is already parsed is returned as it is. */
export function parseOpenApiSource(
  source: string | UnknownRecord,
  maxBytes = MAX_OPENAPI_DOCUMENT_BYTES
): UnknownRecord {
  if (typeof source !== "string") {
    if (!isRecord(source)) throw new OpenApiCompileError("invalid-document")
    return source
  }
  if (utf8Bytes(source) > maxBytes) throw new OpenApiCompileError("document-too-large")
  let parsed: unknown
  if (/^\uFEFF?\s*\{/.test(source)) {
    try {
      parsed = JSON.parse(source.replace(/^\uFEFF/, ""))
    } catch {
      // YAML flow mappings start with a brace too.
    }
  }
  if (parsed === undefined) {
    const document = parseDocument(source, { prettyErrors: true, uniqueKeys: true })
    if (document.errors.length > 0) {
      throw new OpenApiCompileError("invalid-document", document.errors[0].message)
    }
    parsed = document.toJS({ maxAliasCount: 100 })
  }
  if (!isRecord(parsed)) throw new OpenApiCompileError("invalid-document")
  return parsed
}

function decodePointerSegment(segment: string): string {
  return decodeURIComponent(segment).replace(/~1/g, "/").replace(/~0/g, "~")
}

function readPointer(root: UnknownRecord, fragment: string, ref: string): unknown {
  if (fragment === "") return root
  if (!fragment.startsWith("/")) throw new OpenApiCompileError("invalid-local-ref", ref)
  let current: unknown = root
  for (const segment of fragment.slice(1).split("/")) {
    const key = decodePointerSegment(segment)
    if (Array.isArray(current)) current = current[Number(key)]
    else if (isRecord(current) && Object.hasOwn(current, key)) current = current[key]
    else throw new OpenApiCompileError("unresolved-ref", ref)
  }
  if (current === undefined) throw new OpenApiCompileError("unresolved-ref", ref)
  return current
}

/** Where a reference written in `from` points: a document address (none for itself) and a fragment. */
function splitRef(
  ref: string,
  from: OpenApiSourceDocument,
  mainUrl: string | undefined
): { url?: string; fragment: string } {
  if (ref.startsWith("#")) return { url: from.url, fragment: ref.slice(1) }
  let url: URL
  try {
    url = new URL(ref, from.url)
  } catch {
    // A file has no address, so there is nothing a relative reference could mean.
    throw new OpenApiCompileError("relative-ref-without-source", ref)
  }
  const fragment = url.hash.slice(1)
  url.hash = ""
  return { url: url.href === mainUrl ? mainUrl : url.href, fragment }
}

function withoutFragment(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  try {
    const url = new URL(value)
    url.hash = ""
    return url.href
  } catch {
    throw new OpenApiCompileError("invalid-source-url")
  }
}

function assertApprovedOrigin(
  url: string,
  mainUrl: string | undefined,
  approved: readonly string[] | undefined
): void {
  const origin = new URL(url).origin
  if (mainUrl && new URL(mainUrl).origin === origin) return
  if (!approved?.includes(origin)) {
    throw new OpenApiCompileError("external-ref-origin-not-approved", origin)
  }
}

/** Keys whose children are names chosen by the author, not keywords. */
const NAME_MAPS = new Set([
  "$defs",
  "content",
  "definitions",
  "dependentSchemas",
  "encoding",
  "headers",
  "parameters",
  "paths",
  "pathItems",
  "patternProperties",
  "properties",
  "requestBodies",
  "responses",
  "schemas",
  "securitySchemes",
  "webhooks",
])
/** Keywords whose value is data or a feature an import does not use; a `$ref` there is not followed. */
const NOT_FOLLOWED = new Set([
  "callbacks",
  "const",
  "default",
  "enum",
  "example",
  "examples",
  "externalDocs",
  "links",
  "mapping",
])

/**
 * Finds the external documents an import needs, one layer at a time: give it
 * each missing document and ask again. Every document is parsed once here and
 * can be handed to the compiler as it is.
 */
export class OpenApiReferenceScan {
  readonly main: OpenApiSourceDocument
  readonly documents = new Map<string, OpenApiSourceDocument>()
  private readonly waiting = new Map<string, Set<string>>()
  private readonly visited = new Set<string>()
  private nodes = 0

  constructor(source: string | UnknownRecord, sourceUrl?: string, maxBytes?: number) {
    this.main = { url: withoutFragment(sourceUrl), root: parseOpenApiSource(source, maxBytes) }
    if (this.main.url) this.documents.set(this.main.url, this.main)
    const { paths, webhooks, components } = this.main.root
    this.walk(paths, this.main, true)
    this.walk(webhooks, this.main, true)
    if (isRecord(components)) this.walk(components.securitySchemes, this.main, true)
  }

  /** Addresses that are referenced and not provided yet. */
  missing(): string[] {
    return [...this.waiting.keys()]
  }

  provide(url: string, source: string, maxBytes?: number): void {
    const document = { url, root: parseOpenApiSource(source, maxBytes) }
    this.documents.set(url, document)
    const fragments = this.waiting.get(url) ?? new Set<string>()
    this.waiting.delete(url)
    for (const fragment of fragments) this.visit(document, fragment)
  }

  private visit(document: OpenApiSourceDocument, fragment: string): void {
    const key = `${document.url ?? ""}#${fragment}`
    if (this.visited.has(key)) return
    this.visited.add(key)
    this.walk(readPointer(document.root, fragment, key), document, false)
  }

  private walk(start: unknown, document: OpenApiSourceDocument, startsAsNames: boolean): void {
    const open: Array<{ value: unknown; names: boolean }> = [{ value: start, names: startsAsNames }]
    for (let next = open.pop(); next; next = open.pop()) {
      const { value, names } = next
      if (!value || typeof value !== "object") continue
      this.nodes += 1
      if (this.nodes > MAX_VISITED_NODES) throw new OpenApiCompileError("document-too-complex")
      if (Array.isArray(value)) {
        for (const entry of value) open.push({ value: entry, names: false })
        continue
      }
      const record = value as UnknownRecord
      if (!names && typeof record.$ref === "string") {
        const { url, fragment } = splitRef(record.$ref, document, this.main.url)
        const target = url === document.url ? document : url ? this.documents.get(url) : undefined
        if (target) this.visit(target, fragment)
        else if (url) {
          const fragments = this.waiting.get(url) ?? new Set<string>()
          fragments.add(fragment)
          this.waiting.set(url, fragments)
        }
      }
      for (const [key, child] of Object.entries(record)) {
        if (!names && (NOT_FOLLOWED.has(key) || key.startsWith("x-"))) continue
        open.push({ value: child, names: !names && NAME_MAPS.has(key) })
      }
    }
  }
}

const SCHEMA_MAPS = new Set(["properties", "patternProperties", "dependentSchemas"])
const SCHEMA_LISTS = new Set(["allOf", "anyOf", "oneOf", "prefixItems"])
const SCHEMA_CHILDREN = new Set([
  "additionalProperties",
  "contains",
  "else",
  "if",
  "items",
  "not",
  "propertyNames",
  "then",
  "unevaluatedItems",
  "unevaluatedProperties",
])
/** Left out of a resolved schema: nothing reads them once the references are gone. */
const SCHEMA_OMITTED = new Set([
  "$anchor",
  "$comment",
  "$defs",
  "$id",
  "$schema",
  "definitions",
  "discriminator",
  "example",
  "examples",
  "externalDocs",
  "xml",
])

/** OpenAPI 3.0 spellings that JSON Schema 2020-12 writes differently. */
function normalizeDialect(schema: UnknownRecord): void {
  if (schema.nullable === true && typeof schema.type === "string") {
    schema.type = [schema.type, "null"]
    if (Array.isArray(schema.enum) && !schema.enum.includes(null)) {
      schema.enum = [...schema.enum, null]
    }
  }
  delete schema.nullable
  for (const [exclusive, bound] of [
    ["exclusiveMinimum", "minimum"],
    ["exclusiveMaximum", "maximum"],
  ] as const) {
    if (typeof schema[exclusive] !== "boolean") continue
    if (schema[exclusive] && typeof schema[bound] === "number") {
      schema[exclusive] = schema[bound]
      delete schema[bound]
    } else delete schema[exclusive]
  }
}

export interface OpenApiResolverOptions {
  sourceUrl?: string
  approvedExternalOrigins?: readonly string[]
  externalDocuments?: Readonly<Record<string, string | UnknownRecord>>
  maxBytes?: number
}

/** Follows the references of one document and of the external documents given with it. */
export class OpenApiResolver {
  readonly main: OpenApiSourceDocument
  /** Every external reference the operations reach, absolute. */
  readonly externalRefs = new Set<string>()
  private readonly documents = new Map<string, OpenApiSourceDocument>()
  private readonly expanded = new Map<string, { schema: unknown; size: number }>()
  private nodes = 0
  private size = 0
  private truncated = false
  /** References cut in the schema being expanded because an enclosing one repeats. */
  private cuts = new Set<string>()

  constructor(
    source: string | UnknownRecord,
    private readonly options: OpenApiResolverOptions
  ) {
    this.main = {
      url: withoutFragment(options.sourceUrl),
      root: parseOpenApiSource(source, options.maxBytes),
    }
    if (this.main.url) this.documents.set(this.main.url, this.main)
  }

  private count(): void {
    this.nodes += 1
    if (this.nodes > MAX_VISITED_NODES) throw new OpenApiCompileError("document-too-complex")
  }

  /** The place a reference points at, or `null` while its document has not been fetched. */
  private locate(ref: string, from: OpenApiSourceDocument): Located | null {
    const { url, fragment } = splitRef(ref, from, this.main.url)
    const key = `${url ?? ""}#${fragment}`
    if (url === from.url)
      return { value: readPointer(from.root, fragment, ref), document: from, key }
    if (url === undefined || url === this.main.url) {
      return { value: readPointer(this.main.root, fragment, ref), document: this.main, key }
    }
    assertApprovedOrigin(url, this.main.url, this.options.approvedExternalOrigins)
    this.externalRefs.add(fragment ? `${url}#${fragment}` : url)
    let document = this.documents.get(url)
    if (!document) {
      const source = this.options.externalDocuments?.[url]
      if (source === undefined) return null
      document = { url, root: parseOpenApiSource(source, this.options.maxBytes) }
      this.documents.set(url, document)
    }
    return { value: readPointer(document.root, fragment, ref), document, key }
  }

  /**
   * Follow a chain of references to the object behind it. Keys written next to
   * a `$ref` win over the ones it points at. `null` when a document is missing.
   */
  private follow(
    value: UnknownRecord,
    from: OpenApiSourceDocument
  ): { target: Located; siblings: Array<[UnknownRecord, OpenApiSourceDocument]> } | null {
    const siblings: Array<[UnknownRecord, OpenApiSourceDocument]> = []
    const seen = new Set<string>()
    let current: Located = { value, document: from, key: "" }
    while (isRecord(current.value) && typeof current.value.$ref === "string") {
      this.count()
      const { $ref, ...rest } = current.value
      if (Object.keys(rest).length > 0) siblings.unshift([rest, current.document])
      const next = this.locate($ref as string, current.document)
      if (!next) return null
      if (seen.has(next.key)) throw new OpenApiCompileError("cyclic-ref", $ref as string)
      seen.add(next.key)
      current = next
    }
    return { target: current, siblings }
  }

  /** An object that may be a reference, with the document its own references are read in. */
  object(
    value: unknown,
    from: OpenApiSourceDocument
  ): { value: UnknownRecord; document: OpenApiSourceDocument } | null {
    if (!isRecord(value)) return null
    if (typeof value.$ref !== "string") return { value, document: from }
    const followed = this.follow(value, from)
    if (!followed || !isRecord(followed.target.value)) return null
    return {
      value: Object.assign({}, followed.target.value, ...followed.siblings.map(([rest]) => rest)),
      document: followed.target.document,
    }
  }

  /**
   * A schema with its references resolved. In a request, read-only properties
   * are left out; in a response, write-only ones are not required.
   */
  schema(
    value: unknown,
    from: OpenApiSourceDocument,
    direction: OpenApiSchemaDirection
  ): JsonSchema | undefined {
    if (!isRecord(value)) return undefined
    this.size = 0
    this.truncated = false
    this.cuts = new Set()
    const schema = this.expand(value, from, direction, [])
    return isRecord(schema) ? schema : undefined
  }

  private expand(
    value: unknown,
    from: OpenApiSourceDocument,
    direction: OpenApiSchemaDirection,
    stack: readonly string[]
  ): unknown {
    if (!isRecord(value)) return value
    if (typeof value.$ref !== "string") return this.keywords(value, from, direction, stack)
    const followed = this.follow(value, from)
    if (!followed) return { $ref: new URL(value.$ref, from.url).href }
    const { target, siblings } = followed
    const resolved = this.expandTarget(target, direction, stack)
    if (siblings.length === 0 || !isRecord(resolved)) return resolved
    return Object.assign(
      {},
      resolved,
      ...siblings.map(([rest, document]) => this.keywords(rest, document, direction, stack))
    )
  }

  private expandTarget(
    { key, value, document }: Located,
    direction: OpenApiSchemaDirection,
    stack: readonly string[]
  ): unknown {
    if (stack.includes(key)) {
      this.cuts.add(key)
      return {}
    }
    const memoKey = `${direction} ${key}`
    const known = this.expanded.get(memoKey)
    if (known && this.size + known.size <= MAX_SCHEMA_NODES) {
      this.size += known.size
      return known.schema
    }
    if (this.size >= MAX_SCHEMA_NODES) {
      this.truncated = true
      return {}
    }
    const before = this.size
    const outerCuts = this.cuts
    this.cuts = new Set()
    const schema = this.expand(value, document, direction, [...stack, key])
    this.cuts.delete(key)
    // A schema cut short by what encloses it is only right there. At the top,
    // nothing encloses it, so the result is the schema's own.
    if (!this.truncated && (stack.length === 0 || this.cuts.size === 0)) {
      this.expanded.set(memoKey, { schema, size: this.size - before })
    }
    for (const cut of this.cuts) outerCuts.add(cut)
    this.cuts = outerCuts
    return schema
  }

  private keywords(
    value: UnknownRecord,
    from: OpenApiSourceDocument,
    direction: OpenApiSchemaDirection,
    stack: readonly string[]
  ): UnknownRecord {
    this.count()
    this.size += 1
    const entries: [string, unknown][] = []
    for (const [key, child] of Object.entries(value)) {
      if (SCHEMA_OMITTED.has(key) || key.startsWith("x-")) continue
      if (SCHEMA_MAPS.has(key) && isRecord(child)) {
        entries.push([
          key,
          Object.fromEntries(
            Object.entries(child).map(([name, entry]) => [
              name,
              this.expand(entry, from, direction, stack),
            ])
          ),
        ])
      } else if (SCHEMA_LISTS.has(key) && Array.isArray(child)) {
        entries.push([key, child.map((entry) => this.expand(entry, from, direction, stack))])
      } else if (SCHEMA_CHILDREN.has(key)) {
        entries.push([key, this.expand(child, from, direction, stack)])
      } else entries.push([key, child])
    }
    const schema = Object.fromEntries(entries)
    normalizeDialect(schema)
    const properties = isRecord(schema.properties) ? schema.properties : undefined
    if (properties) {
      const marker = direction === "request" ? "readOnly" : "writeOnly"
      const marked = Object.keys(properties).filter((name) => {
        const property = properties[name]
        return isRecord(property) && property[marker] === true
      })
      if (marked.length > 0) {
        if (direction === "request") {
          schema.properties = Object.fromEntries(
            Object.entries(properties).filter(([name]) => !marked.includes(name))
          )
        }
        if (Array.isArray(schema.required)) {
          schema.required = schema.required.filter((name) => !marked.includes(name as string))
        }
      }
    }
    return schema
  }
}
