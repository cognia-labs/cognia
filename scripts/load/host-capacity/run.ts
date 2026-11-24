#!/usr/bin/env node
/**
 * Host capacity runner (ADR-0259 §9, §11, F19).
 *
 *   node scripts/load/host-capacity/run.ts --scenario host-quick \
 *     --url https://localhost:27890 --build-profile release --insecure
 *
 * Reads a `host-chat-turn` scenario, pairs one device per sender, sends the
 * scenario's open arrivals as HostState `message.enqueue`s and times, on its
 * own clock, the Host's receipt (admission), the turn's start, its first text
 * and its end. The Host's `/metrics` is read before the run, while it runs and
 * after the drain, and the runner's counts are checked against it; a
 * disagreement past 1% makes the run invalid. The LD1 report and a Markdown
 * summary go to `.cache/load/<run-id>/`.
 *
 * Owner mode (a single-user Host) pairs devices with `cognia-server pair` and
 * answers the admin-lease consent with a service token, both run through
 * `--exec` where the Host runs (e.g. `docker compose -f … exec -T
 * cognia-server`; empty for a local `cognia-server` on PATH). Persons mode (a
 * multi-tenant Host) needs the org and its people seeded as for the compose
 * smoke's persons tier, and the OIDC token fixture.
 *
 * The Host's provider is the environment's: the load compose profile serves
 * the scenario's provider profile from a stub (`--provider-stub scenario`).
 * Against anything else, say `--provider-stub other` and read the numbers as
 * that provider's.
 *
 * A scenario with a `network` profile runs through Toxiproxy (`--toxiproxy`,
 * the load compose profile's): the devices' RPC and event sockets go to the
 * proxy's listener (`--proxy-url`), which forwards to the Host
 * (`--proxy-upstream`), and each stage's toxics are set at its start and
 * cleared when the stages end. `/healthz` and `/metrics` are always read from
 * `--url`, past the proxy, so the cross-check never sees the weak network.
 *
 * Exit status: 0 for a valid run, 2 for an invalid one, 1 when the run could
 * not be made.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"

import { partitionAccountId } from "../../smoke/lib/host-device.mjs"
import { realClock } from "../lib/arrival.ts"
import { headCommit } from "../lib/report.ts"
import {
  PROTOCOL_LOAD_DIR,
  loadScenario,
  validateReportShape,
  type HostChatTurnWorkload,
  type Scenario,
} from "../lib/scenario.ts"
import { buildHostReport, renderSummary } from "./host-report.ts"
import {
  HostTransport,
  consentResponder,
  createConversations,
  createLeaseKeeper,
  execWith,
  hostStateOf,
  pairOwnerDevice,
  pairPersonDevice,
  parsePersonList,
  rpc,
  type LoadDevice,
} from "./host-transport.ts"
import { containerUsage, hostCountsOf, hostGaugesOf, scrapeMetrics } from "./metrics.ts"
import { NetworkController, ToxiproxyClient } from "./network.ts"
import type { HostProbe } from "./orchestrate.ts"
import { runCapacity } from "./orchestrate.ts"
import { expandSenders } from "./senders.ts"
import { CROSS_CHECK_TOLERANCE_SHARE } from "./verdict.ts"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..")

const USAGE = `usage: node scripts/load/host-capacity/run.ts --scenario <name|file> --build-profile dev|release [options]

  --url <url>                 the Host (default $COGNIA_LOAD_HOST_URL or https://localhost:27890)
  --insecure                  accept the Host's self-signed certificate
  --provider-stub <kind>      scenario | other (default other): whether the Host's provider serves the scenario's profile
  --colocated <yes|no|auto>   the generator shares the Host's machine (default auto: a loopback URL is)
  --exec "<prefix>"           owner mode: how to run cognia-server where the Host runs (default $COGNIA_LOAD_EXEC, empty = local)
  --internal-url <url>        owner mode: the Host's loopback internal plane, from where it runs (default https://127.0.0.1:27890)
  --persons <spec>            persons mode: subject:userId,… (default $COGNIA_LOAD_PERSONS)
  --org-id <id>               persons mode: the canonical org (default org_smoke-persons)
  --logto-org <id>            persons mode: the Logto organization the tokens name (default logto-smoke-persons)
  --token-url <url>           persons mode: the OIDC token fixture (default http://127.0.0.1:4020/e2e/token)
  --org-owner <subject>       persons mode: the owner who stores the org key read from $COGNIA_LOAD_ORG_KEY
  --metrics-url <url>         the Host's /metrics (default <url>/metrics)
  --metrics-token-file <path> the operator bearer token for /metrics, when not on the Host's loopback
  --prometheus-url <url>      a Prometheus with cAdvisor's metrics, for container CPU and memory
  --container <regex>         cAdvisor's name of the Host's container (with --prometheus-url)
  --sample-ms <ms>            gauge sampling period (default 5000)
  --drain-ms <ms>             how long the drain waits for late ends (default 30000)
  --tolerance-absolute <n>    cross-check slack in a stage window (default 3)
  --toxiproxy <url>           route the devices through Toxiproxy's API at <url> (required by a network profile)
  --toxiproxy-token-file <p>  TOXIPROXY_AUTH_TOKEN, when the server requires one
  --proxy-name <name>         the proxy (default cognia-host)
  --proxy-listen <host:port>  where Toxiproxy listens, in its container (default 0.0.0.0:27990)
  --proxy-upstream <h:port>   the Host as Toxiproxy reaches it (default cognia-server:27890)
  --proxy-url <url>           the proxy's listener as the runner reaches it (default https://localhost:27990)
  --out <dir>                 output directory (default .cache/load/<run-id>)`

function fail(message: string): never {
  console.error(`[host-capacity] ${message}`)
  process.exit(1)
}

function scenarioFile(value: string): string {
  if (value.endsWith(".json")) return path.resolve(value)
  return path.join(PROTOCOL_LOAD_DIR, "scenarios", `${value}.json`)
}

function isLoopback(url: string): boolean {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "")
  return host === "localhost" || host === "::1" || /^127\./.test(host)
}

function runIdOf(scenario: Scenario, at: Date): string {
  return `${scenario.name}-${at
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z")}`
}

async function serverIdentity(
  url: string
): Promise<{ version: string | null; catalogHash: string | null }> {
  try {
    const health = (await (await fetch(`${url}/healthz`)).json()) as {
      version?: unknown
      headlessContract?: { catalogHash?: unknown }
    }
    return {
      version: typeof health.version === "string" ? health.version : null,
      catalogHash:
        typeof health.headlessContract?.catalogHash === "string"
          ? health.headlessContract.catalogHash
          : null,
    }
  } catch (error) {
    fail(`${url}/healthz is not reachable: ${error instanceof Error ? error.message : error}`)
  }
}

function parseCli() {
  return parseArgs({
    options: {
      scenario: { type: "string" },
      url: { type: "string" },
      insecure: { type: "boolean", default: false },
      "provider-stub": { type: "string", default: "other" },
      colocated: { type: "string", default: "auto" },
      "build-profile": { type: "string" },
      exec: { type: "string" },
      "internal-url": { type: "string", default: "https://127.0.0.1:27890" },
      persons: { type: "string" },
      "org-id": { type: "string", default: "org_smoke-persons" },
      "logto-org": { type: "string", default: "logto-smoke-persons" },
      "token-url": { type: "string", default: "http://127.0.0.1:4020/e2e/token" },
      "org-owner": { type: "string" },
      "metrics-url": { type: "string" },
      "metrics-token-file": { type: "string" },
      "prometheus-url": { type: "string" },
      container: { type: "string" },
      "sample-ms": { type: "string", default: "5000" },
      "drain-ms": { type: "string", default: "30000" },
      "tolerance-absolute": { type: "string", default: "3" },
      out: { type: "string" },
      toxiproxy: { type: "string" },
      "toxiproxy-token-file": { type: "string" },
      "proxy-name": { type: "string", default: "cognia-host" },
      "proxy-listen": { type: "string", default: "0.0.0.0:27990" },
      "proxy-upstream": { type: "string", default: "cognia-server:27890" },
      "proxy-url": { type: "string", default: "https://localhost:27990" },
      help: { type: "boolean", default: false },
    },
  })
}

async function main(): Promise<number> {
  const { values } = parseCli()
  if (values.help) {
    console.log(USAGE)
    return 0
  }
  if (!values.scenario) fail(`--scenario is required\n${USAGE}`)
  const buildProfile = values["build-profile"]
  if (buildProfile !== "dev" && buildProfile !== "release") {
    fail("--build-profile must say how the Host was built: dev or release")
  }
  const providerStub = values["provider-stub"]
  if (providerStub !== "scenario" && providerStub !== "other") {
    fail("--provider-stub is scenario or other")
  }
  if (!["yes", "no", "auto"].includes(values.colocated)) fail("--colocated is yes, no or auto")
  if (Boolean(values["prometheus-url"]) !== Boolean(values.container)) {
    fail("--prometheus-url and --container go together")
  }
  const numberOf = (name: "sample-ms" | "drain-ms" | "tolerance-absolute") => {
    const value = Number(values[name])
    if (!Number.isInteger(value) || value < 0) fail(`--${name} must be a whole number ≥ 0`)
    return value
  }
  numberOf("sample-ms")
  numberOf("drain-ms")
  numberOf("tolerance-absolute")

  const loaded = loadScenario(scenarioFile(values.scenario))
  const workload = loaded.scenario.workload
  if (workload.kind !== "host-chat-turn") {
    fail(
      `${loaded.scenario.name} is a ${workload.kind} scenario: the gateway bench runs it (cargo bench -p cognia-gateway --bench gateway_arrival)`
    )
  }
  const scenario = loaded.scenario as Scenario & { workload: HostChatTurnWorkload }
  if (scenario.network && !values.toxiproxy) {
    fail(`${scenario.name} shapes the network: run it through Toxiproxy (--toxiproxy)`)
  }
  if (values.insecure) process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"
  const url = (values.url ?? process.env.COGNIA_LOAD_HOST_URL ?? "https://localhost:27890").replace(
    /\/+$/,
    ""
  )
  const server = await serverIdentity(url)
  // Where the devices talk to the Host: through the proxy when there is one.
  const trafficUrl = values.toxiproxy ? values["proxy-url"].replace(/\/+$/, "") : url
  const clock = realClock()
  const network = values.toxiproxy
    ? new NetworkController({
        client: new ToxiproxyClient({
          apiUrl: values.toxiproxy,
          ...(values["toxiproxy-token-file"]
            ? { token: readFileSync(values["toxiproxy-token-file"], "utf8").trim() }
            : {}),
        }),
        proxy: {
          name: values["proxy-name"],
          listen: values["proxy-listen"],
          upstream: values["proxy-upstream"],
        },
        network: scenario.network ?? { toxics: [] },
        stages: scenario.stages,
        now: () => clock.now(),
      })
    : null
  if (network) {
    try {
      await network.prepare()
    } catch (error) {
      fail(
        `Toxiproxy at ${values.toxiproxy} could not set up the proxy: ${(error as Error).message}`
      )
    }
  }
  try {
    return await runWith({ values, scenario, loaded, url, trafficUrl, server, clock, network })
  } finally {
    // Never leave a toxic on the link, whatever stage the run stopped in.
    await network?.clear().catch((error: Error) => {
      console.error(`[host-capacity] clearing the proxy's toxics failed: ${error.message}`)
    })
  }
}

interface RunInputs {
  values: ReturnType<typeof parseCli>["values"]
  scenario: Scenario & { workload: HostChatTurnWorkload }
  loaded: ReturnType<typeof loadScenario>
  url: string
  trafficUrl: string
  server: { version: string | null; catalogHash: string | null }
  clock: ReturnType<typeof realClock>
  network: NetworkController | null
}

async function runWith(inputs: RunInputs): Promise<number> {
  const { values, scenario, loaded, url, trafficUrl, server, clock, network } = inputs
  const workload = scenario.workload
  const buildProfile = values["build-profile"] as "dev" | "release"
  const providerStub = values["provider-stub"] as "scenario" | "other"
  const sampleEveryMs = Number(values["sample-ms"])
  const drainGraceMs = Number(values["drain-ms"])
  const toleranceAbsolute = Number(values["tolerance-absolute"])
  const senders = expandSenders(workload)
  const startedAt = new Date()
  const runId = runIdOf(scenario, startedAt)
  const clientId = `load-${runId}`

  console.log(
    `[host-capacity] ${scenario.name}: pairing ${senders.length} ${workload.mode} senders on ${trafficUrl}`
  )
  const devices: LoadDevice[] = []
  if (workload.mode === "owner") {
    const exec = execWith(
      (values.exec ?? process.env.COGNIA_LOAD_EXEC ?? "").split(/\s+/).filter(Boolean)
    )
    const respondToConsent = consentResponder(exec, values["internal-url"])
    for (const sender of senders) {
      const session = await pairOwnerDevice({ url: trafficUrl, exec, name: `load-${sender.name}` })
      const lease = createLeaseKeeper({ session, respondToConsent })
      await lease()
      devices.push({
        sender,
        session,
        state: await hostStateOf(session),
        lease,
        clientId,
        clientSeq: 0,
      })
    }
  } else {
    const people = parsePersonList(values.persons ?? process.env.COGNIA_LOAD_PERSONS ?? "")
    if (people.length < senders.length) {
      fail(
        `${senders.length} senders need as many seeded persons; --persons names ${people.length}`
      )
    }
    for (const [index, sender] of senders.entries()) {
      const person = people[index]
      const session = await pairPersonDevice({
        url: trafficUrl,
        tokenUrl: values["token-url"],
        logtoOrg: values["logto-org"],
        person,
      })
      const state = await hostStateOf(session, {
        expectAccount: partitionAccountId(values["org-id"], person.userId),
      })
      devices.push({ sender, session, state, clientId, clientSeq: 0 })
    }
    const orgKey = process.env.COGNIA_LOAD_ORG_KEY
    if (orgKey) {
      const owner = values["org-owner"]
        ? people.find((person) => person.subject === values["org-owner"])
        : undefined
      if (!owner) fail("$COGNIA_LOAD_ORG_KEY needs --org-owner naming one of --persons")
      const ownerDevice =
        devices.find((device) => people[device.sender.index] === owner)?.session ??
        (await pairPersonDevice({
          url: trafficUrl,
          tokenUrl: values["token-url"],
          logtoOrg: values["logto-org"],
          person: owner,
        }))
      const stored = await rpc(
        ownerDevice,
        "org_model_credential_set",
        { provider: workload.model.provider, apiKey: orgKey },
        { waitOutRateLimit: true }
      )
      if (stored.status !== 200) fail(`org_model_credential_set → ${stored.status}`)
    }
  }
  if (workload.conversation === "per-sender") await createConversations(devices, runId, workload)

  const transport = new HostTransport({ scenario, devices, clock, runId })
  await transport.openStreams(trafficUrl)

  const metricsUrl = values["metrics-url"] ?? `${url}/metrics`
  const token = values["metrics-token-file"]
    ? readFileSync(values["metrics-token-file"], "utf8").trim()
    : undefined
  const probe: HostProbe = {
    async read() {
      const scrape = await scrapeMetrics({ url: metricsUrl, token })
      return scrape.ok
        ? { ok: true, counts: hostCountsOf(scrape.samples), gauges: hostGaugesOf(scrape.samples) }
        : { ok: false, error: scrape.error }
    },
    ...(values["prometheus-url"] && values.container
      ? {
          container: () =>
            containerUsage({
              prometheusUrl: values["prometheus-url"] as string,
              container: values.container as string,
            }),
        }
      : {}),
  }
  const first = await probe.read()
  if (!first.ok)
    fail(`the Host's metrics cannot be read, so the run could not check itself: ${first.error}`)

  console.log(
    `[host-capacity] running ${scenario.stages.length} stages (${scenario.stages.reduce((sum, stage) => sum + stage.durationMs, 0) / 1000} s) — run ${runId}`
  )
  const run = await runCapacity({
    scenario,
    senders,
    clock,
    transport,
    probe,
    sampleEveryMs,
    drainGraceMs,
    toleranceShare: CROSS_CHECK_TOLERANCE_SHARE,
    toleranceAbsolute,
    ...(network
      ? { network: { enter: (index) => network.enter(index), leave: () => network.leave() } }
      : {}),
  })
  transport.close()

  const report = buildHostReport(run, scenario, senders, {
    scenarioBytes: loaded.bytes,
    profile: loaded.profile,
    commit: headCommit(),
    colocated: values.colocated === "auto" ? isLoopback(url) : values.colocated === "yes",
    buildProfile,
    startedAt,
    finishedAt: new Date(),
    url,
    providerStub,
    server,
    toleranceShare: CROSS_CHECK_TOLERANCE_SHARE,
    toleranceAbsolute,
    network: network?.report() ?? null,
  })
  if (!validateReportShape(report)) {
    fail(
      `the report does not match report.schema.json: ${JSON.stringify(validateReportShape.errors)}`
    )
  }
  const out = path.resolve(values.out ?? path.join(REPO_ROOT, ".cache/load", runId))
  mkdirSync(out, { recursive: true })
  writeFileSync(path.join(out, "report.json"), `${JSON.stringify(report, null, 2)}\n`)
  writeFileSync(path.join(out, "summary.md"), renderSummary(report))
  for (const error of run.transportErrors)
    console.error(`[host-capacity] transport error: ${error}`)
  console.log(
    `[host-capacity] ${report.valid ? "valid" : "INVALID"} run: ${report.total.counts.completed}/${report.total.counts.planned} completed → ${path.relative(process.cwd(), out)}/summary.md`
  )
  for (const reason of report.invalidReasons) console.log(`[host-capacity]   ${reason}`)
  return report.valid ? 0 : 2
}

main().then(
  (code) => process.exit(code),
  (error) => fail(error instanceof Error ? (error.stack ?? error.message) : String(error))
)
