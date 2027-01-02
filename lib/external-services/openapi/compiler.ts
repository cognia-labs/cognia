/**
 * OpenAPI 3.x document compiler for external service integrations.
 *
 * Turns a parsed document into normalized operations: parameters merged and
 * with their serialization settled, one request body the host can encode,
 * every declared response, the servers and sign-in each operation uses, and
 * what the host cannot do for it. Nothing unsupported is dropped silently: it
 * becomes an {@link OpenApiLimitation} the import review shows.
 */

import type {
  ExternalServiceRisk,
  JsonSchema,
} from "@cognia/plugin-contract/types/external-service"
import type { OpenApiRiskOverride } from "@cognia/plugin-contract/types/plugin/plugin-service"

import {
  isRecord,
  OpenApiCompileError,
  OpenApiResolver,
  type OpenApiSourceDocument,
  type UnknownRecord,
} from "./document"
import {
  isJsonMediaType,
  mediaTypeEssence,
  parameterFormat,
  parameterFormatProblem,
  requestBodyKind,
  type OpenApiBodyKind,
  type OpenApiParameterFormat,
  type OpenApiParameterLocation,
  type OpenApiPropertyEncoding,
  type OpenApiRequestBodyFormat,
} from "./serialize"

export { OpenApiCompileError } from "./document"

const HTTP_METHODS = ["get", "head", "options", "post", "put", "patch", "delete", "trace"] as const
const PARAMETER_LOCATIONS = ["path", "query", "header", "cookie"] as const

type HttpMethodLower = (typeof HTTP_METHODS)[number]

/** Request headers the transport or the host's own sign-in writes. */
export const HOST_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "cookie",
  "host",
  "content-length",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
])
const HEADER_NAME = /^[!#$%&'*+.^_\x60|~0-9A-Za-z-]+$/

/** Normalized authentication scheme extracted from OpenAPI `components.securitySchemes`. */
export interface CompiledOpenApiSecurityScheme {
  id: string
  /** As the document says it; only `apiKey` and `http` can be used here. */
  type: string
  /** The HTTP authentication scheme, lower case. */
  scheme?: string
  location?: "query" | "header" | "cookie"
  name?: string
  description?: string
  /** Whether the host can sign in with it: an API key, HTTP bearer or HTTP basic. */
  supported: boolean
}

export interface CompiledOpenApiParameter extends OpenApiParameterFormat {
  in: OpenApiParameterLocation
  name: string
  required: boolean
}

export interface CompiledOpenApiRequestBody extends OpenApiRequestBodyFormat {
  required: boolean
}

export interface CompiledOpenApiResponse {
  /** A status code, a range such as `4XX`, or `default`. */
  status: string
  content: Array<{ mediaType: string; schema?: JsonSchema }>
}

export type OpenApiLimitationCode =
  /** Signs in only through schemes the host does not support. */
  | "unsupported-auth"
  /** A body in a media type the host cannot write. */
  | "unsupported-request-body"
  /** A parameter with no defined serialization, or one the host owns. */
  | "unsupported-parameter"
  /** TRACE, which no HTTP client here may send. */
  | "unsupported-method"
  /** No server address this operation can be sent to. */
  | "no-server"

/** Something the host cannot do for an operation, named while importing. */
export interface OpenApiLimitation {
  code: OpenApiLimitationCode
  detail?: string
  /** The operation cannot be called. Otherwise only the named part is left out. */
  blocking: boolean
}

/** Normalized HTTP operation with inferred risk level and JSON schemas. */
export interface CompiledOpenApiOperation {
  operationId: string
  method: Uppercase<HttpMethodLower>
  path: string
  summary?: string
  description?: string
  deprecated?: true
  risk: ExternalServiceRisk
  idempotency?: "required" | "supported" | "none"
  /** `path`, `query`, `header`, `cookie` and `body`, each present only when the operation has one. */
  inputSchema: JsonSchema
  /** The body of the first declared success response, for showing what a call answers. */
  outputSchema?: JsonSchema
  parameters: CompiledOpenApiParameter[]
  requestBody?: CompiledOpenApiRequestBody
  responses: CompiledOpenApiResponse[]
  /** Alternatives: one entry has to be met in full, and an empty one means anonymous. */
  security: Array<Record<string, string[]>>
  /** Where the operation can be sent, in the document's order. */
  serverUrls: string[]
  limitations: OpenApiLimitation[]
  callbackIds: string[]
}

/** Normalized webhook definition extracted from an OpenAPI specification. */
export interface CompiledOpenApiWebhook {
  id: string
  operationId: string
  method: Uppercase<HttpMethodLower>
  inputSchema: JsonSchema
  enabled: false
}

export interface CompiledOpenApiServer {
  url: string
  origin: string
  description?: string
}

/** A `{name}` in a server address, which the person may fill in. */
export interface CompiledOpenApiServerVariable {
  name: string
  default: string
  enum?: string[]
  description?: string
}

export type UnusableServerReason =
  /** Plain HTTP outside this computer. */
  | "insecure"
  | "invalid"
  /** A relative address in a document that came from no address. */
  | "relative"
  /** Outside the origins the plugin that brings the document names. */
  | "not-allowed"

/** Compiled external service provider metadata produced from an OpenAPI document. */
export interface CompiledOpenApiProvider {
  title: string
  version: string
  documentVersion: string
  /** Every origin an operation can be sent to. */
  allowedOrigins: string[]
  servers: CompiledOpenApiServer[]
  serverVariables: CompiledOpenApiServerVariable[]
  /** Declared servers that cannot be used. */
  unusableServers: Array<{ url: string; reason: UnusableServerReason }>
  externalRefs: string[]
  securitySchemes: CompiledOpenApiSecurityScheme[]
  operations: CompiledOpenApiOperation[]
  webhooks: CompiledOpenApiWebhook[]
}

/** Configuration options controlling OpenAPI parsing, external refs, and risk overrides. */
export interface CompileOpenApiOptions {
  sourceUrl?: string
  approvedExternalOrigins?: readonly string[]
  /** Pre-fetched external documents keyed by absolute URL without a fragment. */
  externalDocuments?: Readonly<Record<string, string | UnknownRecord>>
  riskOverrides?: readonly OpenApiRiskOverride[]
  /** What a relative server address is read against, when not the document's own address. */
  serverBaseUrl?: string
  /** Values for the `{name}`s of the server addresses. */
  serverVariables?: Readonly<Record<string, string>>
  /** When given, servers anywhere else are not used. */
  allowedOrigins?: readonly string[]
  maxBytes?: number
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined

function inferRisk(method: HttpMethodLower): ExternalServiceRisk {
  if (method === "get" || method === "head" || method === "options") return "read"
  if (method === "delete") return "destructive"
  return "write"
}

/** A declared type, when there is exactly one beside `null`. */
function singleType(schema: unknown): string | undefined {
  if (!isRecord(schema)) return undefined
  const types = (Array.isArray(schema.type) ? schema.type : [schema.type]).filter(
    (type): type is string => typeof type === "string" && type !== "null"
  )
  return types.length === 1 ? types[0] : undefined
}

/** A value that is bytes, which a JSON argument cannot hold. */
function isBinarySchema(schema: unknown): boolean {
  if (!isRecord(schema)) return false
  if (schema.format === "binary") return true
  return singleType(schema) === "array" && isBinarySchema(schema.items)
}

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]"
}

class ServerCompiler {
  readonly servers = new Map<string, CompiledOpenApiServer>()
  readonly variables = new Map<string, CompiledOpenApiServerVariable>()
  readonly unusable = new Map<string, UnusableServerReason>()

  constructor(private readonly options: CompileOpenApiOptions) {}

  private template(server: UnknownRecord, url: string): string {
    const declared = isRecord(server.variables) ? server.variables : {}
    return url.replace(/\{([^{}]+)\}/g, (whole, name: string) => {
      const variable = declared[name]
      if (!isRecord(variable) || typeof variable.default !== "string") return whole
      const choices = Array.isArray(variable.enum)
        ? variable.enum.filter((entry): entry is string => typeof entry === "string")
        : undefined
      if (!this.variables.has(name)) {
        this.variables.set(name, {
          name,
          default: variable.default,
          ...(choices?.length ? { enum: choices } : {}),
          ...(text(variable.description) ? { description: text(variable.description) } : {}),
        })
      }
      const given = this.options.serverVariables?.[name]
      return given !== undefined && (!choices?.length || choices.includes(given))
        ? given
        : variable.default
    })
  }

  /** The usable addresses of one `servers` list. */
  compile(list: unknown, document: OpenApiSourceDocument): string[] {
    const declared = (Array.isArray(list) ? list : []).filter(isRecord)
    // Without a list, the API is served from the root of where its document is.
    const servers = declared.length > 0 ? declared : [{ url: "/" }]
    const urls: string[] = []
    for (const server of servers) {
      if (typeof server.url !== "string") continue
      const address = this.template(server, server.url)
      const base = this.options.serverBaseUrl || document.url || this.options.sourceUrl
      let url: URL
      try {
        url = new URL(address, base)
      } catch {
        this.unusable.set(address, /^[a-z][a-z0-9+.-]*:/i.test(address) ? "invalid" : "relative")
        continue
      }
      if (url.username || url.password) {
        throw new OpenApiCompileError("credentials-in-server-url", url.origin)
      }
      if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) {
        this.unusable.set(address, url.protocol === "http:" ? "insecure" : "invalid")
        continue
      }
      if (this.options.allowedOrigins?.includes(url.origin) === false) {
        this.unusable.set(address, "not-allowed")
        continue
      }
      url.hash = ""
      if (!this.servers.has(url.href)) {
        this.servers.set(url.href, {
          url: url.href,
          origin: url.origin,
          ...(text(server.description) ? { description: text(server.description) } : {}),
        })
      }
      urls.push(url.href)
    }
    return [...new Set(urls)]
  }
}

function compileSecuritySchemes(
  resolver: OpenApiResolver,
  document: UnknownRecord
): CompiledOpenApiSecurityScheme[] {
  const components = isRecord(document.components) ? document.components : {}
  const schemes = isRecord(components.securitySchemes) ? components.securitySchemes : {}
  return Object.entries(schemes).flatMap(([id, entry]): CompiledOpenApiSecurityScheme[] => {
    const value = resolver.object(entry, resolver.main)?.value
    if (!value) return []
    const type = text(value.type) ?? "unknown"
    const description = text(value.description)
    const base = { id, type, ...(description ? { description } : {}) }
    if (type === "apiKey") {
      const location =
        value.in === "query" || value.in === "cookie" || value.in === "header"
          ? value.in
          : undefined
      const name = text(value.name)
      const supported =
        location !== undefined &&
        name !== undefined &&
        (location !== "header" ||
          (HEADER_NAME.test(name) &&
            (name.toLowerCase() === "authorization" || !HOST_HEADERS.has(name.toLowerCase()))))
      return [{ ...base, location, name, supported }]
    }
    if (type === "http") {
      const scheme = text(value.scheme)?.toLowerCase()
      return [{ ...base, scheme, supported: scheme === "bearer" || scheme === "basic" }]
    }
    return [{ ...base, supported: false }]
  })
}

function compileSecurity(value: unknown): Array<Record<string, string[]>> {
  if (!Array.isArray(value)) return []
  return value
    .filter(isRecord)
    .map((entry) =>
      Object.fromEntries(
        Object.entries(entry).map(([key, scopes]) => [
          key,
          Array.isArray(scopes)
            ? scopes.filter((scope): scope is string => typeof scope === "string")
            : [],
        ])
      )
    )
}

/** The sign-in alternatives of an operation that the host can carry out. */
export function usableSecurity(
  provider: Pick<CompiledOpenApiProvider, "securitySchemes">,
  operation: Pick<CompiledOpenApiOperation, "security">
): string[][] {
  if (operation.security.length === 0) return [[]]
  const supported = new Set(
    provider.securitySchemes.filter((scheme) => scheme.supported).map((scheme) => scheme.id)
  )
  return operation.security
    .map((alternative) => Object.keys(alternative))
    .filter((ids) => ids.every((id) => supported.has(id)))
}

/** Whether an operation can be called at all. */
export function isCallable(operation: Pick<CompiledOpenApiOperation, "limitations">): boolean {
  return !operation.limitations.some((limitation) => limitation.blocking)
}

interface OperationSource {
  path: string
  method: HttpMethodLower
  pathItem: UnknownRecord
  pathDocument: OpenApiSourceDocument
  operation: UnknownRecord
}

function compileParameters(
  resolver: OpenApiResolver,
  source: OperationSource,
  signIn: {
    schemes: readonly CompiledOpenApiSecurityScheme[]
    security: readonly Record<string, string[]>[]
  },
  limitations: OpenApiLimitation[]
): { parameters: CompiledOpenApiParameter[]; schemas: Map<string, JsonSchema> } {
  const { pathItem, operation, pathDocument } = source
  // A parameter is its name and its location (3.1.1, Parameter Object), and the
  // operation's replaces the path's whole. Merging comes before anything reads
  // `required`, or a required path-level one would outlive its optional override.
  const merged = new Map<string, { value: UnknownRecord; document: OpenApiSourceDocument }>()
  for (const list of [pathItem.parameters, operation.parameters]) {
    for (const entry of Array.isArray(list) ? list : []) {
      const parameter = resolver.object(entry, pathDocument)
      if (!parameter) continue
      const { in: location, name } = parameter.value
      if (typeof location !== "string" || typeof name !== "string") continue
      // Header names are case-insensitive; every other name is not.
      const key = location === "header" ? name.toLowerCase() : name
      merged.set(`${location}:${key}`, parameter)
    }
  }

  const parameters: CompiledOpenApiParameter[] = []
  const schemas = new Map<string, JsonSchema>()
  const template = new Set([...source.path.matchAll(/\{([^{}]+)\}/g)].map(([, name]) => name))
  const undeclared = new Set(template)
  for (const { value, document } of merged.values()) {
    const location = PARAMETER_LOCATIONS.find((entry) => entry === value.in)
    const name = value.name as string
    if (!location) continue
    if (location === "path" && !undeclared.delete(name)) continue
    // These three say nothing as parameters: the body and the sign-in decide them.
    if (location === "header" && /^(?:accept|content-type|authorization)$/i.test(name)) continue
    const required = location === "path" || value.required === true
    const [contentType, media] = isRecord(value.content)
      ? (Object.entries(value.content)[0] ?? [])
      : []
    const schema =
      resolver.schema(isRecord(media) ? media.schema : value.schema, document, "request") ?? {}
    const format: OpenApiParameterFormat = {
      ...parameterFormat(location, contentType === undefined ? value : {}),
      ...(contentType === undefined ? {} : { contentType }),
    }
    const key = signIn.schemes.find(
      (scheme) =>
        scheme.type === "apiKey" &&
        scheme.location === location &&
        (location === "header"
          ? scheme.name?.toLowerCase() === name.toLowerCase()
          : scheme.name === name)
    )
    // An API that lists its key as a parameter too: the sign-in sends it.
    if (key && signIn.security.some((alternative) => Object.hasOwn(alternative, key.id))) continue
    if (
      key ||
      (location === "header" && (HOST_HEADERS.has(name.toLowerCase()) || !HEADER_NAME.test(name)))
    ) {
      limitations.push({
        code: "unsupported-parameter",
        detail: `${location}: ${name}`,
        blocking: required,
      })
      continue
    }
    const problem = parameterFormatProblem(location, format, singleType(schema))
    if (problem) {
      limitations.push({
        code: "unsupported-parameter",
        detail: `${location}: ${name} (${problem})`,
        blocking: required,
      })
      continue
    }
    parameters.push({ in: location, name, required, ...format })
    const description = text(value.description)
    schemas.set(
      `${location}:${name}`,
      description && schema.description === undefined ? { ...schema, description } : schema
    )
  }
  // A template name the document forgot to describe still has to be filled in.
  for (const name of undeclared) {
    parameters.push({ in: "path", name, required: true, ...parameterFormat("path", {}) })
    schemas.set(`path:${name}`, { type: "string" })
  }
  return { parameters, schemas }
}

const BODY_PREFERENCE: readonly OpenApiBodyKind[] = ["json", "form", "multipart", "text"]

function compileEncoding(
  kind: OpenApiBodyKind,
  media: UnknownRecord
): Record<string, OpenApiPropertyEncoding> {
  if ((kind !== "form" && kind !== "multipart") || !isRecord(media.encoding)) return {}
  return Object.fromEntries(
    Object.entries(media.encoding).flatMap(([name, value]) => {
      if (!isRecord(value)) return []
      const styled = ["style", "explode", "allowReserved"].some((key) => value[key] !== undefined)
      return [
        [
          name,
          {
            ...(text(value.contentType) ? { contentType: text(value.contentType) } : {}),
            ...(styled ? { format: parameterFormat("query", value) } : {}),
          },
        ],
      ]
    })
  )
}

function compileRequestBody(
  resolver: OpenApiResolver,
  source: OperationSource,
  limitations: OpenApiLimitation[]
): { body: CompiledOpenApiRequestBody; schema: JsonSchema } | undefined {
  const found = resolver.object(source.operation.requestBody, source.pathDocument)
  if (!found || !isRecord(found.value.content)) return undefined
  const required = found.value.required === true
  const declared = Object.entries(found.value.content).filter(
    (entry): entry is [string, UnknownRecord] => isRecord(entry[1])
  )
  if (declared.length === 0) return undefined
  if (source.method === "get" || source.method === "head") {
    limitations.push({
      code: "unsupported-request-body",
      detail: source.method.toUpperCase(),
      blocking: required,
    })
    return undefined
  }
  const candidates = declared
    .flatMap(([contentType, media]) => {
      const kind = requestBodyKind(contentType)
      if (!kind) return []
      const schema = resolver.schema(media.schema, found.document, "request") ?? {}
      const needed = Array.isArray(schema.required) ? schema.required : []
      const properties = isRecord(schema.properties) ? schema.properties : {}
      const binary =
        kind === "multipart" || kind === "form"
          ? Object.keys(properties).filter((name) => isBinarySchema(properties[name]))
          : []
      return [{ contentType, media, kind, schema, properties, needed, binary }]
    })
    .sort((a, b) => {
      const files = Number(a.binary.length > 0) - Number(b.binary.length > 0)
      return files || BODY_PREFERENCE.indexOf(a.kind) - BODY_PREFERENCE.indexOf(b.kind)
    })
  const chosen = candidates.find(({ binary, needed }) => !binary.some((n) => needed.includes(n)))
  if (!chosen) {
    limitations.push({
      code: "unsupported-request-body",
      detail: declared.map(([contentType]) => contentType).join(", "),
      blocking: required,
    })
    return undefined
  }
  const { contentType, media, kind, schema, properties, binary } = chosen
  if (binary.length > 0) {
    limitations.push({
      code: "unsupported-request-body",
      detail: `${contentType}: ${binary.join(", ")}`,
      blocking: false,
    })
  }
  return {
    body: { contentType, kind, required, encoding: compileEncoding(kind, media) },
    schema:
      kind === "text"
        ? {
            type: "string",
            description:
              text(schema.description) ?? `The ${mediaTypeEssence(contentType)} document.`,
          }
        : binary.length > 0
          ? {
              ...schema,
              properties: Object.fromEntries(
                Object.entries(properties).filter(([name]) => !binary.includes(name))
              ),
            }
          : schema,
  }
}

function compileResponses(
  resolver: OpenApiResolver,
  source: OperationSource
): CompiledOpenApiResponse[] {
  if (!isRecord(source.operation.responses)) return []
  return Object.entries(source.operation.responses).flatMap(([status, value]) => {
    if (!/^(?:[1-5]\d\d|[1-5]XX|default)$/i.test(status)) return []
    const response = resolver.object(value, source.pathDocument)
    if (!response) return []
    const content = isRecord(response.value.content) ? response.value.content : {}
    return [
      {
        status: status === "default" ? status : status.toUpperCase(),
        content: Object.entries(content).map(([mediaType, media]) => {
          const schema = isRecord(media)
            ? resolver.schema(media.schema, response.document, "response")
            : undefined
          return { mediaType: mediaTypeEssence(mediaType), ...(schema ? { schema } : {}) }
        }),
      },
    ]
  })
}

/**
 * The declared response for a status: the exact code, then its range, then
 * `default` (3.1.1, Responses Object).
 */
export function responseForStatus(
  operation: Pick<CompiledOpenApiOperation, "responses">,
  status: number
): CompiledOpenApiResponse | undefined {
  const byStatus = (key: string) => operation.responses.find((entry) => entry.status === key)
  return (
    byStatus(String(status)) ?? byStatus(`${Math.trunc(status / 100)}XX`) ?? byStatus("default")
  )
}

/** The schema of a response body: the most specific media type that covers the one received. */
export function responseBodySchema(
  response: CompiledOpenApiResponse,
  contentType: string
): JsonSchema | undefined {
  const essence = mediaTypeEssence(contentType)
  if (!essence) return response.content.length === 1 ? response.content[0].schema : undefined
  const range = `${essence.split("/", 1)[0]}/*`
  return (
    response.content.find((entry) => entry.mediaType === essence) ??
    response.content.find((entry) => entry.mediaType === range) ??
    response.content.find((entry) => entry.mediaType === "*/*")
  )?.schema
}

function successSchema(responses: readonly CompiledOpenApiResponse[]): JsonSchema | undefined {
  const success = responses.filter((response) => /^2/.test(response.status))
  for (const response of [
    ...success,
    ...(success.length > 0 ? [] : responses.filter((entry) => entry.status === "default")),
  ]) {
    const json = response.content.find((entry) => isJsonMediaType(entry.mediaType))
    const schema = (json ?? response.content[0])?.schema
    if (schema) return schema
  }
  return undefined
}

function compileInputSchema(
  parameters: readonly CompiledOpenApiParameter[],
  schemas: ReadonlyMap<string, JsonSchema>,
  body?: { body: CompiledOpenApiRequestBody; schema: JsonSchema }
): JsonSchema {
  const properties: Record<string, JsonSchema> = {}
  const required: string[] = []
  for (const location of PARAMETER_LOCATIONS) {
    const group = parameters.filter((parameter) => parameter.in === location)
    if (group.length === 0) continue
    const names = group.filter((parameter) => parameter.required).map(({ name }) => name)
    properties[location] = {
      type: "object",
      properties: Object.fromEntries(
        group.map(({ name }) => [name, schemas.get(`${location}:${name}`) ?? {}])
      ),
      ...(names.length > 0 ? { required: names } : {}),
      additionalProperties: false,
    }
    if (names.length > 0) required.push(location)
  }
  if (body) {
    properties.body = body.schema
    if (body.body.required) required.push("body")
  }
  return {
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  }
}

function operationIdOf(operation: UnknownRecord, method: HttpMethodLower, path: string): string {
  return text(operation.operationId) ?? `${method}:${path}`
}

/** Each operation of a map of path items, with the path item it stands in. */
function* eachOperation(
  resolver: OpenApiResolver,
  items: unknown
): Generator<OperationSource & { operationId: string }> {
  if (!isRecord(items)) return
  for (const [path, entry] of Object.entries(items)) {
    if (path.startsWith("x-")) continue
    const item = resolver.object(entry, resolver.main)
    if (!item) continue
    for (const method of HTTP_METHODS) {
      const operation = item.value[method]
      if (!isRecord(operation)) continue
      yield {
        path,
        method,
        pathItem: item.value,
        pathDocument: item.document,
        operation,
        operationId: operationIdOf(operation, method, path),
      }
    }
  }
}

/** Parse, resolve, and compile an OpenAPI 3.x specification into a provider definition. */
export function compileOpenApiDocument(
  source: string | UnknownRecord,
  options: CompileOpenApiOptions = {}
): CompiledOpenApiProvider {
  const resolver = new OpenApiResolver(source, options)
  const document = resolver.main.root
  const version = typeof document.openapi === "string" ? document.openapi : ""
  if (!/^3\.(0|1|2)\.\d+(?:[-+].*)?$/.test(version)) {
    throw new OpenApiCompileError(
      "unsupported-version",
      version || (text(document.swagger) ? `Swagger ${document.swagger}` : undefined)
    )
  }
  const info = isRecord(document.info) ? document.info : {}
  const overrides = new Map(
    (options.riskOverrides ?? []).map((entry) => [entry.operationId, entry])
  )
  const securitySchemes = compileSecuritySchemes(resolver, document)
  const schemeById = new Map(securitySchemes.map((scheme) => [scheme.id, scheme]))
  const servers = new ServerCompiler(options)
  const documentServers = servers.compile(document.servers, resolver.main)

  const operations: CompiledOpenApiOperation[] = []
  const seenOperationIds = new Set<string>()
  for (const entry of eachOperation(resolver, document.paths)) {
    const { operation, operationId, method, path, pathItem, pathDocument } = entry
    if (seenOperationIds.has(operationId)) {
      throw new OpenApiCompileError("duplicate-operation-id", operationId)
    }
    seenOperationIds.add(operationId)
    const limitations: OpenApiLimitation[] = []
    if (method === "trace") limitations.push({ code: "unsupported-method", blocking: true })

    // The closest list wins whole: the operation's, its path's, the document's.
    const own = [operation.servers, pathItem.servers].find(
      (list) => Array.isArray(list) && list.length > 0
    )
    const serverUrls = own ? servers.compile(own, pathDocument) : documentServers
    if (serverUrls.length === 0) limitations.push({ code: "no-server", blocking: true })

    // The operation's list replaces the document's, and an empty one removes it.
    const security = compileSecurity(operation.security ?? document.security)
    if (usableSecurity({ securitySchemes }, { security }).length === 0) {
      const ids = [...new Set(security.flatMap((alternative) => Object.keys(alternative)))]
      limitations.push({
        code: "unsupported-auth",
        detail: ids
          .filter((id) => !schemeById.get(id)?.supported)
          .map((id) => {
            const scheme = schemeById.get(id)
            return `${id} (${scheme?.scheme ?? scheme?.type ?? "undeclared"})`
          })
          .join(", "),
        blocking: true,
      })
    }

    const { parameters, schemas } = compileParameters(
      resolver,
      entry,
      { schemes: securitySchemes, security },
      limitations
    )
    const body = compileRequestBody(resolver, entry, limitations)
    const responses = compileResponses(resolver, entry)
    const outputSchema = successSchema(responses)
    const override = overrides.get(operationId)
    operations.push({
      operationId,
      method: method.toUpperCase() as Uppercase<HttpMethodLower>,
      path,
      summary: text(operation.summary) ?? text(pathItem.summary),
      description: text(operation.description) ?? text(pathItem.description),
      ...(operation.deprecated === true ? { deprecated: true as const } : {}),
      risk: override?.risk ?? inferRisk(method),
      idempotency: override?.idempotency,
      inputSchema: compileInputSchema(parameters, schemas, body),
      ...(outputSchema ? { outputSchema } : {}),
      parameters,
      ...(body ? { requestBody: body.body } : {}),
      responses,
      security,
      serverUrls,
      limitations,
      callbackIds: isRecord(operation.callbacks) ? Object.keys(operation.callbacks) : [],
    })
  }

  const webhooks: CompiledOpenApiWebhook[] = []
  for (const entry of eachOperation(resolver, document.webhooks)) {
    const { parameters, schemas } = compileParameters(
      resolver,
      entry,
      { schemes: securitySchemes, security: [] },
      []
    )
    webhooks.push({
      id: entry.operationId,
      operationId: entry.operationId,
      method: entry.method.toUpperCase() as Uppercase<HttpMethodLower>,
      inputSchema: compileInputSchema(parameters, schemas, compileRequestBody(resolver, entry, [])),
      enabled: false,
    })
  }

  return {
    title: text(info.title) ?? "Imported API",
    version,
    documentVersion: text(info.version) ?? "unknown",
    allowedOrigins: [...new Set([...servers.servers.values()].map((server) => server.origin))],
    servers: [...servers.servers.values()],
    serverVariables: [...servers.variables.values()],
    unusableServers: [...servers.unusable].map(([url, reason]) => ({ url, reason })),
    externalRefs: [...resolver.externalRefs],
    securitySchemes,
    operations,
    webhooks,
  }
}
