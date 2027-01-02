/**
 * How an OpenAPI parameter or body becomes bytes on the wire.
 *
 * Parameters follow the style table of OpenAPI 3.1.1 ("Style Values" and
 * "Style Examples"), which is RFC 6570 expansion for everything that has an
 * RFC 6570 equivalent. Combinations the table marks n/a have no defined
 * result, so they are reported when the document is compiled
 * ({@link parameterFormatProblem}) instead of being guessed at send time.
 * Bodies are encoded by their media type, and a media type without an encoder
 * here is likewise named at compile time ({@link requestBodyKind}).
 */

export type OpenApiParameterLocation = "path" | "query" | "header" | "cookie"

export type OpenApiParameterStyle =
  "matrix" | "label" | "simple" | "form" | "spaceDelimited" | "pipeDelimited" | "deepObject"

/** How one parameter, or one property of a form body, is written. */
export interface OpenApiParameterFormat {
  style: OpenApiParameterStyle
  explode: boolean
  allowReserved: boolean
  /** Set for a parameter described with `content`: its value is one document of this type. */
  contentType?: string
}

/** The body encoders. `text` sends a string the caller wrote out, unchanged. */
export type OpenApiBodyKind = "json" | "form" | "multipart" | "text"

/** How one property of a form or multipart body is written, when the document says. */
export interface OpenApiPropertyEncoding {
  contentType?: string
  /** Present when `style`, `explode` or `allowReserved` is set; `contentType` is then ignored. */
  format?: OpenApiParameterFormat
}

export interface OpenApiRequestBodyFormat {
  contentType: string
  kind: OpenApiBodyKind
  encoding: Record<string, OpenApiPropertyEncoding>
}

const STYLES_BY_LOCATION: Record<OpenApiParameterLocation, readonly OpenApiParameterStyle[]> = {
  path: ["simple", "label", "matrix"],
  query: ["form", "spaceDelimited", "pipeDelimited", "deepObject"],
  header: ["simple"],
  cookie: ["form"],
}

/** The essence of a media type: no parameters, lower case. */
export function mediaTypeEssence(value: string): string {
  return value.split(";", 1)[0].trim().toLowerCase()
}

export function isJsonMediaType(value: string): boolean {
  const essence = mediaTypeEssence(value)
  return essence === "application/json" || essence === "text/json" || essence.endsWith("+json")
}

/** Written by hand as text: plain text, CSV, XML, YAML, GraphQL and newline-delimited JSON. */
export function isTextMediaType(value: string): boolean {
  const essence = mediaTypeEssence(value)
  return (
    (essence.startsWith("text/") && !essence.endsWith("/*")) ||
    essence.endsWith("+xml") ||
    essence.endsWith("+yaml") ||
    [
      "application/xml",
      "application/yaml",
      "application/x-yaml",
      "application/graphql",
      "application/x-ndjson",
      "application/jsonl",
      "application/javascript",
    ].includes(essence)
  )
}

/** The encoder of a request media type, or `null` when nothing here can write it. */
export function requestBodyKind(mediaType: string): OpenApiBodyKind | null {
  const essence = mediaTypeEssence(mediaType)
  // A wildcard leaves the choice to the client, and every body value here is JSON.
  if (isJsonMediaType(essence) || essence === "*/*" || essence === "application/*") return "json"
  if (essence === "application/x-www-form-urlencoded") return "form"
  if (essence === "multipart/form-data") return "multipart"
  return isTextMediaType(essence) ? "text" : null
}

/** What `style` and `explode` default to at a location. */
export function parameterFormat(
  location: OpenApiParameterLocation,
  given: { style?: unknown; explode?: unknown; allowReserved?: unknown }
): OpenApiParameterFormat {
  const style = (
    typeof given.style === "string" ? given.style : STYLES_BY_LOCATION[location][0]
  ) as OpenApiParameterStyle
  return {
    style,
    explode:
      typeof given.explode === "boolean"
        ? given.explode
        : // `deepObject` has one defined form, which the specification lists as exploded.
          style === "form" || style === "deepObject",
    allowReserved: location === "query" && given.allowReserved === true,
  }
}

/**
 * Why a parameter cannot be written, or `null`. `schemaType` is the declared
 * type when there is a single one; a value that turns out to be something else
 * is refused when it is sent.
 */
export function parameterFormatProblem(
  location: OpenApiParameterLocation,
  format: OpenApiParameterFormat,
  schemaType?: string
): string | null {
  if (format.contentType !== undefined) {
    return isJsonMediaType(format.contentType) || isTextMediaType(format.contentType)
      ? null
      : format.contentType
  }
  if (!STYLES_BY_LOCATION[location].includes(format.style)) return `style: ${format.style}`
  if ((format.style === "spaceDelimited" || format.style === "pipeDelimited") && format.explode)
    return `style: ${format.style}, explode: true`
  const scalar = schemaType !== undefined && schemaType !== "array" && schemaType !== "object"
  if (
    (format.style === "deepObject" && (scalar || schemaType === "array")) ||
    ((format.style === "spaceDelimited" || format.style === "pipeDelimited") && scalar)
  )
    return `style: ${format.style}, type: ${schemaType}`
  return null
}

/** RFC 6570 simple expansion: everything but unreserved characters is percent-encoded. */
function encodeUnreserved(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  )
}

/**
 * Reserved expansion inside a query string: reserved characters and existing
 * percent-encoded triples pass, except the ones a query string cannot hold
 * (`[`, `]`, `#`) or reads as syntax (`&`, `+`).
 */
function encodeReserved(value: string): string {
  return value
    .split(/(%[0-9A-Fa-f]{2})/)
    .map((part, index) =>
      index % 2 === 1
        ? part
        : encodeURIComponent(part).replace(/%(?:3A|2F|3F|40|24|2C|3B|3D)/g, decodeURIComponent)
    )
    .join("")
}

type Scalar = string | number | boolean

function isScalar(value: unknown): value is Scalar {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
}

function scalar(value: unknown, name: string): string {
  if (isScalar(value)) return String(value)
  throw new Error(`OpenAPI parameter "${name}" cannot hold a nested value`)
}

/** RFC 6570 calls these undefined: they expand to nothing at all. */
function isUndefinedValue(value: unknown): boolean {
  if (value === undefined || value === null) return true
  if (Array.isArray(value)) return value.every((entry) => entry === undefined || entry === null)
  return typeof value === "object" && objectEntries(value).length === 0
}

function objectEntries(value: object): [string, unknown][] {
  return Object.entries(value).filter(([, entry]) => entry !== undefined && entry !== null)
}

function listValues(value: unknown[], name: string): string[] {
  return value
    .filter((entry) => entry !== undefined && entry !== null)
    .map((entry) => scalar(entry, name))
}

function contentValue(value: unknown, format: OpenApiParameterFormat, name: string): string {
  return isJsonMediaType(format.contentType ?? "") ? JSON.stringify(value) : scalar(value, name)
}

/** A `{name}` of the path template, percent-encoded. */
export function serializePathParameter(
  name: string,
  value: unknown,
  format: OpenApiParameterFormat
): string {
  if (isUndefinedValue(value)) throw new Error(`OpenAPI path parameter "${name}" is required`)
  const encode = encodeUnreserved
  if (format.contentType !== undefined) return encode(contentValue(value, format, name))
  const prefix = format.style === "label" ? "." : ""
  const key = encode(name)
  let expanded: string
  if (Array.isArray(value)) {
    const items = listValues(value, name).map(encode)
    if (format.style === "matrix") {
      expanded = format.explode
        ? items.map((item) => `;${key}=${item}`).join("")
        : `;${key}=${items.join(",")}`
    } else {
      expanded = prefix + items.join(format.style === "label" && format.explode ? "." : ",")
    }
  } else if (typeof value === "object") {
    const pairs = objectEntries(value as object).map(
      ([entry, item]) => [encode(entry), encode(scalar(item, `${name}.${entry}`))] as const
    )
    if (format.style === "matrix") {
      expanded = format.explode
        ? pairs.map(([entry, item]) => `;${entry}=${item}`).join("")
        : `;${key}=${pairs.flat().join(",")}`
    } else {
      expanded =
        prefix +
        (format.explode
          ? pairs
              .map(([entry, item]) => `${entry}=${item}`)
              .join(format.style === "label" ? "." : ",")
          : pairs.flat().join(","))
    }
  } else {
    const item = encode(scalar(value, name))
    expanded = format.style === "matrix" ? `;${key}=${item}` : prefix + item
  }
  if (expanded === "") throw new Error(`OpenAPI path parameter "${name}" must not be empty`)
  return expanded
}

/** The `name=value` segments of one query parameter; none for an undefined value. */
export function serializeQueryParameter(
  name: string,
  value: unknown,
  format: OpenApiParameterFormat
): string[] {
  if (isUndefinedValue(value)) return []
  const encode = format.allowReserved ? encodeReserved : encodeUnreserved
  const key = encodeUnreserved(name)
  if (format.contentType !== undefined) {
    return [`${key}=${encodeUnreserved(contentValue(value, format, name))}`]
  }
  if (format.style === "deepObject") {
    if (typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`OpenAPI parameter "${name}" must be an object`)
    }
    return objectEntries(value as object).map(
      ([entry, item]) =>
        `${key}%5B${encodeUnreserved(entry)}%5D=${encode(scalar(item, `${name}.${entry}`))}`
    )
  }
  const delimiter =
    format.style === "spaceDelimited" ? "%20" : format.style === "pipeDelimited" ? "%7C" : ","
  if (Array.isArray(value)) {
    const items = listValues(value, name).map(encode)
    return format.explode
      ? items.map((item) => `${key}=${item}`)
      : [`${key}=${items.join(delimiter)}`]
  }
  if (typeof value === "object") {
    const pairs = objectEntries(value as object).map(
      ([entry, item]) =>
        [encodeUnreserved(entry), encode(scalar(item, `${name}.${entry}`))] as const
    )
    return format.explode
      ? pairs.map(([entry, item]) => `${entry}=${item}`)
      : [`${key}=${pairs.flat().join(delimiter)}`]
  }
  if (delimiter !== ",") throw new Error(`OpenAPI parameter "${name}" must be a list`)
  return [`${key}=${encode(scalar(value, name))}`]
}

/**
 * A header value. Headers are not percent-encoded (3.1.1, Appendix D), so a
 * value that cannot stand in one is refused here; the transport would drop or
 * mangle it.
 */
export function serializeHeaderParameter(
  name: string,
  value: unknown,
  format: OpenApiParameterFormat
): string | undefined {
  if (isUndefinedValue(value)) return undefined
  let text: string
  if (format.contentType !== undefined) text = contentValue(value, format, name)
  else if (Array.isArray(value)) text = listValues(value, name).join(",")
  else if (typeof value === "object") {
    const pairs = objectEntries(value as object).map(
      ([entry, item]) => [entry, scalar(item, `${name}.${entry}`)] as const
    )
    text = format.explode
      ? pairs.map(([entry, item]) => `${entry}=${item}`).join(",")
      : pairs.flat().join(",")
  } else text = scalar(value, name)
  if (!/^[\t\x20-\x7e\x80-\xff]*$/.test(text)) {
    throw new Error(`OpenAPI header "${name}" holds characters a header cannot carry`)
  }
  return text
}

/**
 * One `name=value` cookie pair. `style: form` is only well defined for a
 * single value (3.1.1, Appendix D): several values have no cookie syntax.
 */
export function serializeCookieParameter(
  name: string,
  value: unknown,
  format: OpenApiParameterFormat
): string | undefined {
  if (isUndefinedValue(value)) return undefined
  const text =
    format.contentType !== undefined ? contentValue(value, format, name) : scalar(value, name)
  return `${encodeUnreserved(name)}=${encodeUnreserved(text)}`
}

/** One `application/x-www-form-urlencoded` pair: RFC 1866, so a space is `+`. */
function formPair(name: string, value: string): string {
  return new URLSearchParams([[name, value]]).toString()
}

/** A form property without a `style`: text for a scalar, JSON for anything nested. */
function partText(value: unknown): string {
  return isScalar(value) ? String(value) : JSON.stringify(value)
}

function bodyProperties(value: unknown, contentType: string): [string, unknown][] {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`OpenAPI ${contentType} body must be an object`)
  }
  return objectEntries(value as object)
}

function encodeForm(body: OpenApiRequestBodyFormat, value: unknown): string {
  const pairs: string[] = []
  for (const [name, entry] of bodyProperties(value, body.contentType)) {
    const format = body.encoding[name]?.format
    if (format) {
      pairs.push(...serializeQueryParameter(name, entry, format))
      continue
    }
    for (const item of Array.isArray(entry) ? entry : [entry]) {
      if (item !== undefined && item !== null) pairs.push(formPair(name, partText(item)))
    }
  }
  return pairs.join("&")
}

/** RFC 7578 §2 and the WHATWG form encoder: the three characters that would end the name. */
function partName(name: string): string {
  return name.replace(/"/g, "%22").replace(/\r/g, "%0D").replace(/\n/g, "%0A")
}

function encodeMultipart(body: OpenApiRequestBodyFormat, value: unknown, boundary: string): string {
  const parts: string[] = []
  const append = (name: string, text: string, contentType?: string) => {
    parts.push(
      `--${boundary}\r\nContent-Disposition: form-data; name="${partName(name)}"\r\n` +
        (contentType ? `Content-Type: ${contentType}\r\n` : "") +
        `\r\n${text}\r\n`
    )
  }
  for (const [name, entry] of bodyProperties(value, body.contentType)) {
    const { format, contentType } = body.encoding[name] ?? {}
    if (format) {
      // The pieces of the query form, without the percent-encoding a part does not use.
      for (const pair of serializeQueryParameter(name, entry, format)) {
        const separator = pair.indexOf("=")
        append(
          decodeURIComponent(pair.slice(0, separator)),
          decodeURIComponent(pair.slice(separator + 1))
        )
      }
      continue
    }
    for (const item of Array.isArray(entry) ? entry : [entry]) {
      if (item === undefined || item === null) continue
      const declared = contentType?.split(",", 1)[0].trim()
      append(name, partText(item), declared ?? (isScalar(item) ? undefined : "application/json"))
    }
  }
  return `${parts.join("")}--${boundary}--\r\n`
}

/** Write a body, and say under which `Content-Type`. Always text: no operation here sends bytes. */
export function encodeRequestBody(
  body: OpenApiRequestBodyFormat,
  value: unknown,
  newBoundary: () => string = () => `cognia-${crypto.randomUUID()}`
): { contentType: string; body: string } {
  switch (body.kind) {
    case "json":
      return {
        contentType: isJsonMediaType(body.contentType) ? body.contentType : "application/json",
        body: JSON.stringify(value),
      }
    case "form":
      return { contentType: "application/x-www-form-urlencoded", body: encodeForm(body, value) }
    case "multipart": {
      const boundary = newBoundary()
      return {
        contentType: `multipart/form-data; boundary=${boundary}`,
        body: encodeMultipart(body, value, boundary),
      }
    }
    case "text":
      if (!isScalar(value)) throw new Error(`OpenAPI ${body.contentType} body must be text`)
      return { contentType: body.contentType, body: String(value) }
  }
}
