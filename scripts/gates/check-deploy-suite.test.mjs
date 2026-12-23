import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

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
      COGNIA_DEPLOYMENT_ID: \${COGNIA_INSTANCE:-cognia}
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
      COGNIA_WORKSPACES_VOLUME: \${COGNIA_INSTANCE:-cognia}_workspaces
  workspace-runtime-default:
    image: \${COGNIA_WORKSPACE_RUNTIME_IMAGE:-ghcr.io/owner/cognia-workspace-runtime:latest}
volumes:
  cognia_workspaces:
    name: \${COGNIA_INSTANCE:-cognia}_workspaces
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

test("instance scoping requires the project, the deployment label and the T2 volume to derive from COGNIA_INSTANCE", () => {
  const fixedProject = GOOD_BASE.replace("name: ${COGNIA_INSTANCE:-cognia}", "name: cognia")
  assert.equal(checkInstanceScoping({ baseText: fixedProject, t2Text: GOOD_T2 }).length, 1)

  const noDeployment = GOOD_BASE.replace(
    "COGNIA_DEPLOYMENT_ID: ${COGNIA_INSTANCE:-cognia}",
    "COGNIA_DEPLOYMENT_ID: cognia"
  )
  const problems = checkInstanceScoping({ baseText: noDeployment, t2Text: GOOD_T2 })
  assert.equal(problems.length, 1)
  assert.match(problems[0], /COGNIA_DEPLOYMENT_ID/)

  const fixedVolume = GOOD_T2.replace(
    "name: ${COGNIA_INSTANCE:-cognia}_workspaces",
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
    /^cross-env NODE_OPTIONS=--max-old-space-size=16384 node scripts\/build\/with-plugin-artifacts\.mjs -- next build --webpack$/
  )
  const config = readFileSync(new URL("../../next.config.ts", import.meta.url), "utf8")
  assert.match(
    config,
    /process\.env\.CI === "true" \? \{ cpus: 1, staticGenerationMaxConcurrency: 1 \}/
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
