/**
 * Translates a Dify HTTP Request node into the parameters of `io.http`.
 *
 * Formats of Dify 1.16 (graphon 0.6.0): `headers` and `params` are text with
 * one `name: value` per line, and `body.data` is a list of
 * `{ key, type, value }` items. Older exports hold the body as plain text.
 */

import { hasNoLeakingPiiDeep } from "@cognia/redact"
import { isAuthHeaderName, type HttpStepAuth } from "@/lib/workflow/credentials/http-auth"
import type { DifyReferences, DifyReferenceSite } from "./dify-references"
import type { DifyReport } from "./dify-issues"

type JsonRecord = Record<string, unknown>

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"])
/** `io.http` looks for these two under exactly this spelling. */
const HEADER_SPELLING: Record<string, string> = { "content-type": "Content-Type", accept: "Accept" }
const AUTH_TYPES: Record<string, HttpStepAuth["type"]> = {
  bearer: "bearer",
  basic: "basic",
  custom: "header",
}
const CREDENTIAL_HEADER = /authorization|cookie|token|secret|key/i
const EXPRESSION = /(\{\{[^{}]*\}\})/

const asRecord = (value: unknown): JsonRecord | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : undefined

const stringValue = (value: unknown): string => (typeof value === "string" ? value : "")

/** The `name: value` lines of a setting; a line without a colon has no value. */
function lines(text: unknown): [string, string][] {
  return stringValue(text)
    .split(/\r?\n/)
    .map((line): [string, string] => {
      const colon = line.indexOf(":")
      return colon < 0
        ? [line.trim(), ""]
        : [line.slice(0, colon).trim(), line.slice(colon + 1).trim()]
    })
    .filter(([name]) => name.length > 0)
}

const hasExpression = (text: string): boolean => text.includes("{{")

/** Percent-encodes everything but the expressions, which are filled in later. */
const encode = (text: string): string =>
  text
    .split(EXPRESSION)
    .map((part) => (hasExpression(part) ? part : encodeURIComponent(part)))
    .join("")

export function difyHttpParams(
  data: JsonRecord,
  references: DifyReferences,
  site: DifyReferenceSite,
  report: DifyReport
): JsonRecord {
  const template = (text: string) => references.template(text, site)

  /** `a=1&b=2`, with a warning when a value is only known at run time. */
  function query(pairs: [string, string][]): string {
    const encoded = pairs.map(([name, value]) => [encode(template(name)), encode(template(value))])
    if (encoded.flat().some(hasExpression)) report.warn("httpEncoding", site.path)
    return encoded.map((pair) => pair.join("=")).join("&")
  }

  function headerRecord(): Record<string, string> {
    const headers: Record<string, string> = {}
    for (const [rawName, rawValue] of lines(data.headers)) {
      if (hasExpression(rawName)) {
        report.block("httpHeaderName", site.path)
        continue
      }
      const name = HEADER_SPELLING[rawName.toLowerCase()] ?? rawName
      headers[name] = template(rawValue)
      if (CREDENTIAL_HEADER.test(name) && hasExpression(headers[name])) {
        report.warn("httpCredential", site.path, { name })
      }
    }
    return headers
  }

  /** How the request authenticates. The key in the file is left behind. */
  function requestAuth(): HttpStepAuth | undefined {
    const authorization = asRecord(data.authorization)
    if (authorization?.type !== "api-key") return undefined
    const config = asRecord(authorization.config)
    const type = AUTH_TYPES[stringValue(config?.type)] ?? "bearer"
    const header = stringValue(config?.header).trim() || "Authorization"
    if (!isAuthHeaderName(header)) {
      report.block("httpHeaderName", site.path)
      return undefined
    }
    report.warn("httpKeyNotImported", site.path)
    return type === "header" || header.toLowerCase() !== "authorization"
      ? { type, header }
      : { type }
  }

  /** The body text and the content type Dify sends with it. */
  function requestBody(): { text: string; contentType: string } | undefined {
    const body = asRecord(data.body)
    const type = stringValue(body?.type) || "none"
    if (!body || type === "none") return undefined
    const items = Array.isArray(body.data) ? body.data.map(asRecord) : []
    const text = Array.isArray(body.data) ? stringValue(items[0]?.value) : stringValue(body.data)
    if (type === "json") {
      const translated = template(text)
      if (hasExpression(translated) || !isJson(translated)) report.warn("httpJson", site.path)
      return { text: translated, contentType: "application/json" }
    }
    if (type === "raw-text") return { text: template(text), contentType: "text/plain" }
    if (type === "x-www-form-urlencoded") {
      const fields = Array.isArray(body.data)
        ? items.map((item): [string, string] => [stringValue(item?.key), stringValue(item?.value)])
        : lines(body.data)
      return {
        text: query(fields.filter(([name, value]) => name || value)),
        contentType: "application/x-www-form-urlencoded",
      }
    }
    report.block("httpBody", site.path, { type })
    return undefined
  }

  const method = stringValue(data.method).toUpperCase() || "GET"
  if (!METHODS.has(method)) report.block("httpMethod", site.path, { method })

  const auth = requestAuth()
  const headers = headerRecord()
  const body = requestBody()
  const sendsBody = method !== "GET"
  if (body?.text && !sendsBody) report.warn("httpBodyUnsent", site.path, { method })
  if (body?.text && sendsBody) headers["Content-Type"] ??= body.contentType

  // A fragment never reaches the server, and would swallow the parameters.
  const address = template(stringValue(data.url)).split("#")[0]
  const parameters = query(lines(data.params))
  const url = parameters ? `${address}${address.includes("?") ? "&" : "?"}${parameters}` : address

  const timeout = asRecord(data.timeout)
  if (["connect", "read", "write"].some((part) => Number(timeout?.[part]) > 0)) {
    report.warn("httpTimeout", site.path)
  }
  if (data.ssl_verify === false) report.warn("httpCertificate", site.path)
  // Dify itself fails the step only when it has something to do about it.
  if (!data.error_strategy && asRecord(data.retry_config)?.retry_enabled !== true) {
    report.warn("httpStatus", site.path)
  }

  const request = {
    url,
    ...(auth ? { auth } : {}),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    ...(body?.text && sendsBody ? { body: body.text } : {}),
  }
  // Only what the file itself holds: the names inside expressions are not sent.
  const written = [request.url, ...Object.values(headers), request.body ?? ""].map((text) =>
    text
      .split(EXPRESSION)
      .filter((part) => !hasExpression(part))
      .join(" ")
  )
  if (!hasNoLeakingPiiDeep(written)) report.block("httpSecret", site.path)

  return { method, ...request, piiGate: "redact" }
}

function isJson(text: string): boolean {
  if (!text) return true
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}
