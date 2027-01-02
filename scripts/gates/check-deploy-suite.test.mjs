import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { resolveMemberRuntimePartition } from "../../services/workspace-runtime/src/member-partition.mjs"
import { execFile, spawnSync } from "node:child_process"
import { promisify } from "node:util"
import { createRuntimeServer } from "../../services/workspace-runtime/src/runtime-server.mjs"
import { parseAllDocuments } from "yaml"

import {
  COMPOSE_BASE,
  COMPOSE_T2,
  appImagesOwner,
  checkComposeImagesPublished,
  checkEgressDenyMetadata,
  checkImageOwners,
  checkComposePluginContexts,
  checkPluginArtifactConsumers,
  checkPluginConsumerDockerfile,
  checkComposePortsParametrized,
  checkInstanceScoping,
  checkNodeBases,
  checkRustBases,
  checkServerStopGrace,
  checkSharedWorkspaceUid,
  checkWorkflowPnpmPins,
  composeDefault,
  dockerignoreExcludesPlugins,
  dockerStages,
  fromImages,
  ghcrImageName,
  ghcrImageOwner,
  gosuUser,
  hostPortSide,
  loadRepoInputs,
  publishedImageNames,
  runChecks,
  stageUsers,
  toolchainChannel,
} from "./check-deploy-suite.mjs"

const GOOD_BASE = `
name: \${COGNIA_INSTANCE:-cognia}
services:
  signaling:
    image: \${SIGNALING_IMAGE:-ghcr.io/cognia-labs/cognia-signaling:latest}
    ports:
      - "\${COGNIA_BIND_ADDRESS:-0.0.0.0}:\${SIGNALING_PORT:-7892}:7892"
  cognia-server:
    stop_grace_period: 300s
    image: \${COGNIA_SERVER_IMAGE:-ghcr.io/owner/cognia-server:latest-full}
    build:
      context: ../../
      dockerfile: deploy/docker/Dockerfile.cognia-server
      additional_contexts:
        plugin-artifacts: \${COGNIA_PLUGIN_ARTIFACTS_CONTEXT:-../../.cache/plugin-artifact-releases/current}
    environment:
      COGNIA_DEPLOYMENT_ID: \${COMPOSE_PROJECT_NAME:?Compose project name required}
    ports:
      - "\${COGNIA_BIND_ADDRESS:-0.0.0.0}:\${COGNIA_SERVER_PORT:-27890}:27890"
  caddy:
    image: \${COGNIA_WEB_IMAGE:-ghcr.io/owner/cognia-web:latest}
    ports:
      - "\${COGNIA_HTTPS_PORT:-443}:443/udp"
  prometheus:
    image: prom/prometheus:v3.5.0
`

const GOOD_T2 = `
services:
  cognia-server:
    environment:
      COGNIA_WORKSPACES_VOLUME: \${COMPOSE_PROJECT_NAME:?Compose project name required}_workspaces
  workspace-runtime-default:
    image: \${COGNIA_WORKSPACE_RUNTIME_IMAGE:-ghcr.io/owner/cognia-workspace-runtime:latest}
volumes:
  cognia_workspaces:
    name: \${COMPOSE_PROJECT_NAME:?Compose project name required}_workspaces
`

const GOOD_IMAGES_WORKFLOW = `
jobs:
  fast-images:
    strategy:
      matrix:
        include:
          - name: cognia-signaling
          - name: cognia-web
          - name: cognia-workspace-runtime
  cognia-server-image:
    steps:
      - uses: docker/metadata-action@v6
        with:
          images: ghcr.io/\${{ needs.vars.outputs.owner }}/cognia-server
`

const GOOD_RUST = {
  "Dockerfile.a": "FROM rust:1.95-bookworm AS builder\nFROM debian:bookworm-slim\n",
  "Dockerfile.b":
    "FROM registry.k8s.io/kubectl:v1 AS kubectl\nFROM rust:1.95.0-bookworm AS builder\n",
}

const GOOD_NODE = {
  "Dockerfile.web":
    "FROM node:26-bookworm AS web-build\nARG PNPM_VERSION=11.18.0\nRUN npm i -g pnpm@${PNPM_VERSION}\nFROM caddy:2.10\n",
}

const GOOD_PLUGIN_CONSUMER = `FROM node:26-bookworm AS plugin-artifacts
RUN echo "pass --build-context plugin-artifacts=<dir>" >&2 \\
    && exit 1

FROM node:26-bookworm AS web-build
COPY . .
COPY --from=plugin-artifacts / /plugin-artifacts/
ENV COGNIA_PLUGIN_ARTIFACTS=/plugin-artifacts
RUN pnpm build
FROM caddy:2.10
COPY --from=web-build /app/out /srv
`

const GOOD_SERVER_DOCKERFILE = `
FROM node:26-trixie-slim AS runtime-slim
RUN useradd --uid 10001 cognia
USER 10001:10001
FROM runtime-slim AS runtime-full
USER root
RUN apt-get install -y git
USER 10001:10001
`
const GOOD_RUNNER_DOCKERFILE = `
FROM debian:bookworm-slim AS base
USER root
FROM base AS selected
USER 10001:10001
FROM base AS full
USER 10001:10001
`
const GOOD_RUNTIME_ENTRYPOINT = `#!/bin/sh
RUNTIME_USER=10001:10001
chown "$RUNTIME_USER" /workspace
exec gosu "$RUNTIME_USER" node /opt/cognia-runtime/src/main.mjs
`
const GOOD_WORKSPACE_WRITERS = {
  dockerfiles: {
    "deploy/docker/Dockerfile.cognia-server": GOOD_SERVER_DOCKERFILE,
    "deploy/runner/Dockerfile": GOOD_RUNNER_DOCKERFILE,
  },
  entrypoints: { "services/workspace-runtime/entrypoint.sh": GOOD_RUNTIME_ENTRYPOINT },
}

const GOOD_GUARDRAILS = `apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: default-deny
spec:
  podSelector: {}
  policyTypes: [Ingress, Egress]
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: default-egress
spec:
  podSelector: {}
  policyTypes: [Egress]
  egress:
    - {}
`
const egressComponent = (egress) => `apiVersion: kustomize.config.k8s.io/v1alpha1
kind: Component
patches:
  - target:
      kind: NetworkPolicy
      name: default-egress
    patch: |-
      - op: replace
        path: /spec/egress
        value:
${egress.replace(/^/gm, "          ")}
`
const GOOD_EGRESS_RULES = `- ports:
    - { port: 53, protocol: UDP }
    - { port: 53, protocol: TCP }
- to:
    - namespaceSelector: {}
- to:
    - ipBlock: { cidr: 0.0.0.0/0, except: [169.254.0.0/16] }
    - ipBlock: { cidr: "::/0", except: ["fd00:ec2::254/128", "fd20:ce::254/128"] }`
const GOOD_EGRESS_COMPONENT = egressComponent(GOOD_EGRESS_RULES)

const GOOD_DOCKERIGNORE = "node_modules\n# source never enters an image\nplugins\n.git\n"

const GOOD_INPUTS = {
  channel: "1.95",
  enginesNode: ">=26.0.0",
  packageManager: "pnpm@11.18.0",
  rustDockerfiles: GOOD_RUST,
  nodeDockerfiles: GOOD_NODE,
  composeFiles: { [COMPOSE_BASE]: GOOD_BASE, [COMPOSE_T2]: GOOD_T2 },
  imagesWorkflow: GOOD_IMAGES_WORKFLOW,
  appOwner: "cognia-labs",
  imageReferenceFiles: {
    [COMPOSE_BASE]: GOOD_BASE,
    [COMPOSE_T2]: GOOD_T2,
    "deploy/k8s/base/cognia-server.yaml": "image: ghcr.io/cognia-labs/cognia-server:latest-full\n",
  },
  dockerignore: GOOD_DOCKERIGNORE,
  pluginDockerfiles: { "Dockerfile.web": GOOD_PLUGIN_CONSUMER },
  workspaceWriterDockerfiles: GOOD_WORKSPACE_WRITERS.dockerfiles,
  egressGuardrails: GOOD_GUARDRAILS,
  egressDenyMetadataComponent: GOOD_EGRESS_COMPONENT,
  workspaceWriterEntrypoints: GOOD_WORKSPACE_WRITERS.entrypoints,
  composeOverlays: {},
  k8sServer:
    "kind: StatefulSet\nspec:\n  template:\n    spec:\n      terminationGracePeriodSeconds: 300\n",
  workflows: {
    "a.yml": "jobs:\n  x:\n    steps:\n      - uses: pnpm/action-setup@v6\n",
    "b.yml":
      "jobs:\n  y:\n    steps:\n      - uses: pnpm/action-setup@v6\n        with:\n          version: 11.18.0\n",
  },
}

test("a coherent suite passes every check", () => {
  assert.deepEqual(runChecks(GOOD_INPUTS), [])
})

test("the checked-in repository passes", () => {
  assert.deepEqual(runChecks(loadRepoInputs()), [])
})

test("toolchainChannel reads the pin", () => {
  assert.equal(toolchainChannel('[toolchain]\nchannel = "1.95"\n'), "1.95")
  assert.throws(() => toolchainChannel("[toolchain]\n"))
})

test("fromImages sees every stage base, including --platform", () => {
  assert.deepEqual(
    fromImages("FROM --platform=$BUILDPLATFORM rust:1.95 AS a\nfrom node:26 as b\n"),
    ["rust:1.95", "node:26"]
  )
})

// The real drift: two Dockerfiles stayed on rust:1.89 after the workspace
// pin moved to 1.95, and their `--locked` builds resolve the shared lockfile.
test("a Rust base behind the toolchain pin is a problem", () => {
  const problems = checkRustBases({
    dockerfiles: { "Dockerfile.old": "FROM rust:1.89-bookworm AS builder\n" },
    channel: "1.95",
  })
  assert.equal(problems.length, 1)
  assert.match(problems[0], /rust:1\.89-bookworm/)
  assert.match(problems[0], /pins 1\.95/)
})

test("a stale Rust toolchain override cannot hide behind an upgraded base image", () => {
  const dockerfile = "FROM rust:1.96.1-bookworm AS chef\nENV RUSTUP_TOOLCHAIN=1.95.0\n"
  const problems = checkRustBases({ dockerfiles: { chef: dockerfile }, channel: "1.96" })
  assert.equal(problems.length, 1)
  assert.match(problems[0], /RUSTUP_TOOLCHAIN.*1\.95/)
  assert.deepEqual(
    checkRustBases({
      dockerfiles: {
        chef: dockerfile.replace("RUSTUP_TOOLCHAIN=1.95.0", "RUSTUP_TOOLCHAIN=1.96.1"),
      },
      channel: "1.96",
    }),
    []
  )
})

test("a patch-level rust tag on the same channel is fine", () => {
  assert.deepEqual(
    checkRustBases({ dockerfiles: { d: "FROM rust:1.95.0-slim\n" }, channel: "1.95" }),
    []
  )
})

// node:22 shipped for the web image against an engines.node >= 26 workspace.
test("a Node base below engines.node is a problem", () => {
  const problems = checkNodeBases({
    dockerfiles: { d: "FROM node:22-alpine\nARG PNPM_VERSION=11.18.0\n" },
    enginesNode: ">=26.0.0",
    packageManager: "pnpm@11.18.0",
  })
  assert.equal(problems.length, 1)
  assert.match(problems[0], /node:22-alpine/)
})

test("a missing or mismatched pnpm pin is a problem", () => {
  const missing = checkNodeBases({
    dockerfiles: { d: "FROM node:26\nRUN corepack enable\n" },
    enginesNode: ">=26",
    packageManager: "pnpm@11.18.0",
  })
  assert.equal(missing.length, 1)
  assert.match(missing[0], /ARG PNPM_VERSION/)

  const mismatched = checkNodeBases({
    dockerfiles: { d: "FROM node:26\nARG PNPM_VERSION=10.28.2\n" },
    enginesNode: ">=26",
    packageManager: "pnpm@11.18.0",
  })
  assert.equal(mismatched.length, 1)
  assert.match(mismatched[0], /10\.28\.2/)
})

test("composeDefault unwraps both default forms and passes literals through", () => {
  assert.equal(composeDefault("${X:-ghcr.io/o/a:1}"), "ghcr.io/o/a:1")
  assert.equal(composeDefault("${X-ghcr.io/o/a:1}"), "ghcr.io/o/a:1")
  assert.equal(composeDefault("postgres:17-alpine"), "postgres:17-alpine")
  assert.equal(composeDefault("${X:?required}"), "${X:?required}")
  assert.equal(composeDefault(undefined), undefined)
})

test("ghcrImageName extracts the repository leaf only for ghcr references", () => {
  assert.equal(ghcrImageName("ghcr.io/maxqian888/cognia-web:latest"), "cognia-web")
  assert.equal(ghcrImageName("ghcr.io/o/cognia-server@sha256:" + "a".repeat(64)), "cognia-server")
  assert.equal(ghcrImageName("ghcr.io/o/cognia-server"), "cognia-server")
  assert.equal(ghcrImageName("postgres:17-alpine"), undefined)
  assert.equal(ghcrImageName("${X:?required}"), undefined)
})

test("publishedImageNames unions the matrix and the metadata images", () => {
  assert.deepEqual([...publishedImageNames(GOOD_IMAGES_WORKFLOW)].sort(), [
    "cognia-server",
    "cognia-signaling",
    "cognia-web",
    "cognia-workspace-runtime",
  ])
})

// cognia-web was the compose default for the tls profile and a hard
// requirement of the production override, and nothing built it.
test("a compose default image nobody publishes is a problem", () => {
  const problems = checkComposeImagesPublished({
    composeFiles: { [COMPOSE_BASE]: GOOD_BASE },
    imagesWorkflow:
      "jobs:\n  fast-images:\n    strategy:\n      matrix:\n        include:\n          - name: cognia-signaling\n",
  })
  assert.equal(problems.length, 2)
  assert.ok(problems.some((p) => p.includes("cognia-web")))
  assert.ok(problems.some((p) => p.includes("cognia-server")))
})

// The relay and share images moved to cognia-labs/cognia-services, which
// publishes them under its own organization; this repository's images.yml
// no longer builds them.
test("service images resolve to the cognia-services organization, not images.yml", () => {
  assert.equal(ghcrImageOwner("ghcr.io/cognia-labs/cognia-share:latest"), "cognia-labs")
  assert.equal(ghcrImageOwner("postgres:17-alpine"), undefined)
  const compose = (owner) =>
    `services:\n  signaling:\n    image: \${SIGNALING_IMAGE:-ghcr.io/${owner}/cognia-signaling:latest}\n  share:\n    image: ghcr.io/${owner}/cognia-share:latest\n`
  const imagesWorkflow =
    "jobs:\n  fast-images:\n    strategy:\n      matrix:\n        include:\n          - name: cognia-web\n"
  // Not built here, so not "unpublished" either.
  assert.deepEqual(
    checkComposeImagesPublished({
      composeFiles: { [COMPOSE_BASE]: compose("maxqian888") },
      imagesWorkflow,
    }),
    []
  )
  const owners = (owner) =>
    checkImageOwners({
      files: { [COMPOSE_BASE]: compose(owner) },
      imagesWorkflow,
      appOwner: "app-owner",
    })
  assert.deepEqual(owners("cognia-labs"), [])
  const stale = owners("maxqian888")
  assert.equal(stale.length, 2)
  assert.ok(stale.every((problem) => problem.includes("ghcr.io/cognia-labs/")))
})

test("the app owner is the root Cargo.toml repository's owner, lowercased", () => {
  assert.equal(
    appImagesOwner('[workspace.package]\nrepository = "https://github.com/Cognia-Labs/cognia"\n'),
    "cognia-labs"
  )
  assert.equal(appImagesOwner('[workspace.package]\nedition = "2021"\n'), undefined)
  assert.match(
    checkImageOwners({ files: {}, imagesWorkflow: GOOD_IMAGES_WORKFLOW, appOwner: undefined })[0],
    /names no github\.com owner/
  )
})

// The 2026-10-27 repository move left every default on the old owner, where
// nothing new is published: T2's runner (an environment default, which the
// service-image check never read), the docker proxy, the Kubernetes base and
// its kustomize `images:` names, and the docs' examples.
test("every image reference in deployment files and docs names the publishing owner", () => {
  const imagesWorkflow = `
jobs:
  runner-image:
    steps:
      - uses: docker/metadata-action@v6
        with:
          images: ghcr.io/\${{ needs.vars.outputs.owner }}/cognia-runner
  fast-images:
    strategy:
      matrix:
        include:
          - name: cognia-docker-proxy
`
  const files = {
    "deploy/compose/docker-compose.t2.yml": `services:
  docker-proxy:
    image: \${COGNIA_DOCKER_PROXY_IMAGE:-ghcr.io/maxqian888/cognia-docker-proxy:latest}
  cognia-server:
    environment:
      COGNIA_RUNNER_IMAGE: \${COGNIA_RUNNER_IMAGE:-ghcr.io/maxqian888/cognia-runner:latest}
`,
    "docs/content/docs/en/dev/deployment.mdx":
      "Pull `ghcr.io/maxqian888/cognia-runner:latest`, or `ghcr.io/<owner>/cognia-runner`.\n",
    // Placeholders and third-party images are not ours to check.
    "deploy/k8s/overlays/production/kustomization.yaml":
      "newName: ghcr.io/owner/cognia-runner\nimage: ghcr.io/drakkan/sftpgo:v2\n",
  }
  const problems = checkImageOwners({ files, imagesWorkflow, appOwner: "cognia-labs" })
  assert.deepEqual(
    problems.map(
      (problem) => problem.split(":")[0] + " " + problem.match(/ghcr\.io\/\S+? /)[0].trim()
    ),
    [
      "deploy/compose/docker-compose.t2.yml ghcr.io/maxqian888/cognia-docker-proxy",
      "deploy/compose/docker-compose.t2.yml ghcr.io/maxqian888/cognia-runner",
      "docs/content/docs/en/dev/deployment.mdx ghcr.io/maxqian888/cognia-runner",
    ]
  )
  assert.ok(problems.every((problem) => problem.includes("publishes it as ghcr.io/cognia-labs/")))
})

test("hostPortSide keeps the bind address and drops the protocol", () => {
  assert.equal(hostPortSide("0.0.0.0:${A:-80}:80"), "0.0.0.0:${A:-80}")
  assert.equal(hostPortSide("${A:-443}:443/udp"), "${A:-443}")
  assert.equal(hostPortSide("27891:27890"), "27891")
  assert.equal(hostPortSide("27890"), "")
})

test("a literal host port is a problem", () => {
  const problems = checkComposePortsParametrized({
    composeText: 'services:\n  s:\n    ports:\n      - "7892:7892"\n      - "${P:-1}:1"\n',
    rel: "x.yml",
  })
  assert.equal(problems.length, 1)
  assert.match(problems[0], /"7892:7892"/)
})

test("long-syntax ports are refused because the host side is not inspectable", () => {
  const problems = checkComposePortsParametrized({
    composeText: "services:\n  s:\n    ports:\n      - target: 80\n        published: 8080\n",
    rel: "x.yml",
  })
  assert.equal(problems.length, 1)
  assert.match(problems[0], /long syntax/)
})

test("instance scoping binds the deployment and workspace volume to the effective project", () => {
  const fixedProject = GOOD_BASE.replace("name: ${COGNIA_INSTANCE:-cognia}", "name: cognia")
  assert.equal(checkInstanceScoping({ baseText: fixedProject, t2Text: GOOD_T2 }).length, 1)

  const noDeployment = GOOD_BASE.replace(
    "COGNIA_DEPLOYMENT_ID: ${COMPOSE_PROJECT_NAME:?Compose project name required}",
    "COGNIA_DEPLOYMENT_ID: cognia"
  )
  const problems = checkInstanceScoping({ baseText: noDeployment, t2Text: GOOD_T2 })
  assert.equal(problems.length, 1)
  assert.match(problems[0], /COGNIA_DEPLOYMENT_ID/)

  const fixedVolume = GOOD_T2.replace(
    "name: ${COMPOSE_PROJECT_NAME:?Compose project name required}_workspaces",
    "name: cognia_workspaces"
  )
  const volumeProblems = checkInstanceScoping({ baseText: GOOD_BASE, t2Text: fixedVolume })
  assert.equal(volumeProblems.length, 2, volumeProblems.join("\n"))
  assert.ok(volumeProblems.some((p) => p.includes("does not derive")))
  assert.ok(volumeProblems.some((p) => p.includes("must equal")))
})

// compose-e2e.yml pinned pnpm 10.28.2 against a pnpm 11 lockfile.
test("a workflow pnpm pin that differs from packageManager is a problem", () => {
  const problems = checkWorkflowPnpmPins({
    workflows: {
      "w.yml":
        "jobs:\n  j:\n    steps:\n      - uses: pnpm/action-setup@v5\n        with:\n          version: 10.28.2\n",
    },
    packageManager: "pnpm@11.18.0",
  })
  assert.equal(problems.length, 1)
  assert.match(problems[0], /10\.28\.2/)
  assert.match(problems[0], /job "j"/)
})

test("workspace runtime installs patched dependencies without relocating pnpm links", () => {
  const source = readFileSync(
    new URL("../../services/workspace-runtime/Dockerfile", import.meta.url),
    "utf8"
  )
  const manifest = JSON.parse(
    readFileSync(new URL("../../services/workspace-runtime/package.json", import.meta.url), "utf8")
  )
  assert.ok(
    source.includes(
      `mcr.microsoft.com/playwright:v${manifest.dependencies["playwright-core"]}-noble`
    )
  )
  assert.match(source, /FROM node:26-bookworm-slim AS node/)
  assert.match(source, /COPY --from=node \/usr\/local\/bin\/node \/usr\/local\/bin\/node/)
  assert.match(source, /COPY patches \/opt\/cognia-runtime-root\/patches/)
  assert.match(source, /pnpm install[^\n]*--ignore-scripts/)
  assert.match(
    source,
    /ln -s \/opt\/cognia-runtime-root\/services\/workspace-runtime\/node_modules \/opt\/cognia-runtime\/node_modules/
  )
})

test("the web image activates bounded CI static generation inside its build container", () => {
  const dockerfile = readFileSync(
    new URL("../../deploy/compose/Dockerfile.web", import.meta.url),
    "utf8"
  )
  assert.match(dockerfile, /^    CI=true \\$/m)
  assert.match(
    dockerfile,
    /^RUN pnpm build \\\n\s+&& if \[ -n "\$\{NEXT_PUBLIC_UPDATE_TRUST_ROOT\}" \]/m
  )
  assert.match(
    dockerfile,
    /require-update-trust-root\.mjs verify-export out --env NEXT_PUBLIC_UPDATE_TRUST_ROOT/
  )
  assert.doesNotMatch(dockerfile, /pnpm --dir sidecar install/)
  const { scripts } = JSON.parse(
    readFileSync(new URL("../../package.json", import.meta.url), "utf8")
  )
  assert.match(
    scripts.build,
    /^cross-env NODE_OPTIONS=--max-old-space-size=16384 node scripts\/build\/with-plugin-artifacts\.mjs -- next build$/
  )
  const config = readFileSync(new URL("../../next.config.ts", import.meta.url), "utf8")
  assert.match(
    config,
    /process\.env\.CI === "true" \|\| \(isProd && process\.env\.NEXT_PUBLIC_E2E === "1"\)\s*\? \{ cpus: 1, staticGenerationMaxConcurrency: 1 \}/
  )
})

test("dynamic dependency image matrices retain the complete declarative publication catalog", () => {
  const workflow = `
env:
  FAST_IMAGE_MATRIX: '[{"name":"cognia-web"},{"name":"cognia-signaling"}]'
jobs:
  fast-images:
    strategy:
      matrix:
        include: expression-from-planner
`
  assert.deepEqual([...publishedImageNames(workflow)].sort(), ["cognia-signaling", "cognia-web"])
  assert.throws(() => publishedImageNames("env:\n  FAST_IMAGE_MATRIX: invalid-json"))
})

test("dockerStages splits stages with their names and bodies", () => {
  const stages = dockerStages(GOOD_PLUGIN_CONSUMER)
  assert.deepEqual(
    stages.map((stage) => [stage.image, stage.name]),
    [
      ["node:26-bookworm", "plugin-artifacts"],
      ["node:26-bookworm", "web-build"],
      ["caddy:2.10", null],
    ]
  )
  assert.match(stages[1].body, /COPY --from=plugin-artifacts/)
})

test("plugins/ must stay out of the build context, with nothing under it re-included", () => {
  assert.equal(dockerignoreExcludesPlugins(GOOD_DOCKERIGNORE), true)
  assert.equal(dockerignoreExcludesPlugins("/plugins/\n"), true)
  assert.equal(dockerignoreExcludesPlugins("node_modules\n"), false)
  assert.equal(dockerignoreExcludesPlugins("# plugins\n"), false)
  assert.equal(dockerignoreExcludesPlugins("plugins\n!plugins\n"), false)
  assert.equal(dockerignoreExcludesPlugins("plugins\n!plugins/ocr/plugin.json\n"), false)
  // Other directories that happen to be called plugins are not the source tree.
  assert.equal(dockerignoreExcludesPlugins("public/plugins\n"), false)
  assert.deepEqual(
    checkPluginArtifactConsumers({
      dockerignore: "node_modules\n",
      dockerfiles: {},
      composeText: "services: {}\n",
    }).length,
    1
  )
})

test("a plugin consumer needs a failing placeholder and must name the copied set", () => {
  assert.deepEqual(checkPluginConsumerDockerfile("Dockerfile.web", GOOD_PLUGIN_CONSUMER), [])
  const noPlaceholder = GOOD_PLUGIN_CONSUMER.replace(
    /^FROM node:26-bookworm AS plugin-artifacts\n[^]*?\n\n/,
    ""
  )
  assert.match(
    checkPluginConsumerDockerfile("D", noPlaceholder).join("\n"),
    /no `plugin-artifacts` stage/
  )
  const silent = GOOD_PLUGIN_CONSUMER.replace("    && exit 1", "    && true")
  assert.match(checkPluginConsumerDockerfile("D", silent).join("\n"), /does not fail/)
  const unnamed = GOOD_PLUGIN_CONSUMER.replace(
    "ENV COGNIA_PLUGIN_ARTIFACTS=/plugin-artifacts\n",
    ""
  )
  assert.match(checkPluginConsumerDockerfile("D", unnamed).join("\n"), /COGNIA_PLUGIN_ARTIFACTS/)
  const elsewhere = GOOD_PLUGIN_CONSUMER.replace(
    "ENV COGNIA_PLUGIN_ARTIFACTS=/plugin-artifacts",
    "ENV COGNIA_PLUGIN_ARTIFACTS=/other"
  )
  assert.match(checkPluginConsumerDockerfile("D", elsewhere).join("\n"), /COGNIA_PLUGIN_ARTIFACTS/)
  const neverCopied = GOOD_PLUGIN_CONSUMER.replace(
    "COPY --from=plugin-artifacts / /plugin-artifacts/\n",
    ""
  )
  assert.match(checkPluginConsumerDockerfile("D", neverCopied).join("\n"), /never copies/)
  const source = GOOD_PLUGIN_CONSUMER.replace("COPY . .", "COPY plugins ./plugins")
  assert.match(checkPluginConsumerDockerfile("D", source).join("\n"), /copies plugin source/)
})

test("a compose build of a plugin consumer must pass the named context", () => {
  assert.deepEqual(checkComposePluginContexts({ composeText: GOOD_BASE }), [])
  const listForm = GOOD_BASE.replace(
    "        plugin-artifacts: ${COGNIA_PLUGIN_ARTIFACTS_CONTEXT:-../../.cache/plugin-artifact-releases/current}",
    "        - plugin-artifacts=../../.cache/plugin-artifact-releases/current"
  )
  assert.deepEqual(checkComposePluginContexts({ composeText: listForm }), [])
  const missing = GOOD_BASE.replace(/      additional_contexts:\n.*\n/, "")
  assert.match(
    checkComposePluginContexts({ composeText: missing }).join("\n"),
    /cognia-server.*additional_contexts\.plugin-artifacts/
  )
})

test("the image files before the artifact-set change fail the plugin-source check", () => {
  const before = {
    dockerignore: "node_modules\n.git\n",
    dockerfiles: {
      "deploy/compose/Dockerfile.web":
        "FROM node:26-bookworm AS web-build\nCOPY . .\nRUN pnpm build\n",
    },
    composeText: GOOD_BASE.replace(/      additional_contexts:\n.*\n/, ""),
  }
  const problems = checkPluginArtifactConsumers(before).join("\n")
  assert.match(problems, /plugins\/ reaches the build context/)
  assert.match(problems, /no `plugin-artifacts` stage/)
  assert.match(problems, /never copies/)
  assert.match(problems, /additional_contexts\.plugin-artifacts/)
})

test("a stage's user is its own last USER, else the stage it builds on", () => {
  const users = stageUsers(GOOD_SERVER_DOCKERFILE + "FROM runtime-full AS debug\nRUN true\n")
  assert.equal(users.get("runtime-slim"), "10001:10001")
  assert.equal(users.get("runtime-full"), "10001:10001")
  assert.equal(users.get("debug"), "10001:10001")
  assert.equal(stageUsers("FROM node:26 AS plain\nRUN true\n").get("plain"), null)
})

test("gosuUser reads a literal spec or the one variable the script assigns", () => {
  assert.equal(gosuUser(GOOD_RUNTIME_ENTRYPOINT), "10001:10001")
  assert.equal(gosuUser("exec gosu pwuser node main.mjs\n"), "pwuser")
  assert.equal(gosuUser("exec node main.mjs\n"), null)
})

test("the shared workspace writers all run as uid 10001", () => {
  assert.deepEqual(checkSharedWorkspaceUid(GOOD_WORKSPACE_WRITERS), [])
})

test("a workspace runtime that drops to pwuser is a problem", () => {
  // The entrypoint before the fix: it handed /workspace (the shared `default`
  // workspace) to pwuser, so cognia-server and the runners lost write access.
  const before = `#!/bin/sh
chown pwuser:pwuser /workspace /profiles
exec gosu pwuser node /opt/cognia-runtime/src/main.mjs
`
  const problems = checkSharedWorkspaceUid({
    ...GOOD_WORKSPACE_WRITERS,
    entrypoints: { "services/workspace-runtime/entrypoint.sh": before },
  })
  assert.equal(problems.length, 1)
  assert.match(problems[0], /entrypoint\.sh: drops to `pwuser`, not uid 10001/)
})

test("an image stage that runs as root or the base user, or is missing, is a problem", () => {
  const problems = checkSharedWorkspaceUid({
    ...GOOD_WORKSPACE_WRITERS,
    dockerfiles: {
      "deploy/docker/Dockerfile.cognia-server": GOOD_SERVER_DOCKERFILE.replace(
        /USER 10001:10001\n$/,
        ""
      ),
      "deploy/runner/Dockerfile": "FROM debian:bookworm-slim AS selected\nRUN true\n",
    },
  })
  assert.deepEqual(
    problems.map((problem) => problem.split(",")[0]),
    [
      "deploy/docker/Dockerfile.cognia-server: stage `runtime-full` runs as `root`",
      "deploy/runner/Dockerfile: stage `selected` runs as the base image's user",
      "deploy/runner/Dockerfile: no `full` stage",
    ]
  )
})

test("the metadata egress component keeps DNS and in-cluster pods and excludes metadata", () => {
  assert.deepEqual(
    checkEgressDenyMetadata({
      guardrailsText: GOOD_GUARDRAILS,
      componentText: GOOD_EGRESS_COMPONENT,
    }),
    []
  )
})

test("a CIDR-only egress replacement is a problem: ipBlock does not match pods on Cilium", () => {
  // The example `guardrails.yaml` carried before the component: DNS plus one
  // IPv4 ipBlock. On Cilium it blocked cognia-server from every pod and left
  // the IPv6 metadata endpoints open.
  const before =
    egressComponent(`- ports: [{ port: 53, protocol: UDP }, { port: 53, protocol: TCP }]
- to: [{ ipBlock: { cidr: 0.0.0.0/0, except: [169.254.0.0/16] } }]`)
  const problems = checkEgressDenyMetadata({
    guardrailsText: GOOD_GUARDRAILS,
    componentText: before,
  })
  assert.equal(problems.length, 2)
  assert.match(problems[0], /no rule allowing in-cluster pods by selector/)
  assert.match(problems[1], /no `::\/0` ipBlock/)
})

test("a catch-all ipBlock missing a metadata address, or an allow-all rule, is a problem", () => {
  const leaky = egressComponent(GOOD_EGRESS_RULES.replace(', "fd20:ce::254/128"', "") + "\n- {}")
  const problems = checkEgressDenyMetadata({
    guardrailsText: GOOD_GUARDRAILS,
    componentText: leaky,
  })
  assert.deepEqual(
    problems.map((problem) => problem.replace(/^.*?: /, "").split(",")[0]),
    [
      "a rule with neither `to` nor `ports` allows everything again.",
      "the `::/0` ipBlock does not exclude fd20:ce::254/128",
    ]
  )
})

test("the component fails when the base policy it replaces is gone", () => {
  const problems = checkEgressDenyMetadata({
    guardrailsText: GOOD_GUARDRAILS.split("---")[0],
    componentText: GOOD_EGRESS_COMPONENT,
  })
  assert.equal(problems.length, 1)
  assert.match(problems[0], /guardrails\.yaml: no `default-egress` Egress policy/)
})

const quotaFixture = {
  COGNIA_WORKSPACE_ROOTS_DIR: "/workspace-roots",
  COGNIA_PERSON_BRAINS_MAX: "7",
  COGNIA_PERSON_WORKSPACE_MAX_BYTES: "123456789",
  COGNIA_SANDBOX_CPU_MILLIS: "1111",
  COGNIA_SANDBOX_MEMORY_MIB: "2222",
  COGNIA_SANDBOX_MAX_SESSIONS: "3",
  COGNIA_SANDBOX_STORAGE_MIB: "4444",
}

function composeConfig(project, overlays, env, profiles = []) {
  const image = "example.invalid/test@sha256:" + "a".repeat(64)
  return spawnSync(
    "docker",
    [
      "compose",
      "--env-file",
      "/dev/null",
      ...(project ? ["-p", project] : []),
      ...["docker-compose.yml", ...overlays].flatMap((file) => ["-f", file]),
      "--profile",
      "server",
      "--profile",
      "remote-browser",
      ...profiles.flatMap((profile) => ["--profile", profile]),
      ...(overlays.includes("docker-compose.web-headless-e2e.yml")
        ? ["--profile", "web-headless-e2e", "--profile", "collab"]
        : []),
      "config",
      "--format",
      "json",
    ],
    {
      cwd: new URL("../../deploy/compose/", import.meta.url),
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        COMPOSE_DISABLE_ENV_FILE: "1",
        COGNIA_COMPOSE_DIR: "/tmp/compose-render",
        COGNIA_ENVIRONMENT_BASELINE_HOST_FILE: "/tmp/baseline.json",
        COGNIA_PUBLIC_URL: "https://server.invalid",
        COGNIA_CONFIG_REVISION: "42",
        COGNIA_S3_ENDPOINT: "https://s3.invalid",
        COGNIA_S3_BUCKET: "test",
        COGNIA_SECRET_ROOT: "/tmp/secrets",
        SHARE_UPLOAD_SECRET_FILE: "/tmp/secret",
        SHARE_TICKET_KEY_FILE: "/tmp/ticket-key",
        COGNIA_LOGTO_ISSUER: "https://id.invalid",
        COGNIA_LOGTO_AUDIENCE: "https://server.invalid/api",
        COGNIA_COLLAB_URL: "https://collab.invalid",
        COGNIA_COLLAB_ORG_ID: "org_test",
        COGNIA_COLLAB_SERVICE_CREDENTIAL: "fixture",
        COGNIA_HOST_PUBLIC_KEY: "ed25519:fixture",
        COGNIA_DEPLOYMENT_MODE: "multi-tenant",
        SIGNALING_IMAGE: image,
        SHARE_IMAGE: image,
        COGNIA_SERVER_IMAGE: image,
        COGNIA_RUNNER_IMAGE: image,
        COGNIA_WORKSPACE_RUNTIME_IMAGE: image,
        COGNIA_WEB_IMAGE: image,
        COGNIA_DOCKER_PROXY_IMAGE: image,
        ...quotaFixture,
        ...env,
      },
    }
  )
}

const noCompose = spawnSync("docker", ["compose", "version"]).status !== 0
test(
  "the bundled collaboration server receives Host scopes and capacity policy",
  { skip: noCompose },
  () => {
    const env = {
      COLLAB_MULTI_TENANT_HOST_CREDENTIALS: '[{"orgId":"org_a","hostId":"a"}]',
      COLLAB_EXECUTION_LIMITS: '{"org_a":{"maxRuns":2}}',
    }
    const result = composeConfig("audit-a", ["docker-compose.web-headless-e2e.yml"], {
      ...env,
      COGNIA_WEB_ORIGIN: "https://cognia.localhost:9443",
      COGNIA_OIDC_MEMBER_COLLAB_SERVICE_CREDENTIAL: "fixture-member",
      COGNIA_OIDC_OWNER_COLLAB_SERVICE_CREDENTIAL: "fixture-owner",
      COGNIA_CLOUD_COLLAB_SERVICE_CREDENTIAL: "fixture-cloud",
    })
    assert.equal(result.status, 0, result.stderr)
    const { services } = JSON.parse(result.stdout)
    const collab = services["collab-server"]
    for (const [key, value] of Object.entries(env)) assert.equal(collab.environment[key], value)
    assert.equal(collab.environment.COLLAB_LOGTO_ENDPOINT, "http://oidc-fixture:4020")
    assert.equal(collab.environment.COLLAB_LOGTO_M2M_CLIENT_ID, "fixture-collab")
    assert.equal(collab.environment.COLLAB_ALLOWED_ORIGINS, "https://cognia.localhost:9443")
    assert.equal(
      services["oidc-fixture"].environment.ALLOWED_ORIGIN,
      "https://cognia.localhost:9443"
    )
    const issuer = "http://oidc-fixture.localhost:4020/oidc"
    assert.equal(services["oidc-fixture"].environment.ISSUER, issuer)
    assert.ok(services["oidc-fixture"].networks.default.aliases.includes("oidc-fixture.localhost"))
    assert.equal(collab.environment.COLLAB_OIDC_ISSUER, issuer)
    assert.equal(services["cognia-server-cloud"].environment.COGNIA_LOGTO_ISSUER, issuer)
    assert.ok(collab.environment.COLLAB_LOGTO_M2M_CLIENT_SECRET)
    for (const [role, port, scopes] of [
      ["member", 27892, "brain:rpc"],
      ["owner", 27893, "brain:rpc,brain:admin"],
    ]) {
      const host = services[`cognia-server-oidc-${role}`]
      assert.equal(host.depends_on["collab-server"]?.condition, "service_healthy")
      const config = host.environment
      assert.equal(config.COGNIA_DEPLOYMENT_MODE, "multi-tenant")
      assert.equal(config.COGNIA_DEPLOYMENT_ID, `audit-a-${role}`)
      assert.equal(config.COGNIA_HOST_PUBLIC_KEY, `ed25519:web-headless-${role}`)
      assert.equal(config.COGNIA_COLLAB_ORG_ID, `org_e2e-${role}`)
      assert.equal(config.COGNIA_COLLAB_SERVICE_CREDENTIAL, `fixture-${role}`)
      assert.equal(config.COGNIA_COLLAB_URL, "http://collab-server:8080")
      assert.equal(config.COGNIA_ORG_DATA_ENABLED, "true")
      assert.equal(config.COGNIA_EXECUTION, "disabled")
      assert.equal(config.COGNIA_LOGTO_ISSUER, collab.environment.COLLAB_OIDC_ISSUER)
      assert.equal(config.COGNIA_LOGTO_ISSUER, issuer)
      assert.equal(config.COGNIA_LOGTO_WEB_CLIENT_ID, `web-headless-${role}`)
      assert.equal(config.COGNIA_LOGTO_NATIVE_CLIENT_ID, `native-headless-${role}`)
      assert.equal(config.COGNIA_LOGTO_REQUIRED_SCOPES, scopes)
      assert.equal(config.COGNIA_PUBLIC_URL, `https://${role}.cognia.localhost:${port}`)
      assert.equal(config.COGNIA_WEB_ORIGIN, "https://cognia.localhost:9443")
    }
    assert.equal(
      services["cognia-server-cloud"].environment.COGNIA_COLLAB_SERVICE_CREDENTIAL,
      "fixture-cloud"
    )
    for (const [name, published, target] of [
      ["anthropic-fixture", 4010, 4010],
      ["oidc-fixture", 4020, 4020],
      ["cognia-server-secondary", 27891, 27890],
      ["cognia-server-oidc-member", 27892, 27890],
      ["cognia-server-oidc-owner", 27893, 27890],
      ["cognia-server-cloud", 27894, 27890],
    ]) {
      const { ports } = services[name]
      assert.equal(ports?.length, 1, name)
      assert.equal(ports[0].host_ip, "127.0.0.1", name)
      assert.equal(Number(ports[0].published), published, name)
      assert.equal(ports[0].target, target, name)
    }
  }
)

const t2 = "docker-compose.t2.yml"
const runtime = "docker-compose.runtime-environment.yml"
const production = "compose.production.yaml"
const organization = "compose.org-multi-tenant.yaml"

test(
  "Compose isolates physical volumes, deployment labels, proxy scopes and runtime mode",
  { skip: noCompose },
  () => {
    for (const overlays of [
      [],
      [t2],
      [t2, runtime],
      [t2, runtime, production],
      [t2, runtime, organization],
      [t2, runtime, organization, production],
      [t2, "compose.host-updates.yaml"],
    ]) {
      for (const project of ["audit-a", "audit-b"]) {
        const org = overlays.includes(organization)
        const result = composeConfig(
          project,
          overlays,
          org ? { COGNIA_INSTANCE: "audit-a", COGNIA_DEPLOYMENT_MODE: "single-user" } : {}
        )
        assert.equal(result.status, 0, result.stderr)
        const { services, volumes } = JSON.parse(result.stdout)
        const server = services["cognia-server"]
        assert.equal(server.environment.COGNIA_DEPLOYMENT_ID, project)
        for (const [key, value] of Object.entries(quotaFixture)) {
          assert.equal(server.environment[key], value, key)
        }
        for (const volume of Object.values(volumes)) {
          assert.ok(volume.name.startsWith(project + "_"), volume.name)
        }
        if (!overlays.includes(t2)) continue
        const proxy = services["docker-proxy"]
        assert.equal(proxy.environment.COGNIA_DEPLOYMENT_ID, project)
        assert.equal(server.environment.COGNIA_WORKSPACES_VOLUME, volumes.cognia_workspaces.name)
        assert.equal(proxy.environment.COGNIA_WORKSPACES_VOLUME, volumes.cognia_workspaces.name)
        if (org) {
          assert.equal(services["workspace-runtime-default"], undefined)
          assert.equal(
            server.environment.COGNIA_WORKSPACE_RUNTIME_URL_TEMPLATE,
            "http://workspace-runtime-{workspaceId}:27910"
          )
        } else {
          assert.equal(
            services["workspace-runtime-default"].environment.COGNIA_DEPLOYMENT_MODE,
            "multi-tenant"
          )
        }
        const socketUsers = Object.keys(services).filter((name) =>
          services[name].volumes?.some((v) => v.source === "cognia_docker_proxy_socket")
        )
        assert.deepEqual(socketUsers.sort(), ["cognia-server", "docker-proxy"])
        if (org) {
          assert.equal(server.environment.COGNIA_EXECUTION, "disabled")
          const check = services["check-org-deployment"]
          for (const service of [server, proxy]) {
            assert.equal(
              service.depends_on["check-org-deployment"].condition,
              "service_completed_successfully"
            )
          }
          assert.equal(check.volumes, undefined)
          // Compose config escapes dollars again so its output can be read as a Compose file.
          const command = check.command[0].replaceAll("$$", "$")
          const run = (env) => spawnSync("/bin/sh", ["-ec", command], { env }).status
          assert.equal(run(check.environment), project === "audit-a" ? 0 : 1)
          assert.equal(run({ ...check.environment, COGNIA_WORKSPACE_ROOTS_DIR: "/workspaces" }), 1)
        }
        if (services["host-updates"]) {
          assert.equal(services["host-updates"].environment.COGNIA_HOST_UPDATES_PROJECT, project)
          assert.equal(
            services["host-updates-docker"].environment.COGNIA_DOCKER_PROXY_COMPOSE_PROJECT,
            project
          )
        }
      }
    }
  }
)

test(
  "Compose rejects missing org identity and preserves explicitly empty quotas for startup rejection",
  { skip: noCompose },
  () => {
    for (const key of [
      "COGNIA_INSTANCE",
      "COGNIA_HOST_PUBLIC_KEY",
      "COGNIA_WORKSPACE_ROOTS_DIR",
      "COGNIA_COLLAB_ORG_ID",
      "COGNIA_COLLAB_SERVICE_CREDENTIAL",
    ]) {
      const result = composeConfig("audit", [t2, organization], {
        COGNIA_INSTANCE: "audit",
        [key]: "",
      })
      assert.notEqual(result.status, 0, key)
      assert.match(result.stderr, new RegExp(key))
    }
    const rendered = composeConfig(null, [t2, runtime, organization, production], {
      COGNIA_INSTANCE: "example",
      COGNIA_PERSON_BRAINS_MAX: "",
    })
    assert.equal(rendered.status, 0, rendered.stderr)
    const server = JSON.parse(rendered.stdout).services["cognia-server"]
    assert.equal(server.environment.COGNIA_PERSON_BRAINS_MAX, "")
    assert.equal(server.environment.COGNIA_DEPLOYMENT_ID, "example")
  }
)

test(
  "Kustomize isolates runner resources from the unprivileged control plane",
  { skip: spawnSync("kubectl", ["version", "--client"]).status !== 0 },
  () => {
    for (const runners of [false, true]) {
      const dir = "deploy/k8s/tenant-template" + (runners ? "/runners" : "")
      const result = spawnSync("kubectl", ["kustomize", dir], { encoding: "utf8" })
      assert.equal(result.status, 0, result.stderr)
      const resources = parseAllDocuments(result.stdout).map((doc) => doc.toJSON())
      const all = (kind) => resources.filter((r) => r.kind === kind)
      const one = (kind, name) => {
        const matches = all(kind).filter((r) => !name || r.metadata.name === name)
        assert.equal(matches.length, 1, kind + " " + name)
        return matches[0]
      }
      const server = one("StatefulSet", "cognia-server")
      const control = server.metadata.namespace
      const spec = server.spec.template.spec
      const config = one("ConfigMap", "cognia-config").data
      assert.equal(config.deploymentMode, "multi-tenant")
      assert.equal(config.execution, "disabled")
      assert.equal(spec.automountServiceAccountToken, false)
      assert.equal(one("ServiceAccount", "cognia-server").automountServiceAccountToken, false)
      assert.equal(all("Namespace").length, runners ? 2 : 1)
      assert.ok(all("Namespace").some((ns) => ns.metadata.name === control))
      assert.equal(all("Role").length, Number(runners))
      assert.equal(all("RoleBinding").length, Number(runners))
      for (const policy of all("NetworkPolicy")) {
        assert.doesNotMatch(JSON.stringify(policy), /0\.0\.0\.0\/0|::\/0|"namespaceSelector":\{\}/)
        for (const rule of policy.spec.egress ?? []) assert.ok(rule.to?.length)
      }
      if (!runners) continue
      assert.equal(config.execBackend, undefined)
      const env = Object.fromEntries(spec.containers[0].env.map((item) => [item.name, item.value]))
      assert.equal(env.COGNIA_ORG_WORKSPACE_EXECUTION_ENABLED, "false")
      const requests = spec.volumes.find((v) => v.name === "provisioning-requests")
      assert.equal(requests.emptyDir.sizeLimit, "4Mi")
      assert.equal(
        spec.containers[0].volumeMounts.find((v) => v.name === requests.name).mountPath,
        env.COGNIA_KUBE_PROVISIONING_REQUESTS_DIR
      )
      const exec = config.runnerNamespace
      assert.notEqual(exec, control)
      assert.equal(
        one("Namespace", exec).metadata.labels["pod-security.kubernetes.io/enforce"],
        "restricted"
      )
      for (const item of [
        one("Role"),
        one("RoleBinding"),
        one("PersistentVolumeClaim", config.workspacesPvc),
        one("ResourceQuota", "exec-namespace-quota"),
        one("NetworkPolicy", "exec-default-deny-all"),
      ]) {
        assert.equal(item.metadata.namespace, exec)
      }
      assert.deepEqual(one("RoleBinding").subjects, [
        { kind: "ServiceAccount", name: "cognia-server", namespace: control },
      ])
      assert.deepEqual(
        one("Role").rules.flatMap((rule) => rule.resources),
        ["pods", "pods/attach"]
      )
      assert.equal(all("NetworkPolicy").filter((p) => p.metadata.namespace === exec).length, 1)
      const binding = one("ValidatingAdmissionPolicyBinding")
      assert.equal(binding.spec.policyName, one("ValidatingAdmissionPolicy").metadata.name)
      assert.equal(
        binding.spec.matchResources.namespaceSelector.matchLabels["kubernetes.io/metadata.name"],
        exec
      )
      assert.equal(
        spec.volumes.some((v) => v.persistentVolumeClaim?.claimName === config.workspacesPvc),
        false
      )
      assert.equal(
        spec.containers[0].env.some((e) => e.name === "COGNIA_RUNNER_NODE_NAME"),
        false
      )
    }
  }
)

test(
  "organization runtime overlays provision separate credentials, networks and writable volumes",
  { skip: noCompose },
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "member-compose-"))
    try {
      const partitions = [
        ["alice", "1"],
        ["bob", "1"],
        ["alice", "2"],
      ]
      const helper = fileURLToPath(
        new URL("../../deploy/compose/member-runtime.mjs", import.meta.url)
      )
      const create = (name, member, generation) =>
        spawnSync(
          process.execPath,
          [helper, path.join(dir, name), "org_test", member, "project", generation],
          { encoding: "utf8" }
        )
      const overlays = partitions.map(([member, generation], i) => {
        const result = create(String(i), member, generation)
        assert.equal(result.status, 0, result.stderr)
        return result.stdout.trim()
      })
      assert.notEqual(create("bad", "..", "1").status, 0)
      assert.notEqual(create("0", "alice", "1").status, 0)
      const rendered = composeConfig("audit", [t2, runtime, organization, ...overlays], {
        COGNIA_INSTANCE: "audit",
        COGNIA_WORKSPACE_RUNTIME_MAX_INODES: "12345",
      })
      assert.equal(rendered.status, 0, rendered.stderr)
      const { services, secrets, volumes } = JSON.parse(rendered.stdout)
      const host = services["cognia-server"]
      assert.equal(services["workspace-runtime-default"], undefined)
      assert.equal(host.environment.COGNIA_WORKSPACE_RUNTIME_SECRET_DIR, "/run/secrets")
      const tokens = new Set()
      for (const [i, [member, generation]] of partitions.entries()) {
        const { partitionKey: key } = resolveMemberRuntimePartition({
          baseDir: "/workspace",
          orgId: "org_test",
          memberId: member,
          workspaceId: "project",
          sessionGeneration: Number(generation),
        })
        const service = services["workspace-runtime-" + key]
        const env = service.environment
        assert.equal(env.COGNIA_DEPLOYMENT_MODE, "multi-tenant")
        assert.equal(env.COGNIA_COLLAB_ORG_ID, "org_test")
        assert.equal(env.COGNIA_MEMBER_ID, member)
        assert.equal(env.COGNIA_WORKSPACE_ID, "project")
        assert.equal(env.COGNIA_MEMBER_GENERATION, generation)
        assert.equal(env.COGNIA_WORKSPACE_PARTITIONS_DIR, "/workspace")
        assert.equal(
          env.COGNIA_PERSON_WORKSPACE_MAX_BYTES,
          quotaFixture.COGNIA_PERSON_WORKSPACE_MAX_BYTES
        )
        assert.equal(env.COGNIA_WORKSPACE_RUNTIME_MAX_INODES, "12345")
        assert.equal(service.user, "10001:10001")
        assert.deepEqual(Object.keys(service.networks), [key])
        assert.ok(Object.hasOwn(host.networks, key))
        const output = path.join(dir, String(i))
        assert.equal(service.volumes.length, 1)
        const [mount] = service.volumes
        assert.equal(mount.type, "bind")
        assert.equal(mount.source, path.join(output, "disk"))
        assert.equal(mount.target, "/workspace")
        assert.equal(mount.bind.propagation, "rprivate")
        assert.ok(!mount.bind.create_host_path)
        assert.equal(volumes[key], undefined)
        assert.equal(readFileSync(path.join(output, "disk-owner"), "utf8"), key + "\n")
        assert.equal(service.logging.driver, "local")
        assert.deepEqual(service.logging.options, { "max-size": "10m", "max-file": "3" })
        assert.equal(service.tmpfs.length, 2)
        for (const tmpfs of service.tmpfs) {
          assert.match(tmpfs, /size=64m/)
          assert.match(tmpfs, /nr_inodes=4096/)
        }
        assert.ok(host.secrets.some((e) => e.source === key && e.target === key))
        const token = readFileSync(secrets[key].file, "utf8")
        assert.ok(token.length >= 32 && token === env.COGNIA_WORKSPACE_RUNTIME_SECRET)
        const server = createRuntimeServer({
          secret: token,
          partitionKey: key,
          browserService: { async closeAll() {} },
        })
        const { port } = await server.listen(0, "127.0.0.1")
        try {
          const probe = service.healthcheck.test[3].replace(":27910/", ":" + port + "/")
          const check = (script) =>
            promisify(execFile)(process.execPath, ["-e", script], { env, timeout: 5000 })
          await check(probe)
          await assert.rejects(check(probe.replace(key, key + "1")), { code: 1 })
        } finally {
          await server.close()
        }
        tokens.add(token)
      }
      assert.equal(tokens.size, partitions.length)
    } finally {
      rmSync(dir, { force: true, recursive: true })
    }
  }
)

test("a draining workspace runtime is not ready, and its liveness probe leaves it alone", async () => {
  const template = readFileSync(
    new URL("../../deploy/k8s/workspace-runtime-template.yaml", import.meta.url),
    "utf8"
  )
  const pod = parseAllDocuments(template)
    .map((document) => document.toJS())
    .find((item) => item?.kind === "StatefulSet").spec.template.spec
  const [{ readinessProbe, livenessProbe }] = pod.containers
  const secret = "s".repeat(40)
  let finish
  const held = new Promise((resolve) => {
    finish = resolve
  })
  const server = createRuntimeServer({ secret, browserService: { closeAll: () => held } })
  const { port } = await server.listen(0, "127.0.0.1")
  const probe = (definition, token = secret) => {
    const [command, flag, script] = definition.exec.command
    assert.deepEqual([command, flag], ["node", "-e"])
    return promisify(execFile)(process.execPath, ["-e", script.replace(":27910/", `:${port}/`)], {
      env: { COGNIA_WORKSPACE_RUNTIME_SECRET: token },
      timeout: 5000,
    })
  }
  try {
    await probe(readinessProbe)
    await probe(livenessProbe)
    await assert.rejects(probe(livenessProbe, "wrong"), { code: 1 })
    const closing = server.close()
    await assert.rejects(probe(readinessProbe), { code: 1 })
    await probe(livenessProbe)
    finish()
    await closing
    await assert.rejects(probe(livenessProbe), { code: 1 })
  } finally {
    finish()
    await server.close()
  }
})

test(
  "production and control-only person workers require an existing cgroup delegation",
  { skip: noCompose },
  () => {
    for (const [name, overlays] of [
      ["cognia-server", [t2, runtime, organization, "compose.person-brains.yaml"]],
      [
        "cognia-server-cloud",
        ["docker-compose.web-headless-e2e.yml", "compose.person-brains.e2e.yaml"],
      ],
    ]) {
      const env = { COGNIA_INSTANCE: "audit" }
      const missing = composeConfig("audit", overlays, env)
      assert.notEqual(missing.status, 0)
      assert.match(missing.stderr, /COGNIA_PERSON_CGROUP_HOST_DIR/)
      const delegation = "/sys/fs/cgroup/delegated/workers"
      const result = composeConfig("audit", overlays, {
        ...env,
        COGNIA_PERSON_CGROUP_HOST_DIR: delegation,
      })
      assert.equal(result.status, 0, result.stderr)
      const host = JSON.parse(result.stdout).services[name]
      assert.equal(host.environment.COGNIA_EXECUTION, "disabled")
      const mount = host.volumes.find(
        (v) => v.target === host.environment.COGNIA_PERSON_CGROUP_ROOT
      )
      assert.equal(mount.source, delegation)
      assert.equal(mount.bind.create_host_path, false)
    }
  }
)

test("cognia-server gets the time its shutdown takes, from the base file only", () => {
  const inputs = loadRepoInputs()
  const good = {
    composeOverlays: inputs.composeOverlays,
    baseText: inputs.composeFiles[COMPOSE_BASE],
    k8sText: inputs.k8sServer,
  }
  assert.deepEqual(checkServerStopGrace(good), [])

  const short = checkServerStopGrace({
    ...good,
    baseText: "services:\n  cognia-server:\n    stop_grace_period: 120s\n",
    k8sText: good.k8sText.replace(/terminationGracePeriodSeconds: 300/, ""),
  })
  assert.equal(short.length, 2)
  assert.match(short[0], /is 120s, not 300s/)
  assert.match(short[1], /is unset, not 300/)

  const overlaid = checkServerStopGrace({
    ...good,
    composeOverlays: {
      "x.yaml": "services:\n  caddy: !reset null\n  cognia-server:\n    stop_grace_period: 60s\n",
    },
  })
  assert.equal(overlaid.length, 1)
  assert.match(overlaid[0], /sets its own/)
})

test("the Web edge forwards share calls and serves a readable public viewer (S10)", () => {
  const caddy = readFileSync("deploy/compose/Caddyfile", "utf8")
  assert.match(
    caddy,
    /@share path \/v1\/share \/v1\/share\/\* \/v1\/share-capabilities \/v1\/orgs\/\*\/shares \/v1\/orgs\/\*\/shares\/\*/
  )
  assert.match(caddy, /handle @share \{\s+reverse_proxy share:8787/)
  assert.match(caddy, /header \/share\/view Access-Control-Allow-Origin "\*"/)
  const web = readFileSync("deploy/compose/Dockerfile.web", "utf8")
  assert.match(web, /ARG NEXT_PUBLIC_SHARE_URL=/)
  assert.match(web, /NEXT_PUBLIC_SHARE_URL=\$\{NEXT_PUBLIC_SHARE_URL\}/)
})

test(
  "an existing TLS certificate keeps the same share routes and reader (S10)",
  { skip: noCompose },
  () => {
    const result = composeConfig(
      "audit-share",
      ["compose.tls-existing.yaml"],
      {
        COGNIA_DOMAIN: "links.example",
        COGNIA_TLS_CERT_FILE: "/tmp/example-cert",
        COGNIA_TLS_KEY_FILE: "/tmp/example-key",
      },
      ["tls"]
    )
    assert.equal(result.status, 0, result.stderr)
    const { caddy } = JSON.parse(result.stdout).services
    assert.equal(caddy.build.args.NEXT_PUBLIC_SHARE_URL, "https://links.example")
    assert.ok(!caddy.volumes.some(({ target }) => target === "/etc/caddy/Caddyfile"))
    const routes = readFileSync("deploy/compose/Caddyfile", "utf8")
    assert.ok(routes.includes("{$COGNIA_TLS_DIRECTIVE}"))
    assert.equal(
      caddy.environment.COGNIA_TLS_DIRECTIVE,
      "tls /run/secrets/tls_certificate /run/secrets/tls_private_key"
    )
    for (const name of ["tls_certificate", "tls_private_key"])
      assert.ok(caddy.secrets.some(({ source }) => source === name))
  }
)

test(
  "production Compose binds a stable ticket key, separate health and volume budgets (S10, S35, S36, S38)",
  { skip: noCompose },
  () => {
    for (const url of [undefined, "https://links.example:8443"]) {
      const result = composeConfig(
        "audit-share",
        [t2, runtime, production],
        {
          COGNIA_DOMAIN: "team.example",
          NEXT_PUBLIC_SHARE_URL: url,
          SHARE_TICKET_KEY: "ignored",
          SHARE_MAX_ORG_STORAGE_BYTES: "1234567",
        },
        ["tls"]
      )
      assert.equal(result.status, 0, result.stderr)
      const { services, secrets } = JSON.parse(result.stdout)
      assert.equal(services.share.environment.SHARE_TICKET_KEY, "")
      assert.equal(
        services.share.environment.SHARE_TICKET_KEY_FILE,
        "/run/secrets/share_ticket_key"
      )
      assert.equal(secrets.share_ticket_key.file, "/tmp/ticket-key")
      assert.ok(services.share.secrets.some((binding) => binding.source === "share_ticket_key"))
      assert.equal(services.share.environment.SHARE_STORAGE_RESERVE_BYTES, "268435456")
      assert.equal(services.share.environment.SHARE_MAX_STORAGE_BYTES, "3221225472")
      assert.equal(services.share.environment.SHARE_MAX_ORG_STORAGE_BYTES, "1234567")
      assert.equal(services.share.healthcheck.test.at(-1), "http://localhost:8787/readyz")
      assert.equal(services.caddy.build.args.NEXT_PUBLIC_SHARE_URL, url ?? "https://team.example")
      assert.equal(services.caddy.depends_on.share.condition, "service_healthy")
    }
    const invalid = composeConfig("audit-share", [t2, runtime, production], {
      SHARE_TICKET_KEY_FILE: "",
    })
    assert.notEqual(invalid.status, 0)
    assert.match(invalid.stderr, /SHARE_TICKET_KEY_FILE/)
  }
)

test(
  "share readiness, restart ticket secret and storage headroom survive the kind overlay (S35, S36, S38)",
  { skip: spawnSync("kubectl", ["version", "--client"]).status !== 0 },
  () => {
    const result = spawnSync("kubectl", ["kustomize", "deploy/k8s/overlays/kind"], {
      encoding: "utf8",
    })
    assert.equal(result.status, 0, result.stderr)
    const docs = parseAllDocuments(result.stdout).map((doc) => doc.toJSON())
    const spec = docs.find(
      (doc) => doc.kind === "StatefulSet" && doc.metadata.name === "share"
    ).spec
    const container = spec.template.spec.containers.find((c) => c.name === "share")
    const variables = new Map(container.env.map((v) => [v.name, v]))
    assert.equal(container.readinessProbe.httpGet.path, "/readyz")
    assert.equal(container.livenessProbe.httpGet.path, "/healthz")
    assert.equal(spec.volumeClaimTemplates[0].spec.resources.requests.storage, "4Gi")
    assert.equal(variables.get("SHARE_STORAGE_RESERVE_BYTES").value, "268435456")
    assert.equal(variables.get("SHARE_MAX_STORAGE_BYTES").value, "3221225472")
    const ticket = variables.get("SHARE_TICKET_KEY").valueFrom.secretKeyRef
    assert.equal(ticket.key, "SHARE_TICKET_KEY")
    const secret = docs.find((d) => d.kind === "Secret" && d.metadata.name === ticket.name)
    assert.match(Buffer.from(secret.data[ticket.key], "base64").toString(), /^[a-f0-9]{64}$/)
    assert.equal(variables.get("SHARE_GRANT_KEY").valueFrom.secretKeyRef.optional, true)
  }
)
