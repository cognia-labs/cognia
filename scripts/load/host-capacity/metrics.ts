/**
 * Reads a Host's own counts and gauges (ADR-0259 §11): the Prometheus text
 * exposition its `/metrics` serves, and, when the run has one, a Prometheus
 * server's HTTP API for cAdvisor's container CPU and memory.
 *
 * The counters the runner checks itself against:
 *
 * - `cognia_turns_total{rail,outcome,failure_class}`: one per settled send,
 *   by `outcome` (completed / failed / cancelled), summed over every rail;
 * - `cognia_rpc_rejections_total{plane="public",reason}`: refusals before a
 *   command ran, `rate_limited` and `quota_exceeded` (429) and `capacity` (a
 *   503 from a full brain bridge). `unavailable` is not a capacity refusal
 *   and is not compared.
 *
 * `/metrics` is operator-only: loopback, or the bearer token the Host reads
 * from `COGNIA_METRICS_OPERATOR_TOKEN_FILE`.
 */

export interface MetricSample {
  name: string
  labels: Record<string, string>
  value: number
}

/** The counts the runner and the Host both keep, cumulative or as a window's delta. */
export interface HostCounts {
  completed: number
  failed: number
  cancelled: number
  rateLimited: number
  quotaExceeded: number
  capacity: number
}

export const ZERO_COUNTS: HostCounts = Object.freeze({
  completed: 0,
  failed: 0,
  cancelled: 0,
  rateLimited: 0,
  quotaExceeded: 0,
  capacity: 0,
})

export const COUNT_FIELDS = [
  "completed",
  "failed",
  "cancelled",
  "rateLimited",
  "quotaExceeded",
  "capacity",
] as const satisfies readonly (keyof HostCounts)[]

export interface HostGauges {
  /** `cognia_rpc_in_flight{plane="public"}`. */
  rpcInFlight: number | null
  brainRssBytes: number | null
  personBrainsRunning: number | null
  /** `cognia_person_brain_rss_bytes` summed over the Host's person brains. */
  personBrainRssBytes: number | null
}

function unescapeLabel(value: string): string {
  return value.replace(/\\(["\\n])/g, (_, c: string) => (c === "n" ? "\n" : c))
}

function parseValue(text: string): number {
  if (text === "+Inf") return Infinity
  if (text === "-Inf") return -Infinity
  return Number(text)
}

/**
 * The samples of a text exposition (version 0.0.4). Comments and blank lines
 * are skipped; a line that is not a sample is an error, so a page that is not
 * an exposition (a login page, a proxy's error) is never read as zeroes.
 */
export function parseExposition(text: string): MetricSample[] {
  const samples: MetricSample[] = []
  for (const [index, raw] of text.split("\n").entries()) {
    const line = raw.trim()
    if (line === "" || line.startsWith("#")) continue
    const head = /^([a-zA-Z_:][a-zA-Z0-9_:]*)/.exec(line)
    if (!head) throw new Error(`metrics line ${index + 1} is not a sample: ${line.slice(0, 120)}`)
    const name = head[1]
    let rest = line.slice(name.length)
    const labels: Record<string, string> = {}
    if (rest.startsWith("{")) {
      const close = /^\{((?:[^"}]|"(?:[^"\\]|\\.)*")*)\}/.exec(rest)
      if (!close) throw new Error(`metrics line ${index + 1} has unterminated labels`)
      const pair = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"/g
      for (let match = pair.exec(close[1]); match; match = pair.exec(close[1])) {
        labels[match[1]] = unescapeLabel(match[2])
      }
      rest = rest.slice(close[0].length)
    }
    const fields = rest.trim().split(/\s+/)
    const value = parseValue(fields[0] ?? "")
    if (fields[0] === undefined || fields[0] === "" || Number.isNaN(value)) {
      if (fields[0] !== "NaN") {
        throw new Error(`metrics line ${index + 1} has no value: ${line.slice(0, 120)}`)
      }
    }
    samples.push({ name, labels, value })
  }
  return samples
}

function matches(sample: MetricSample, name: string, where: Record<string, string>): boolean {
  if (sample.name !== name) return false
  return Object.entries(where).every(([key, value]) => sample.labels[key] === value)
}

/** The sum of `name`'s series that carry `where`'s labels; null when none does. */
export function sumOf(
  samples: readonly MetricSample[],
  name: string,
  where: Record<string, string> = {}
): number | null {
  let total: number | null = null
  for (const sample of samples) {
    if (matches(sample, name, where)) total = (total ?? 0) + sample.value
  }
  return total
}

/** The Host's cumulative counts. A counter the Host has not reported yet is 0. */
export function hostCountsOf(samples: readonly MetricSample[]): HostCounts {
  const turns = (outcome: string) => sumOf(samples, "cognia_turns_total", { outcome }) ?? 0
  const rejections = (reason: string) =>
    sumOf(samples, "cognia_rpc_rejections_total", { plane: "public", reason }) ?? 0
  return {
    completed: turns("completed"),
    failed: turns("failed"),
    cancelled: turns("cancelled"),
    rateLimited: rejections("rate_limited"),
    quotaExceeded: rejections("quota_exceeded"),
    capacity: rejections("capacity"),
  }
}

/**
 * Whether the page is the Host's: both counters' families are declared. A
 * Host whose binary predates them would otherwise read as "nothing happened".
 */
export function exposesHostCounters(text: string): boolean {
  return (
    /^# TYPE cognia_turns_total counter$/m.test(text) &&
    /^# TYPE cognia_rpc_rejections_total counter$/m.test(text)
  )
}

export function countsDelta(after: HostCounts, before: HostCounts): HostCounts {
  return Object.fromEntries(
    COUNT_FIELDS.map((field) => [field, after[field] - before[field]])
  ) as unknown as HostCounts
}

export function hostGaugesOf(samples: readonly MetricSample[]): HostGauges {
  return {
    rpcInFlight: sumOf(samples, "cognia_rpc_in_flight", { plane: "public" }),
    brainRssBytes: sumOf(samples, "cognia_brain_rss_bytes"),
    personBrainsRunning: sumOf(samples, "cognia_person_brains_running"),
    personBrainRssBytes: sumOf(samples, "cognia_person_brain_rss_bytes"),
  }
}

export type Scrape =
  { ok: true; text: string; samples: MetricSample[] } | { ok: false; error: string }

export interface ScrapeOptions {
  url: string
  /** The operator bearer token, when the runner is not on the Host's loopback. */
  token?: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

/** One read of `/metrics`. Never throws: a failed read is a window the run cannot check. */
export async function scrapeMetrics(options: ScrapeOptions): Promise<Scrape> {
  const fetchImpl = options.fetchImpl ?? fetch
  try {
    const response = await fetchImpl(options.url, {
      headers: options.token ? { Authorization: `Bearer ${options.token}` } : {},
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    })
    const text = await response.text()
    if (response.status !== 200) {
      return { ok: false, error: `${options.url} answered ${response.status}` }
    }
    if (!exposesHostCounters(text)) {
      return {
        ok: false,
        error: `${options.url} does not declare cognia_turns_total and cognia_rpc_rejections_total`,
      }
    }
    return { ok: true, text, samples: parseExposition(text) }
  } catch (error) {
    return { ok: false, error: `${options.url}: ${error instanceof Error ? error.message : error}` }
  }
}

export interface ContainerQuery {
  /** A Prometheus server's base URL, e.g. http://localhost:9090. */
  prometheusUrl: string
  /** A regular expression over cAdvisor's `name` label (the Host's container). */
  container: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

export interface ContainerUsage {
  cpuCores: number | null
  memoryBytes: number | null
}

/** PromQL for the container's CPU cores in use and working-set memory. */
export function containerQueries(container: string): { cpu: string; memory: string } {
  const selector = `{name=~${JSON.stringify(container)}}`
  return {
    cpu: `sum(rate(container_cpu_usage_seconds_total${selector}[30s]))`,
    memory: `sum(container_memory_working_set_bytes${selector})`,
  }
}

/** The value of an instant-vector query's result, summed; null when it is empty. */
export function instantValue(body: unknown): number | null {
  const data = (body as { status?: string; data?: { result?: unknown } } | null) ?? null
  if (data?.status !== "success" || !Array.isArray(data.data?.result)) return null
  let total: number | null = null
  for (const series of data.data.result as Array<{ value?: [number, string] }>) {
    const value = Number(series?.value?.[1])
    if (Number.isFinite(value)) total = (total ?? 0) + value
  }
  return total
}

async function query(options: ContainerQuery, promql: string): Promise<number | null> {
  const fetchImpl = options.fetchImpl ?? fetch
  try {
    const url = new URL("/api/v1/query", options.prometheusUrl)
    url.searchParams.set("query", promql)
    const response = await fetchImpl(url, {
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    })
    if (response.status !== 200) return null
    return instantValue(await response.json())
  } catch {
    return null
  }
}

export async function containerUsage(options: ContainerQuery): Promise<ContainerUsage> {
  const queries = containerQueries(options.container)
  const [cpuCores, memoryBytes] = await Promise.all([
    query(options, queries.cpu),
    query(options, queries.memory),
  ])
  return { cpuCores, memoryBytes }
}
