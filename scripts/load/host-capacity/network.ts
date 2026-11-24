/**
 * The weak network between the runner and the Host (ADR-0259 §11): a
 * scenario's toxics, applied through Toxiproxy's HTTP API to the proxy that
 * carries the devices' HTTPS RPC and event WebSocket.
 *
 * Each stage gets the toxics that name it (or name no stage). Moving into a
 * stage removes the toxics it does not keep and adds the ones it starts with;
 * a toxic that spans two stages is left alone, so its connections are not
 * disturbed at the boundary. When the stages end every toxic is removed, so
 * the drain measures recovery. The Host's `/metrics` is read directly, never
 * through the proxy: the cross-check must not see the weak network.
 *
 * Toxiproxy (https://github.com/Shopify/toxiproxy, v2.13): `POST /populate`
 * creates the proxy or keeps a consistent one, `POST /proxies/{proxy}/toxics`
 * adds a toxic, `DELETE /proxies/{proxy}/toxics/{toxic}` removes it.
 */
import type { NetworkProfile, Stage, Toxic } from "../lib/scenario.ts"

/** A toxic as Toxiproxy's API takes it. */
export interface ToxiproxyToxic {
  name: string
  type: "latency" | "bandwidth" | "reset_peer" | "timeout"
  stream: "upstream" | "downstream"
  toxicity: number
  attributes: Record<string, number>
}

export function toxiproxyToxic(toxic: Toxic): ToxiproxyToxic {
  const base = { name: toxic.name, stream: toxic.stream, toxicity: toxic.toxicity }
  switch (toxic.kind) {
    case "latency":
      return {
        ...base,
        type: "latency",
        attributes: { latency: toxic.latencyMs, jitter: toxic.jitterMs },
      }
    case "bandwidth":
      return { ...base, type: "bandwidth", attributes: { rate: toxic.rateKBps } }
    case "reset":
      return { ...base, type: "reset_peer", attributes: { timeout: toxic.afterMs } }
    case "timeout":
      return { ...base, type: "timeout", attributes: { timeout: toxic.afterMs } }
  }
}

/** The toxics acting during the stage named `stage`. */
export function activeToxics(network: NetworkProfile, stage: string): Toxic[] {
  return network.toxics.filter((toxic) => !toxic.stages || toxic.stages.includes(stage))
}

export interface StageTransition {
  /** The stage entered; `stages.length` is the end of the stages. */
  stageIndex: number
  remove: string[]
  add: Toxic[]
}

/** What changes on the proxy at each stage start, then at the end of the stages. */
export function stageTransitions(
  network: NetworkProfile,
  stages: readonly Pick<Stage, "name">[]
): StageTransition[] {
  const transitions: StageTransition[] = []
  let current: Toxic[] = []
  for (const [stageIndex, stage] of [...stages, null].entries()) {
    const next = stage ? activeToxics(network, stage.name) : []
    const nextNames = new Set(next.map((toxic) => toxic.name))
    const currentNames = new Set(current.map((toxic) => toxic.name))
    transitions.push({
      stageIndex,
      remove: current.filter((toxic) => !nextNames.has(toxic.name)).map((toxic) => toxic.name),
      add: next.filter((toxic) => !currentNames.has(toxic.name)),
    })
    current = next
  }
  return transitions
}

export interface ProxySpec {
  name: string
  /** Where Toxiproxy listens, inside its container: host:port. */
  listen: string
  /** The Host as Toxiproxy reaches it: host:port. */
  upstream: string
}

export class ToxiproxyError extends Error {
  readonly status: number | null

  constructor(message: string, status: number | null) {
    super(message)
    this.name = "ToxiproxyError"
    this.status = status
  }
}

export interface ToxiproxyClientOptions {
  apiUrl: string
  /** TOXIPROXY_AUTH_TOKEN, when the server requires one. */
  token?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

export class ToxiproxyClient {
  readonly apiUrl: string
  private readonly options: ToxiproxyClientOptions

  constructor(options: ToxiproxyClientOptions) {
    this.options = options
    this.apiUrl = options.apiUrl.replace(/\/+$/, "")
  }

  private async request(method: string, path: string, body?: unknown): Promise<unknown> {
    const fetchImpl = this.options.fetchImpl ?? fetch
    let response: Response
    try {
      response = await fetchImpl(`${this.apiUrl}${path}`, {
        method,
        headers: {
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...(this.options.token ? { Authorization: `Bearer ${this.options.token}` } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
      })
    } catch (error) {
      throw new ToxiproxyError(
        `${method} ${path}: ${error instanceof Error ? error.message : String(error)}`,
        null
      )
    }
    const text = await response.text()
    if (!response.ok) {
      throw new ToxiproxyError(
        `${method} ${path} → ${response.status}: ${text.slice(0, 200)}`,
        response.status
      )
    }
    try {
      return text ? JSON.parse(text) : null
    } catch {
      return text
    }
  }

  async version(): Promise<string> {
    const body = await this.request("GET", "/version")
    return typeof body === "string" ? body : JSON.stringify(body)
  }

  /** Create the proxy, or keep it when it already listens and forwards as asked. */
  async populate(proxy: ProxySpec): Promise<void> {
    await this.request("POST", "/populate", [{ ...proxy, enabled: true }])
  }

  async toxics(proxy: string): Promise<ToxiproxyToxic[]> {
    const body = await this.request("GET", `/proxies/${encodeURIComponent(proxy)}/toxics`)
    return Array.isArray(body) ? (body as ToxiproxyToxic[]) : []
  }

  async addToxic(proxy: string, toxic: ToxiproxyToxic): Promise<void> {
    await this.request("POST", `/proxies/${encodeURIComponent(proxy)}/toxics`, toxic)
  }

  async removeToxic(proxy: string, name: string): Promise<void> {
    await this.request(
      "DELETE",
      `/proxies/${encodeURIComponent(proxy)}/toxics/${encodeURIComponent(name)}`
    )
  }
}

export interface NetworkStageRecord {
  name: string
  /** The toxics meant to act in the stage. */
  toxics: string[]
  /** When the stage's changes were done, run clock ms; null when they failed. */
  appliedAtMs: number | null
}

export interface NetworkReport {
  toxiproxy: string
  proxy: ProxySpec
  stages: NetworkStageRecord[]
  /** Each change that failed; any makes the run invalid. */
  problems: string[]
}

/** Moves the proxy's toxics through a scenario's stages, recording what it did. */
export class NetworkController {
  private readonly client: ToxiproxyClient
  private readonly proxy: ProxySpec
  private readonly transitions: StageTransition[]
  private readonly now: () => number
  private readonly records: NetworkStageRecord[]
  private readonly problems: string[] = []

  constructor(options: {
    client: ToxiproxyClient
    proxy: ProxySpec
    network: NetworkProfile
    stages: readonly Pick<Stage, "name">[]
    now: () => number
  }) {
    this.client = options.client
    this.proxy = options.proxy
    this.now = options.now
    this.transitions = stageTransitions(options.network, options.stages)
    this.records = options.stages.map((stage) => ({
      name: stage.name,
      toxics: activeToxics(options.network, stage.name).map((toxic) => toxic.name),
      appliedAtMs: null,
    }))
  }

  /** Create the proxy and take every toxic off it: a run starts on a clean link. */
  async prepare(): Promise<void> {
    await this.client.populate(this.proxy)
    await this.clear()
  }

  private async apply(transition: StageTransition, label: string): Promise<boolean> {
    let ok = true
    for (const name of transition.remove) {
      try {
        await this.client.removeToxic(this.proxy.name, name)
      } catch (error) {
        ok = false
        this.problems.push(`${label}: removing ${name} failed (${(error as Error).message})`)
      }
    }
    for (const toxic of transition.add) {
      try {
        await this.client.addToxic(this.proxy.name, toxiproxyToxic(toxic))
      } catch (error) {
        ok = false
        this.problems.push(`${label}: adding ${toxic.name} failed (${(error as Error).message})`)
      }
    }
    return ok
  }

  /** Change the proxy for stage `index`. Never throws: a failure is a problem in the report. */
  async enter(index: number): Promise<void> {
    const transition = this.transitions[index]
    const record = this.records[index]
    if (!transition || !record) return
    if (await this.apply(transition, `stage ${record.name}`)) record.appliedAtMs = this.now()
  }

  /** Take every toxic off the proxy, whatever stage the run stopped in. */
  async clear(): Promise<void> {
    for (const toxic of await this.client.toxics(this.proxy.name)) {
      await this.client.removeToxic(this.proxy.name, toxic.name)
    }
  }

  /** Take the stages' toxics off; the drain runs on a clean link. */
  async leave(): Promise<void> {
    const last = this.transitions.at(-1)
    if (last) await this.apply(last, "after the stages")
  }

  report(): NetworkReport {
    return {
      toxiproxy: this.client.apiUrl,
      proxy: this.proxy,
      stages: this.records.map((record) => ({ ...record, toxics: [...record.toxics] })),
      problems: [...this.problems],
    }
  }
}
