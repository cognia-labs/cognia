#!/usr/bin/env node
/**
 * Gate: the container/deploy suite stays coherent with the repository's pins
 * and stays safe to run more than once per host.
 *
 * Why it exists: every finding below shipped green. Nothing tied a
 * Dockerfile's base image to `rust-toolchain.toml` or `engines.node`, nothing
 * tied a compose default image to the workflow that publishes it, and
 * nothing said that two compose instances on one host must not collide.
 *
 *   - `deploy/docker/Dockerfile.deploy-agent` / `deploy/docker/Dockerfile.ops-controller` built on
 *     rust:1.89 while the shared Cargo.lock was resolved for the 1.95 pin.
 *   - `deploy/compose/Dockerfile.web` built the export on node:22 against an
 *     `engines.node >= 26` workspace, and the compose-e2e lane installed with
 *     pnpm 10 against a pnpm 11 lockfile.
 *   - The compose `tls` profile and the production override pulled
 *     `ghcr.io/<owner>/cognia-web`, which no workflow ever published.
 *   - Every host port was a literal and the T2 workspaces volume had a fixed
 *     name, so a second instance on the same host either failed to bind or
 *     silently shared the first instance's agent workspaces.
 *
 * What is checked (all static, all against checked-in text):
 *   1. Every root-context Rust Dockerfile builds on the `rust-toolchain.toml`
 *      channel (they run `--locked` against the shared Cargo.lock).
 *   2. Every Dockerfile that installs the root workspace uses a Node major
 *      that satisfies `engines.node` and pins the `packageManager` pnpm.
 *   3. Every `ghcr.io/<owner>/<name>` a compose file defaults to is published
 *      by `images.yml`, or is a service image cognia-labs/cognia-services
 *      publishes under `ghcr.io/cognia-labs/`. Every such reference anywhere
 *      under `deploy/`, in the docs or in the deployment renderer names the
 *      owner that publishes it: the root Cargo.toml repository's owner for
 *      this repository's images.
 *   4. Every published host port in `docker-compose.yml` is interpolated, so
 *      an instance can remap it without editing the file.
 *   5. The runner ownership label
 *      (`COGNIA_DEPLOYMENT_ID`) and the T2 workspaces volume derive from
 *      the effective Compose project. The volume name matches the env var the server
 *      reads byte for byte.
 *   6. No GitHub workflow pins a pnpm version other than `packageManager`.
 *   7. No image reads first-party plugin source, so the build survives the
 *      plugins repository split (docs/plans/2026-10-30-plugins-repository-
 *      extraction.md §5): `.dockerignore` excludes `plugins/` with nothing
 *      re-included, and each image that stages plugins takes the verified set
 *      through the `plugin-artifacts` named context. Its placeholder stage
 *      fails the build when no context is passed, the set is copied in and
 *      named by `COGNIA_PLUGIN_ARTIFACTS`, and every compose build of such an
 *      image passes the context.
 *   8. Every image that writes the shared workspace volume (cognia-server,
 *      the Runner targets, the workspace runtime's entrypoint) runs as the
 *      one uid cognia-server creates the workspace tree as. The workspace
 *      runtime handed the `default` workspace to `pwuser`, after which the
 *      server and the runners (uid 10001) could no longer write it.
 *   9. The opt-in `egress-deny-metadata` Kubernetes component still targets
 *      the base `default-egress` policy, keeps DNS and every in-cluster pod
 *      reachable by selector, and excludes the instance-metadata addresses
 *      from each catch-all ipBlock. An ipBlock does not match pods or nodes
 *      on Cilium, so a CIDR-only replacement cut cognia-server off from the
 *      pods it runs; the example once shipped in `guardrails.yaml` did that.
 *  10. The container runtime waits as long for cognia-server to stop as the
 *      server may take: the base compose file and the Kubernetes manifest
 *      give it SERVER_STOP_GRACE_SECONDS, and no compose overlay sets its own.
 *      The base file once gave 120 s against a 240 s request drain, which only
 *      the production overlay corrected.
 *
 * What is NOT checked, and why: that the images build, that compose brings
 * the stack up, or that two instances actually coexist. Those are runtime
 * properties of a daemon and belong to `compose-e2e.yml` and the smoke. A
 * workflow that builds a plugin consumer without the named context is not
 * checked either: the placeholder stage stops that build with a message.
 *
 * Usage: pnpm audit:deploy-suite
 */

import { readFileSync, readdirSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

import { parse as parseYaml, parseAllDocuments } from "yaml"

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..")

/** Dockerfiles whose build context is the repo root and whose `cargo build --locked` resolves the shared Cargo.lock. */
export const ROOT_CONTEXT_RUST_DOCKERFILES = [
  "deploy/docker/Dockerfile.cognia-server",
  "deploy/docker/Dockerfile.collab-server",
  "deploy/docker/Dockerfile.deploy-agent",
  "deploy/docker/Dockerfile.ops-controller",
  // ADR-0224 A8: the always-on host's Docker API proxy.
  "deploy/docker/Dockerfile.docker-proxy",
  // ADR-0276: member desktops' disks and their gateway.
  "deploy/docker/Dockerfile.member-volumes",
  "deploy/docker/Dockerfile.desktop-gateway",
  // ADR-0183: builds the static cognia-sandboxd from the workspace.
  "deploy/bundle/Dockerfile",
]

/** Dockerfiles that run `pnpm install` against the root workspace. */
export const ROOT_WORKSPACE_NODE_DOCKERFILES = [
  "deploy/docker/Dockerfile.cognia-server",
  "deploy/compose/Dockerfile.web",
  "services/workspace-runtime/Dockerfile",
]

/** Dockerfiles that stage first-party plugins: they take the verified artifact set, never plugin source. */
export const PLUGIN_CONSUMER_DOCKERFILES = [
  "deploy/docker/Dockerfile.cognia-server",
  "deploy/compose/Dockerfile.web",
]
export const DOCKERIGNORE = ".dockerignore"
export const PLUGIN_CONTEXT = "plugin-artifacts"

export const COMPOSE_BASE = "deploy/compose/docker-compose.yml"
export const COMPOSE_T2 = "deploy/compose/docker-compose.t2.yml"
/** ADR-0276: the services beside member desktops. */
export const COMPOSE_MEMBER_DESKTOP = "deploy/compose/compose.member-desktop.yaml"
/** Compose files whose default images must be published. The CI-only e2e overlay reuses the same images. */
export const COMPOSE_FILES_WITH_IMAGES = [COMPOSE_BASE, COMPOSE_T2, COMPOSE_MEMBER_DESKTOP]
export const IMAGES_WORKFLOW = ".github/workflows/images.yml"
export const WORKFLOWS_DIR = ".github/workflows"
export const INSTANCE_VAR = "COGNIA_INSTANCE"

const read = (rel) => readFileSync(join(REPO_ROOT, rel), "utf8")

/** `1.95` from a rust-toolchain.toml. */
export function toolchainChannel(toolchainToml) {
  const match = toolchainToml.match(/^\s*channel\s*=\s*"([^"]+)"/m)
  if (!match) throw new Error("rust-toolchain.toml has no channel")
  return match[1]
}

/** Every `FROM <image>` line's image reference, in order. */
export function fromImages(dockerfile) {
  return [...dockerfile.matchAll(/^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)/gim)].map((m) => m[1])
}

export function checkRustBases({ dockerfiles, channel }) {
  const problems = []
  for (const [rel, text] of Object.entries(dockerfiles)) {
    for (const image of fromImages(text)) {
      const match = image.match(/^rust:(\d+\.\d+)(?:\.\d+)?(?:-|$)/)
      if (!match) continue
      if (match[1] !== channel) {
        problems.push(
          `${rel}: builds on ${image} but rust-toolchain.toml pins ${channel}. The build runs \`cargo build --locked\` against the shared Cargo.lock, whose floor is the workspace channel, not the crate's own rust-version.`
        )
      }
    }
    for (const [, environment] of text.replace(/\\\r?\n/g, " ").matchAll(/^\s*ENV\s+([^\n]+)/gm)) {
      const override = environment.match(/\bRUSTUP_TOOLCHAIN(?:=|\s+)["']?(\d+\.\d+)(?:\.\d+)?/)
      if (override && override[1] !== channel) {
        problems.push(
          `${rel}: RUSTUP_TOOLCHAIN selects ${override[1]} but rust-toolchain.toml pins ${channel}. The environment overrides both the base image compiler and workspace toolchain.`
        )
      }
    }
  }
  return problems
}

/** Minimum Node major from an `engines.node` range such as ">=26.0.0". */
export function minimumNodeMajor(enginesNode) {
  const match = String(enginesNode ?? "").match(/(\d+)/)
  if (!match) throw new Error(`cannot read a Node major from engines.node ${enginesNode}`)
  return Number(match[1])
}

/** "11.18.0" from "pnpm@11.18.0". */
export function pinnedPnpmVersion(packageManager) {
  const match = String(packageManager ?? "").match(/^pnpm@(\S+)$/)
  if (!match) throw new Error(`packageManager ${packageManager} is not a pnpm pin`)
  return match[1]
}

export function checkNodeBases({ dockerfiles, enginesNode, packageManager }) {
  const problems = []
  const minMajor = minimumNodeMajor(enginesNode)
  const pnpm = pinnedPnpmVersion(packageManager)
  for (const [rel, text] of Object.entries(dockerfiles)) {
    for (const image of fromImages(text)) {
      const match = image.match(/^node:(\d+)/)
      if (!match) continue
      if (Number(match[1]) < minMajor) {
        problems.push(
          `${rel}: builds on ${image} but package.json requires engines.node ${enginesNode}. The install and the build run under a Node the workspace does not support.`
        )
      }
    }
    const pins = [...text.matchAll(/^\s*ARG\s+PNPM_VERSION=(\S+)/gm)].map((m) => m[1])
    if (pins.length === 0) {
      problems.push(
        `${rel}: does not declare ARG PNPM_VERSION. The image must install the packageManager pnpm (${pnpm}) explicitly; a floating Corepack resolves whatever the base image ships.`
      )
    }
    for (const pin of pins) {
      if (pin !== pnpm) {
        problems.push(
          `${rel}: ARG PNPM_VERSION=${pin} but package.json packageManager is pnpm@${pnpm}. A different pnpm cannot be trusted with --frozen-lockfile on this lockfile.`
        )
      }
    }
  }
  return problems
}

/** The literal default of a compose value: `${VAR:-x}` → x, `${VAR-x}` → x, plain → plain. */
export function composeDefault(value) {
  if (typeof value !== "string") return undefined
  const match = value.match(/^\$\{[A-Za-z_][A-Za-z0-9_]*:?-(.*)\}$/)
  return match ? match[1] : value
}

/** `cognia-web` from `ghcr.io/owner/cognia-web:latest` or `@sha256:...`. */
export function ghcrImageName(reference) {
  const match = String(reference ?? "").match(/^ghcr\.io\/[^/]+\/([a-z0-9._-]+)(?:[:@].*)?$/)
  return match ? match[1] : undefined
}

/** `owner` from `ghcr.io/owner/cognia-web:latest`. */
export function ghcrImageOwner(reference) {
  const match = String(reference ?? "").match(/^ghcr\.io\/([^/]+)\/[a-z0-9._-]+(?:[:@].*)?$/)
  return match ? match[1] : undefined
}

/**
 * The service images cognia-labs/cognia-services builds and publishes (its own
 * images.yml), always under that organization's GHCR namespace.
 */
export const SERVICES_IMAGES = {
  owner: "cognia-labs",
  names: new Set(["cognia-signaling", "cognia-share", "cognia-diagnostics"]),
}

/** Every image name `images.yml` builds: matrix entries plus the `images:` metadata inputs. */
export function publishedImageNames(imagesWorkflowText) {
  const names = new Set()
  const workflow = parseYaml(imagesWorkflowText)
  const catalog = JSON.parse(workflow?.env?.FAST_IMAGE_MATRIX ?? "[]")
  if (!Array.isArray(catalog)) throw new Error("Invalid FAST_IMAGE_MATRIX publication catalog")
  for (const entry of catalog) {
    if (typeof entry?.name !== "string") throw new Error("Invalid image catalog entry")
    names.add(entry.name)
  }
  for (const job of Object.values(workflow?.jobs ?? {})) {
    const include = job?.strategy?.matrix?.include
    for (const entry of Array.isArray(include) ? include : []) {
      if (typeof entry?.name === "string") names.add(entry.name)
    }
  }
  for (const [, name] of imagesWorkflowText.matchAll(
    /ghcr\.io\/\$\{\{[^}]+\}\}\/([a-z0-9._-]+)/g
  )) {
    names.add(name)
  }
  return names
}

/**
 * The GHCR owner `images.yml` publishes this repository's images under: the
 * owner of the repository the root Cargo.toml names, lowercased as the
 * workflow lowercases `GITHUB_REPOSITORY_OWNER`.
 */
export function appImagesOwner(cargoToml) {
  const match = String(cargoToml ?? "").match(
    /^repository\s*=\s*"https:\/\/github\.com\/([A-Za-z0-9-]+)\/[^"]+"/m
  )
  return match ? match[1].toLowerCase() : undefined
}

/**
 * Every `ghcr.io/<owner>/<name>` written in a deployment file or a doc names
 * the owner that publishes `<name>`: this repository's owner for what
 * `images.yml` builds, cognia-labs for the cognia-services images. Image
 * defaults hide in more places than a service's `image:` (an environment
 * default such as `COGNIA_RUNNER_IMAGE`, a Kubernetes manifest, a kustomize
 * `images:` name, a doc's example), and the repository move left every one of
 * them on the old owner, where nothing new is published.
 *
 * The literal owner `owner` is a placeholder, not a stale owner: the
 * production and staging overlays pair it with an all-zero digest the deploy
 * agent replaces.
 */
export const PLACEHOLDER_IMAGE_OWNER = "owner"

export function checkImageOwners({ files, imagesWorkflow, appOwner }) {
  if (!appOwner) {
    return [
      "Cargo.toml: [workspace.package] repository names no github.com owner to publish images under.",
    ]
  }
  const published = publishedImageNames(imagesWorkflow)
  const problems = new Set()
  for (const [rel, text] of Object.entries(files)) {
    for (const [, owner, name] of String(text).matchAll(
      /ghcr\.io\/([A-Za-z0-9][A-Za-z0-9-]*)\/([a-z0-9][a-z0-9._-]*)/g
    )) {
      if (owner === PLACEHOLDER_IMAGE_OWNER) continue
      const services = SERVICES_IMAGES.names.has(name)
      const expected = services ? SERVICES_IMAGES.owner : published.has(name) ? appOwner : undefined
      if (expected && owner.toLowerCase() !== expected) {
        problems.add(
          `${rel}: ghcr.io/${owner}/${name} names the wrong owner; ${
            services ? "cognia-labs/cognia-services" : IMAGES_WORKFLOW
          } publishes it as ghcr.io/${expected}/${name}.`
        )
      }
    }
  }
  return [...problems]
}

export function checkComposeImagesPublished({ composeFiles, imagesWorkflow }) {
  const problems = []
  const published = publishedImageNames(imagesWorkflow)
  for (const [rel, text] of Object.entries(composeFiles)) {
    const compose = parseYaml(text)
    for (const [service, spec] of Object.entries(compose?.services ?? {})) {
      const reference = composeDefault(spec?.image)
      const name = ghcrImageName(reference)
      if (!name) continue
      // Their owner is checkImageOwners' concern; they are published elsewhere.
      if (SERVICES_IMAGES.names.has(name)) continue
      if (!published.has(name)) {
        problems.push(
          `${rel}: service "${service}" defaults to ghcr.io/…/${name}, which no job in ${IMAGES_WORKFLOW} publishes. The profile that needs it can never be satisfied from the registry.`
        )
      }
    }
  }
  return problems
}

/** Host side of a short-syntax port mapping: everything before the container port. */
export function hostPortSide(mapping) {
  const text = String(mapping)
  const withoutProtocol = text.replace(/\/(tcp|udp)$/i, "")
  const lastColon = withoutProtocol.lastIndexOf(":")
  return lastColon === -1 ? "" : withoutProtocol.slice(0, lastColon)
}

export function checkComposePortsParametrized({ composeText, rel = COMPOSE_BASE }) {
  const problems = []
  const compose = parseYaml(composeText)
  for (const [service, spec] of Object.entries(compose?.services ?? {})) {
    for (const mapping of spec?.ports ?? []) {
      if (typeof mapping !== "string") {
        problems.push(
          `${rel}: service "${service}" publishes a port in long syntax. Use the short "\${VAR:-host}:container" form so the gate can see the host side.`
        )
        continue
      }
      const host = hostPortSide(mapping)
      if (!host.includes("${")) {
        problems.push(
          `${rel}: service "${service}" publishes "${mapping}" with a literal host port. A second instance on the same host cannot remap it without editing the file.`
        )
      }
    }
  }
  return problems
}

export function checkInstanceScoping({ baseText, t2Text }) {
  const problems = []
  const base = parseYaml(baseText)
  const t2 = parseYaml(t2Text)
  const instanceRef = `\${${INSTANCE_VAR}`

  if (!String(base?.name ?? "").includes(instanceRef)) {
    problems.push(
      `${COMPOSE_BASE}: top-level "name" does not derive from ${INSTANCE_VAR}. Two instances would share one compose project, so volumes, networks and container names collide.`
    )
  }

  const project = "${COMPOSE_PROJECT_NAME:?Compose project name required}"
  const deployment = base?.services?.["cognia-server"]?.environment?.COGNIA_DEPLOYMENT_ID
  if (deployment !== project) {
    problems.push(
      `${COMPOSE_BASE}: cognia-server does not set COGNIA_DEPLOYMENT_ID from COMPOSE_PROJECT_NAME. The boot-time orphan sweep scopes on it; without it two servers sharing a Docker daemon reap each other's live runners.`
    )
  }

  const volume = t2?.volumes?.cognia_workspaces?.name
  const envVolume = t2?.services?.["cognia-server"]?.environment?.COGNIA_WORKSPACES_VOLUME
  if (volume !== `${project}_workspaces`) {
    problems.push(
      `${COMPOSE_T2}: the cognia_workspaces volume name does not derive from COMPOSE_PROJECT_NAME. A second instance would mount the first instance's agent workspaces.`
    )
  }
  if (volume !== envVolume) {
    problems.push(
      `${COMPOSE_T2}: volumes.cognia_workspaces.name (${volume}) must equal cognia-server's COGNIA_WORKSPACES_VOLUME (${envVolume}). The backend mounts runner workspaces by that exact volume name.`
    )
  }
  return problems
}

export function checkWorkflowPnpmPins({ workflows, packageManager }) {
  const problems = []
  const pnpm = pinnedPnpmVersion(packageManager)
  for (const [rel, text] of Object.entries(workflows)) {
    const workflow = parseYaml(text)
    for (const [jobName, job] of Object.entries(workflow?.jobs ?? {})) {
      for (const step of job?.steps ?? []) {
        if (!String(step?.uses ?? "").startsWith("pnpm/action-setup")) continue
        const version = step?.with?.version
        if (version === undefined) continue
        if (String(version) !== pnpm) {
          problems.push(
            `${rel}: job "${jobName}" pins pnpm ${version} but package.json packageManager is pnpm@${pnpm}. Omit the version so action-setup reads the pin, or match it.`
          )
        }
      }
    }
  }
  return problems
}

/** Whether a root `.dockerignore` keeps all of `plugins/` out of the build context. */
export function dockerignoreExcludesPlugins(text) {
  let excluded = false
  for (const raw of text.split("\n")) {
    const line = raw.trim()
    if (!line || line.startsWith("#")) continue
    const negated = line.startsWith("!")
    const pattern = (negated ? line.slice(1) : line).trim().replace(/^\/+/, "").replace(/\/+$/, "")
    if (pattern === "plugins") excluded = !negated
    // Re-including anything under it lets that source back into the image.
    else if (negated && pattern.startsWith("plugins/")) return false
  }
  return excluded
}

/** `[{ name, image, body }]` for every `FROM` stage, in order. */
export function dockerStages(dockerfile) {
  const lines = dockerfile.split("\n")
  const stages = []
  for (const line of lines) {
    const from = line.match(/^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/i)
    if (from) stages.push({ image: from[1], name: from[2] ?? null, body: [] })
    else stages.at(-1)?.body.push(line)
  }
  return stages.map((stage) => ({ ...stage, body: stage.body.join("\n") }))
}

/**
 * cognia-server creates the workspace tree as this uid, and the runners and
 * the workspace runtime write the same volume. A directory one uid creates
 * 0755 is read-only to every other, so all of them run as it.
 */
export const SHARED_WORKSPACE_UID = "10001"
/** Each image that writes the shared workspace, with the stages it ships. */
export const SHARED_WORKSPACE_IMAGES = {
  "deploy/docker/Dockerfile.cognia-server": ["runtime-slim", "runtime-full"],
  "deploy/runner/Dockerfile": ["selected", "full"],
}
/** Entrypoints that start as root and drop to the workspace user with `exec gosu`. */
export const SHARED_WORKSPACE_ENTRYPOINTS = ["services/workspace-runtime/entrypoint.sh"]

/**
 * Each named stage's effective `USER`: its own last `USER` line, else the one
 * of the stage it builds on, else `null` (the base image's user).
 */
export function stageUsers(dockerfile) {
  const users = new Map()
  for (const stage of dockerStages(dockerfile)) {
    const own = [...stage.body.matchAll(/^\s*USER\s+(\S+)/gim)].at(-1)?.[1]
    if (stage.name) users.set(stage.name, own ?? users.get(stage.image) ?? null)
  }
  return users
}

/** The user spec an entrypoint's `exec gosu` drops to, resolving one variable the script assigns. */
export function gosuUser(script) {
  const spec = script.match(/^\s*exec\s+gosu\s+"?([^"\s]+)"?\s/m)?.[1]
  if (!spec) return null
  const variable = spec.match(/^\$\{?(\w+)\}?$/)?.[1]
  if (!variable) return spec
  return script.match(new RegExp(`^\\s*${variable}=["']?([^"'\\s]+)`, "m"))?.[1] ?? null
}

export function checkSharedWorkspaceUid({ dockerfiles, entrypoints }) {
  const problems = []
  const uid = SHARED_WORKSPACE_UID
  const why = `cognia-server creates the workspace tree as uid ${uid}, and a directory one uid creates 0755 is read-only to every other`
  for (const [rel, stages] of Object.entries(SHARED_WORKSPACE_IMAGES)) {
    const users = stageUsers(dockerfiles[rel] ?? "")
    for (const stage of stages) {
      if (!users.has(stage)) {
        problems.push(`${rel}: no \`${stage}\` stage, the image that writes the shared workspace.`)
        continue
      }
      const spec = users.get(stage)
      if (spec?.split(":")[0] !== uid)
        problems.push(
          `${rel}: stage \`${stage}\` runs as ${spec ? `\`${spec}\`` : "the base image's user"}, not uid ${uid}; ${why}.`
        )
    }
  }
  for (const rel of SHARED_WORKSPACE_ENTRYPOINTS) {
    const spec = gosuUser(entrypoints[rel] ?? "")
    if (spec?.split(":")[0] !== uid)
      problems.push(
        `${rel}: drops to ${spec ? `\`${spec}\`` : "no user (no \`exec gosu\`)"}, not uid ${uid}; ${why}.`
      )
  }
  return problems
}

export const EGRESS_GUARDRAILS = "deploy/k8s/base/guardrails.yaml"
export const EGRESS_DENY_METADATA_COMPONENT =
  "deploy/k8s/components/egress-deny-metadata/kustomization.yaml"
/** Each catch-all destination and the instance-metadata addresses it must exclude. */
export const METADATA_EXCLUSIONS = {
  "0.0.0.0/0": ["169.254.0.0/16"],
  "::/0": ["fd00:ec2::254/128", "fd20:ce::254/128"],
}

export function checkEgressDenyMetadata({ guardrailsText, componentText }) {
  const rel = EGRESS_DENY_METADATA_COMPONENT
  const problems = []
  const policies = parseAllDocuments(guardrailsText).map((doc) => doc.toJS())
  const target = policies.find(
    (doc) => doc?.kind === "NetworkPolicy" && doc.metadata?.name === "default-egress"
  )
  if (!target?.spec?.policyTypes?.includes("Egress"))
    problems.push(
      `${EGRESS_GUARDRAILS}: no \`default-egress\` Egress policy, the one ${rel} replaces.`
    )
  const component = parseYaml(componentText) ?? {}
  if (component.kind !== "Component") problems.push(`${rel}: not a kustomize Component.`)
  const patch = (component.patches ?? []).find(
    (entry) => entry?.target?.kind === "NetworkPolicy" && entry.target.name === "default-egress"
  )
  const op = patch?.patch
    ? (parseYaml(patch.patch) ?? []).find(
        (entry) => entry?.op === "replace" && entry.path === "/spec/egress"
      )
    : null
  if (!Array.isArray(op?.value)) {
    problems.push(`${rel}: no \`replace /spec/egress\` patch on \`default-egress\`.`)
    return problems
  }
  const rules = op.value
  const ports = (rule) => (rule.ports ?? []).map((port) => `${port.port}/${port.protocol}`)
  if (!rules.some((rule) => !rule.to && ["53/UDP", "53/TCP"].every((p) => ports(rule).includes(p))))
    problems.push(`${rel}: no rule allowing DNS (53/UDP and 53/TCP) to any resolver.`)
  if (
    !rules.some((rule) => (rule.to ?? []).some((peer) => peer.namespaceSelector && !peer.ipBlock))
  )
    problems.push(
      `${rel}: no rule allowing in-cluster pods by selector. An ipBlock does not match pods or nodes on Cilium, so without it cognia-server loses the workspace runtimes and runners.`
    )
  if (rules.some((rule) => !rule.to && !rule.ports))
    problems.push(`${rel}: a rule with neither \`to\` nor \`ports\` allows everything again.`)
  const blocks = rules.flatMap((rule) =>
    (rule.to ?? []).map((peer) => peer.ipBlock).filter(Boolean)
  )
  for (const [cidr, exclusions] of Object.entries(METADATA_EXCLUSIONS)) {
    const catchAlls = blocks.filter((block) => block.cidr === cidr)
    if (catchAlls.length === 0)
      problems.push(`${rel}: no \`${cidr}\` ipBlock for external traffic.`)
    for (const block of catchAlls) {
      const missing = exclusions.filter((address) => !(block.except ?? []).includes(address))
      if (missing.length > 0)
        problems.push(
          `${rel}: the \`${cidr}\` ipBlock does not exclude ${missing.join(", ")}, so pods reach instance metadata.`
        )
    }
  }
  return problems
}

/** Problems with one plugin-consuming Dockerfile. */
export function checkPluginConsumerDockerfile(rel, dockerfile) {
  const problems = []
  const stages = dockerStages(dockerfile)
  const placeholder = stages.find((stage) => stage.name === PLUGIN_CONTEXT)
  if (!placeholder)
    problems.push(
      `${rel}: no \`${PLUGIN_CONTEXT}\` stage. The named build context replaces it; without it a build that forgot the context has no clear failure.`
    )
  else if (!/\bexit\s+1\b/.test(placeholder.body))
    problems.push(
      `${rel}: the \`${PLUGIN_CONTEXT}\` placeholder stage does not fail. It only runs when no plugin set was passed, and must stop the build then.`
    )
  const consumers = stages.filter((stage) =>
    new RegExp(`^\\s*COPY\\s+--from=${PLUGIN_CONTEXT}\\s`, "m").test(stage.body)
  )
  if (consumers.length === 0)
    problems.push(`${rel}: never copies the \`${PLUGIN_CONTEXT}\` context into a build stage.`)
  for (const stage of consumers) {
    const copy = stage.body.match(
      new RegExp(`^\\s*COPY\\s+--from=${PLUGIN_CONTEXT}\\s+\\S+\\s+(\\S+)`, "m")
    )
    const destination = copy?.[1].replace(/\/+$/, "")
    const env = stage.body.slice(copy.index).match(/^\s*ENV\s+COGNIA_PLUGIN_ARTIFACTS[=\s]+(\S+)/m)
    if (!env || env[1].replace(/\/+$/, "") !== destination)
      problems.push(
        `${rel}: stage ${stage.name ?? stage.image} copies the plugin set to ${destination} but does not then point COGNIA_PLUGIN_ARTIFACTS at it, so staging would look for plugin source.`
      )
  }
  for (const line of dockerfile.split("\n")) {
    if (!/^\s*(?:COPY|ADD)\s/i.test(line) || /--from=/.test(line)) continue
    const inputs = line
      .trim()
      .split(/\s+/)
      .slice(1, -1)
      .filter((input) => !input.startsWith("--"))
    if (inputs.some((input) => /^(?:\.\/)?plugins(?:\/|$)/.test(input)))
      problems.push(
        `${rel}: copies plugin source (${line.trim()}); take the plugin artifact set instead.`
      )
  }
  return problems
}

/** Every compose build of a plugin consumer must pass the named context. */
export function checkComposePluginContexts({ composeText, rel = COMPOSE_BASE }) {
  const problems = []
  const compose = parseYaml(composeText) ?? {}
  for (const [name, service] of Object.entries(compose.services ?? {})) {
    const build = service?.build
    if (!build || typeof build !== "object") continue
    if (!PLUGIN_CONSUMER_DOCKERFILES.includes(build.dockerfile)) continue
    const contexts = build.additional_contexts ?? {}
    const named = Array.isArray(contexts)
      ? contexts.some((entry) => String(entry).startsWith(`${PLUGIN_CONTEXT}=`))
      : Object.hasOwn(contexts, PLUGIN_CONTEXT)
    if (!named)
      problems.push(
        `${rel}: service "${name}" builds ${build.dockerfile} without additional_contexts.${PLUGIN_CONTEXT}.`
      )
  }
  return problems
}

export function checkPluginArtifactConsumers({ dockerignore, dockerfiles, composeText }) {
  const problems = []
  if (!dockerignoreExcludesPlugins(dockerignore))
    problems.push(
      `${DOCKERIGNORE}: plugins/ reaches the build context. Images take first-party plugins only as the verified artifact set, so the build keeps working once plugins/ moves to its own repository.`
    )
  for (const [rel, text] of Object.entries(dockerfiles))
    problems.push(...checkPluginConsumerDockerfile(rel, text))
  problems.push(...checkComposePluginContexts({ composeText }))
  return problems
}

/** cognia-server's whole shutdown (`run_serve` in crates/cognia-server/src/main.rs) ends at 295 s. */
export const SERVER_STOP_GRACE_SECONDS = 300
export const K8S_SERVER = "deploy/k8s/base/cognia-server.yaml"
export const COMPOSE_DIR = "deploy/compose"

/** Each compose file overlays the base one, or names its services with `extends`. */
export function checkServerStopGrace({ composeOverlays, baseText, k8sText }) {
  const problems = []
  const grace = parseYaml(baseText)?.services?.["cognia-server"]?.stop_grace_period
  if (grace !== `${SERVER_STOP_GRACE_SECONDS}s`)
    problems.push(
      `${COMPOSE_BASE}: cognia-server stop_grace_period is ${grace ?? "unset"}, not ${SERVER_STOP_GRACE_SECONDS}s. Docker kills the server while it still drains requests and closes its brain's store.`
    )
  for (const [rel, text] of Object.entries(composeOverlays)) {
    // Compose's own tags (`!reset`, `!override`) are not YAML ones.
    const services = parseYaml(text, { logLevel: "silent" })?.services ?? {}
    for (const [name, service] of Object.entries(services))
      if (name.startsWith("cognia-server") && service?.stop_grace_period !== undefined)
        problems.push(
          `${rel}: service "${name}" sets its own stop_grace_period; ${COMPOSE_BASE} owns it.`
        )
  }
  const server = parseAllDocuments(k8sText)
    .map((document) => document.toJS())
    .find((resource) => resource?.kind === "StatefulSet")
  const seconds = server?.spec?.template?.spec?.terminationGracePeriodSeconds
  if (seconds !== SERVER_STOP_GRACE_SECONDS)
    problems.push(
      `${K8S_SERVER}: terminationGracePeriodSeconds is ${seconds ?? "unset"}, not ${SERVER_STOP_GRACE_SECONDS}.`
    )
  return problems
}

export function runChecks(inputs) {
  return [
    ...checkRustBases({ dockerfiles: inputs.rustDockerfiles, channel: inputs.channel }),
    ...checkNodeBases({
      dockerfiles: inputs.nodeDockerfiles,
      enginesNode: inputs.enginesNode,
      packageManager: inputs.packageManager,
    }),
    ...checkComposeImagesPublished({
      composeFiles: inputs.composeFiles,
      imagesWorkflow: inputs.imagesWorkflow,
    }),
    ...checkImageOwners({
      files: inputs.imageReferenceFiles,
      imagesWorkflow: inputs.imagesWorkflow,
      appOwner: inputs.appOwner,
    }),
    ...checkComposePortsParametrized({ composeText: inputs.composeFiles[COMPOSE_BASE] }),
    ...checkInstanceScoping({
      baseText: inputs.composeFiles[COMPOSE_BASE],
      t2Text: inputs.composeFiles[COMPOSE_T2],
    }),
    ...checkWorkflowPnpmPins({
      workflows: inputs.workflows,
      packageManager: inputs.packageManager,
    }),
    ...checkPluginArtifactConsumers({
      dockerignore: inputs.dockerignore,
      dockerfiles: inputs.pluginDockerfiles,
      composeText: inputs.composeFiles[COMPOSE_BASE],
    }),
    ...checkSharedWorkspaceUid({
      dockerfiles: inputs.workspaceWriterDockerfiles,
      entrypoints: inputs.workspaceWriterEntrypoints,
    }),
    ...checkEgressDenyMetadata({
      guardrailsText: inputs.egressGuardrails,
      componentText: inputs.egressDenyMetadataComponent,
    }),
    ...checkServerStopGrace({
      composeOverlays: inputs.composeOverlays,
      baseText: inputs.composeFiles[COMPOSE_BASE],
      k8sText: inputs.k8sServer,
    }),
  ]
}

/** Where image defaults and examples are written: deployment files, the docs, the renderer. */
export const IMAGE_REFERENCE_ROOTS = ["deploy", "docs/content/docs"]
export const IMAGE_REFERENCE_FILES = ["lib/server-ops/deployment-renderer.ts"]

function imageReferenceFiles() {
  const files = [...IMAGE_REFERENCE_FILES]
  const walk = (rel) => {
    for (const entry of readdirSync(join(REPO_ROOT, rel), { withFileTypes: true })) {
      const child = `${rel}/${entry.name}`
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") walk(child)
      } else if (/\.(ya?ml|md|mdx|example)$/.test(entry.name)) {
        files.push(child)
      }
    }
  }
  for (const root of IMAGE_REFERENCE_ROOTS) walk(root)
  return files.sort()
}

export function loadRepoInputs() {
  const pkg = JSON.parse(read("package.json"))
  const workflowFiles = readdirSync(join(REPO_ROOT, WORKFLOWS_DIR)).filter((f) =>
    /\.ya?ml$/.test(f)
  )
  return {
    channel: toolchainChannel(read("rust-toolchain.toml")),
    enginesNode: pkg.engines?.node,
    packageManager: pkg.packageManager,
    rustDockerfiles: Object.fromEntries(
      ROOT_CONTEXT_RUST_DOCKERFILES.map((rel) => [rel, read(rel)])
    ),
    nodeDockerfiles: Object.fromEntries(
      ROOT_WORKSPACE_NODE_DOCKERFILES.map((rel) => [rel, read(rel)])
    ),
    composeFiles: Object.fromEntries(COMPOSE_FILES_WITH_IMAGES.map((rel) => [rel, read(rel)])),
    dockerignore: read(DOCKERIGNORE),
    pluginDockerfiles: Object.fromEntries(
      PLUGIN_CONSUMER_DOCKERFILES.map((rel) => [rel, read(rel)])
    ),
    workspaceWriterDockerfiles: Object.fromEntries(
      Object.keys(SHARED_WORKSPACE_IMAGES).map((rel) => [rel, read(rel)])
    ),
    workspaceWriterEntrypoints: Object.fromEntries(
      SHARED_WORKSPACE_ENTRYPOINTS.map((rel) => [rel, read(rel)])
    ),
    composeOverlays: Object.fromEntries(
      readdirSync(join(REPO_ROOT, COMPOSE_DIR))
        .filter((f) => /\.ya?ml$/.test(f) && `${COMPOSE_DIR}/${f}` !== COMPOSE_BASE)
        .map((f) => [`${COMPOSE_DIR}/${f}`, read(`${COMPOSE_DIR}/${f}`)])
    ),
    k8sServer: read(K8S_SERVER),
    egressGuardrails: read(EGRESS_GUARDRAILS),
    egressDenyMetadataComponent: read(EGRESS_DENY_METADATA_COMPONENT),
    imagesWorkflow: read(IMAGES_WORKFLOW),
    appOwner: appImagesOwner(read("Cargo.toml")),
    imageReferenceFiles: Object.fromEntries(imageReferenceFiles().map((rel) => [rel, read(rel)])),
    workflows: Object.fromEntries(
      workflowFiles.map((f) => [`${WORKFLOWS_DIR}/${f}`, read(`${WORKFLOWS_DIR}/${f}`)])
    ),
  }
}

const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]

if (invokedDirectly) {
  const problems = runChecks(loadRepoInputs())
  if (problems.length > 0) {
    console.error("deploy-suite: the container/deploy suite has drifted\n")
    for (const problem of problems) console.error(`  ✗ ${problem}`)
    console.error(`\n${problems.length} problem(s).`)
    process.exit(1)
  }
  console.log(
    `deploy-suite: OK — ${ROOT_CONTEXT_RUST_DOCKERFILES.length} Rust images on the toolchain pin, ${ROOT_WORKSPACE_NODE_DOCKERFILES.length} Node images on engines/packageManager, every compose default image published, host ports and instance scoping parametrized, workflow pnpm pins aligned, ${PLUGIN_CONSUMER_DOCKERFILES.length} plugin consumers take the artifact set and never plugin source, every shared-workspace writer runs as uid ${SHARED_WORKSPACE_UID}, the metadata egress component keeps in-cluster pods by selector.`
  )
}
