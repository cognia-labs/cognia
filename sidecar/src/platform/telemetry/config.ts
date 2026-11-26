// Trace destinations as the host sends them in the process-level
// `{ type: "telemetry", config }` message.
//
// This is the ONLY way a destination or credential reaches the sidecar: not
// argv, not the process environment (which every child would inherit). The
// host sends it right after spawn and again whenever the user changes a
// destination, and the sidecar swaps exporters in place without restarting,
// so a running turn is never interrupted by a settings change.

/** Which content classes the user allowed Langfuse to record. Generic OTLP and PostHog never record content. */
export interface ContentConsent {
  model: boolean
  tool: boolean
}

export interface OtlpDestination {
  /** Full OTLP/HTTP traces URL. */
  endpoint: string
  /** Resolved by the host (Grafana Basic auth comes from its keyring). */
  headers: Record<string, string>
}

export interface PostHogDestination {
  id: string
  host: string
  projectToken: string
}

export interface LangfuseDestination {
  publicKey: string
  secretKey: string
  baseUrl: string
  environment?: string
  release?: string
  consent: ContentConsent
}

export interface TelemetryConfig {
  serviceName: string
  /** `deployment.environment.name`; empty means unset. */
  environment: string
  /** PostHog person for the sidecar's half of a turn. */
  installationId: string
  otlp: OtlpDestination | null
  posthog: PostHogDestination[]
  langfuse: LangfuseDestination | null
}

export const SILENT_TELEMETRY: TelemetryConfig = Object.freeze({
  serviceName: "cognia-sidecar",
  environment: "",
  installationId: "",
  otlp: null,
  posthog: [],
  langfuse: null,
}) as TelemetryConfig

export function hasTelemetryDestination(config: TelemetryConfig): boolean {
  return Boolean(config.otlp || config.posthog.length > 0 || config.langfuse)
}

type ParseResult = { ok: true; config: TelemetryConfig } | { ok: false; error: string }

/** An http(s) URL without embedded credentials, query or fragment. */
function httpUrl(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  try {
    const url = new URL(trimmed)
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null
    if (url.search || url.hash) return null
    return trimmed
  } catch {
    return null
  }
}

function text(value: unknown, max = 512): string {
  return typeof value === "string" ? value.trim().slice(0, max) : ""
}

function parseHeaders(value: unknown): Record<string, string> | null {
  if (value === undefined || value === null) return {}
  if (typeof value !== "object" || Array.isArray(value)) return null
  const headers: Record<string, string> = {}
  for (const [name, headerValue] of Object.entries(value)) {
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) return null
    if (typeof headerValue !== "string" || /[\r\n]/.test(headerValue)) return null
    headers[name.toLowerCase()] = headerValue
  }
  return headers
}

function parseOtlp(value: unknown): OtlpDestination | null | undefined {
  if (value === undefined || value === null) return null
  if (typeof value !== "object" || Array.isArray(value)) return undefined
  const raw = value as { endpoint?: unknown; headers?: unknown }
  const endpoint = httpUrl(raw.endpoint)
  const headers = parseHeaders(raw.headers)
  if (!endpoint || !headers) return undefined
  return { endpoint, headers }
}

/**
 * Only project tokens (`phc_…`) on an http(s) host without credentials pass;
 * anything else, including a personal API key, is dropped.
 *
 * Each PostHog project receives a span once: an entry naming a project (host
 * and token) or an id already listed is dropped, so the managed and the
 * bring-your-own destinations pointing at the same project, or one entry sent
 * twice, do not double every event.
 */
function parsePostHog(value: unknown): PostHogDestination[] {
  if (!Array.isArray(value)) return []
  const projects = new Set<string>()
  const ids = new Set<string>()
  return value.flatMap((item: unknown): PostHogDestination[] => {
    if (!item || typeof item !== "object") return []
    const raw = item as { id?: unknown; host?: unknown; projectToken?: unknown }
    const host = httpUrl(typeof raw.host === "string" ? raw.host.trim().replace(/\/$/, "") : "")
    const projectToken = text(raw.projectToken)
    if (
      !host ||
      projectToken.length <= "phc_".length ||
      !projectToken.startsWith("phc_") ||
      /\s/.test(projectToken)
    ) {
      return []
    }
    const id = text(raw.id, 64) || "posthog"
    const project = `${new URL(host).origin}|${projectToken}`
    if (projects.has(project) || ids.has(id)) return []
    projects.add(project)
    ids.add(id)
    return [{ id, host, projectToken }]
  })
}

function parseLangfuse(value: unknown): LangfuseDestination | null | undefined {
  if (value === undefined || value === null) return null
  if (typeof value !== "object" || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  const baseUrl = httpUrl(raw.baseUrl)
  const publicKey = text(raw.publicKey)
  const secretKey = typeof raw.secretKey === "string" ? raw.secretKey : ""
  if (!baseUrl || !publicKey || !secretKey) return undefined
  return {
    publicKey,
    secretKey,
    baseUrl: baseUrl.replace(/\/$/, ""),
    ...(text(raw.environment) ? { environment: text(raw.environment) } : {}),
    ...(text(raw.release) ? { release: text(raw.release) } : {}),
    consent: {
      model: raw.captureModelContent === true,
      tool: raw.captureToolContent === true,
    },
  }
}

/**
 * Validate the `config` of a `telemetry` message. A malformed destination
 * refuses the whole message rather than silently applying the rest: the host
 * then learns from `telemetry_applied` that nothing changed.
 */
export function parseTelemetryConfig(value: unknown): ParseResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, error: "telemetry config must be an object" }
  }
  const raw = value as Record<string, unknown>
  const otlp = parseOtlp(raw.otlp)
  if (otlp === undefined) return { ok: false, error: "invalid OTLP destination" }
  const langfuse = parseLangfuse(raw.langfuse)
  if (langfuse === undefined) return { ok: false, error: "invalid Langfuse destination" }
  return {
    ok: true,
    config: {
      serviceName: text(raw.serviceName, 128) || SILENT_TELEMETRY.serviceName,
      environment: text(raw.environment, 128),
      installationId: text(raw.installationId),
      otlp,
      posthog: parsePostHog(raw.posthog),
      langfuse,
    },
  }
}

/** Value equality, so re-sending an unchanged config does not rebuild exporters. */
export function sameTelemetryConfig(a: TelemetryConfig, b: TelemetryConfig): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}
