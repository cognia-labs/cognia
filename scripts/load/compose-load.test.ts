/**
 * The load compose profile's wiring (deploy/compose/compose.load.yaml,
 * ADR-0259 §11): what `docker compose config` resolves it to, the Prometheus
 * jobs it adds, and the persons provider profile pointing at its stub.
 */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { parse as parseYaml } from "yaml"

import { PROTOCOL_LOAD_DIR, parseScenario } from "./lib/scenario.ts"

const COMPOSE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../deploy/compose"
)

interface ComposeService {
  image?: string
  profiles?: string[]
  entrypoint?: string[]
  command?: string[]
  environment?: Record<string, string>
  depends_on?: Record<string, { condition: string; required: boolean }>
  ports?: Array<{ host_ip?: string; published?: string; target: number }>
  volumes?: Array<{ source?: string; target: string; read_only?: boolean }>
  privileged?: boolean
}

function hasDocker(): boolean {
  try {
    execFileSync("docker", ["compose", "version"], { stdio: "ignore" })
    return true
  } catch {
    return false
  }
}

/** `docker compose config` for files and profiles; it needs only the CLI, no daemon. */
function composeConfig(
  files: string[],
  profiles: string[]
): { services: Record<string, ComposeService> } {
  const output = execFileSync(
    "docker",
    [
      "compose",
      // Never this checkout's .env: its secrets stay out of the output, and the defaults are what is checked.
      "--env-file",
      "/dev/null",
      ...files.flatMap((file) => ["-f", file]),
      ...profiles.flatMap((profile) => ["--profile", profile]),
      "config",
      "--format",
      "json",
    ],
    {
      cwd: COMPOSE_DIR,
      encoding: "utf8",
      // Nor this shell's variables (Node leaves out undefined values).
      env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: process.env.NODE_ENV },
      stdio: ["ignore", "pipe", "pipe"],
    }
  )
  return JSON.parse(output)
}

const hostScenarioModels = () =>
  readdirSync(path.join(PROTOCOL_LOAD_DIR, "scenarios"))
    .filter((file) => file.startsWith("host-"))
    .map((file) =>
      parseScenario(
        JSON.parse(readFileSync(path.join(PROTOCOL_LOAD_DIR, "scenarios", file), "utf8"))
      )
    )
    .flatMap((scenario) =>
      scenario.workload.kind === "host-chat-turn" ? [scenario.workload.model] : []
    )

test("the load profile adds Toxiproxy, cAdvisor and the provider stub, pinned and on loopback", (t) => {
  if (!hasDocker()) return t.skip("docker compose is not installed")
  const { services } = composeConfig(
    ["docker-compose.yml", "compose.load.yaml"],
    ["server", "observability", "load"]
  )
  for (const name of ["toxiproxy", "cadvisor", "load-provider-stub"]) {
    assert.deepEqual(services[name]?.profiles, ["load"], name)
  }
  assert.match(
    services.toxiproxy.image ?? "",
    /^ghcr\.io\/shopify\/toxiproxy:[\d.]+@sha256:[0-9a-f]{64}$/
  )
  assert.match(
    services.cadvisor.image ?? "",
    /^ghcr\.io\/google\/cadvisor:v[\d.]+@sha256:[0-9a-f]{64}$/
  )
  // The proxy API creates proxies to anything: nothing may publish it beyond loopback.
  for (const name of ["toxiproxy", "cadvisor"]) {
    for (const port of services[name].ports ?? []) assert.equal(port.host_ip, "127.0.0.1", name)
  }
  assert.deepEqual(
    (services.toxiproxy.ports ?? []).map((port) => [port.published, port.target]),
    [
      ["8474", 8474],
      ["27990", 27990],
    ]
  )
  assert.ok(services.toxiproxy.command?.includes("-proxy-metrics"))
  assert.equal(services.cadvisor.privileged, true)

  // The stub runs the checkout's script in the server image, which carries Node.
  const stub = services["load-provider-stub"]
  assert.equal(stub.image, services["cognia-server"].image)
  assert.deepEqual(stub.entrypoint?.slice(-1), ["/repo/scripts/load/provider-stub.ts"])
  assert.deepEqual(stub.command, ["--port", "4030"])
  assert.equal(stub.environment?.LOAD_SCENARIO, "host-quick")
  const repo = stub.volumes?.find((volume) => volume.target === "/repo")
  assert.equal(repo?.read_only, true)
  assert.equal(repo?.source, path.resolve(COMPOSE_DIR, "../.."))

  // The owner Host's built-in chat talks to the stub.
  const host = services["cognia-server"]
  assert.equal(host.environment?.ANTHROPIC_BASE_URL, "http://load-provider-stub:4030")
  assert.ok(host.environment?.ANTHROPIC_API_KEY)
  assert.deepEqual(host.depends_on?.["load-provider-stub"], {
    condition: "service_healthy",
    required: false,
  })

  // Prometheus gets the load jobs beside its own config and data.
  assert.deepEqual((services.prometheus.volumes ?? []).map((volume) => volume.target).sort(), [
    "/etc/prometheus/alerts.yml",
    "/etc/prometheus/prometheus.yml",
    "/etc/prometheus/scrape.d/load.yml",
    "/prometheus",
  ])
})

test("the persons overlay mounts the stub's provider profile into the multi-tenant Host", (t) => {
  if (!hasDocker()) return t.skip("docker compose is not installed")
  const { services } = composeConfig(
    [
      "docker-compose.yml",
      "docker-compose.web-headless-e2e.yml",
      "compose.load.yaml",
      "compose.load.persons.yaml",
    ],
    ["server", "collab", "web-headless-e2e", "observability", "load"]
  )
  const cloud = services["cognia-server-cloud"]
  const mounted = cloud.volumes?.find(
    (volume) => volume.target === "/fixture/load-provider-profiles.json"
  )
  assert.equal(mounted?.source, path.join(COMPOSE_DIR, "load/persons-provider-profiles.json"))
  // Layered after the e2e file, the owner Host's provider is still the stub.
  assert.equal(
    services["cognia-server"].environment?.ANTHROPIC_BASE_URL,
    "http://load-provider-stub:4030"
  )
})

test("Prometheus reads the profile's jobs from scrape.d, and the load jobs scrape both", () => {
  const main = parseYaml(readFileSync(path.join(COMPOSE_DIR, "prometheus/prometheus.yml"), "utf8"))
  assert.deepEqual(main.scrape_config_files, ["/etc/prometheus/scrape.d/*.yml"])
  assert.deepEqual(main.rule_files, ["/etc/prometheus/alerts.yml"])
  const rules = parseYaml(readFileSync(path.join(COMPOSE_DIR, "prometheus/alerts.yml"), "utf8"))
  assert.ok(rules.groups.some((group: { rules: unknown[] }) => group.rules.length > 0))
  const load = parseYaml(
    readFileSync(path.join(COMPOSE_DIR, "prometheus/scrape.d/load.yml"), "utf8")
  )
  assert.deepEqual(Object.keys(load), ["scrape_configs"])
  const jobs = Object.fromEntries(
    load.scrape_configs.map(
      (job: { job_name: string; static_configs: Array<{ targets: string[] }> }) => [
        job.job_name,
        job.static_configs.flatMap((config) => config.targets),
      ]
    )
  )
  assert.deepEqual(jobs, { toxiproxy: ["toxiproxy:8474"], cadvisor: ["cadvisor:8080"] })
  // Job names are unique across files, or Prometheus refuses the config.
  const mainJobs = main.scrape_configs.map((job: { job_name: string }) => job.job_name)
  for (const name of Object.keys(jobs)) assert.ok(!mainJobs.includes(name), name)
})

test("the persons provider profile serves the Host scenarios' model from the stub", () => {
  const profiles = JSON.parse(
    readFileSync(path.join(COMPOSE_DIR, "load/persons-provider-profiles.json"), "utf8")
  )
  const [deployment] = profiles.deploymentProfiles
  assert.equal(deployment.endpoint, "http://load-provider-stub:4030/v1")
  const transport = profiles.transportProfiles.find(
    (item: { id: string }) => item.id === deployment.transportProfileRef
  )
  assert.equal(transport.protocol, "anthropic")
  for (const model of hostScenarioModels()) {
    assert.equal(model.provider, deployment.providerRef)
    assert.ok(
      deployment.models.some((entry: { id: string }) => entry.id === model.model),
      `${model.model} is not served`
    )
  }
})
