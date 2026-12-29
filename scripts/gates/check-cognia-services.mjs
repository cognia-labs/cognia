#!/usr/bin/env node
/**
 * The app consumes cognia-labs/cognia-services at ONE pinned revision
 * (`integrations/cognia-services.json`): the `cognia-signaling-core` Cargo
 * dependency and the `@cognia/sync-protocol` / `@cognia/status-contract`
 * packages. This check keeps every spelling of that revision equal and, given
 * a checkout of the pinned revision, verifies the contract copies the app
 * keeps beside its own code. `pin-cognia-services.mjs` moves the pin.
 *
 *   node scripts/gates/check-cognia-services.mjs
 *       pin consistency only (Cargo.toml, package.json, cli/package.json and
 *       both lockfiles)
 *   node scripts/gates/check-cognia-services.mjs --services-root <dir>
 *       also: the checkout is the pinned revision, every vendored contract
 *       copy matches it, and its sync service serves every route the account
 *       sync client calls
 *   node scripts/gates/check-cognia-services.mjs --fetch [<dir>]
 *       clone the pinned revision into <dir> (default .cache/cognia-services)
 *       for local runs of the checks and suites that read service sources
 */

import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parse as parseToml } from "smol-toml"
import { parse as parseYaml } from "yaml"

export const PIN_FILE = "integrations/cognia-services.json"
export const SERVICES_REPOSITORY = "cognia-labs/cognia-services"
export const DEFAULT_SERVICES_ROOT = ".cache/cognia-services"

const GIT_URL = `https://github.com/${SERVICES_REPOSITORY}`

/** Contract files the app keeps a byte-identical copy of: [app path, services path]. */
export const VENDORED_COPIES = [
  [
    "crates/cognia-tenant-auth/fixtures/grant-wire-vector.json",
    "services/share-server/fixtures/grant-wire-vector.json",
  ],
  ["protocol/cognia-services/diagnostic-openapi.yaml", "services/diagnostic-server/openapi.yaml"],
  ["protocol/cognia-services/share-constants.json", "services/share-server/share-constants.json"],
]

/** JSON fixtures whose `vectors` both sides must list identically: [app path, services path]. */
export const SHARED_VECTORS = [
  [
    "lib/plugin/character-pack/__fixtures__/jcs-vectors.json",
    "packages/sync-protocol/fixtures/jcs-vectors.json",
  ],
]

/** Every package the app installs from the services repository, by manifest. */
export const PACKAGE_REFERENCES = {
  "package.json": ["@cognia/status-contract", "@cognia/sync-protocol"],
  "cli/package.json": ["@cognia/sync-protocol"],
}

/** The lockfile importer of each manifest. */
const IMPORTERS = { "package.json": ".", "cli/package.json": "cli" }

const PACKAGE_DIRECTORIES = {
  "@cognia/status-contract": "/packages/status-contract",
  "@cognia/sync-protocol": "/packages/sync-protocol",
}

/** The account sync client, and the route table of the service it talks to. */
export const SYNC_CLIENT = "lib/account-sync/sync-api.ts"
export const SYNC_ROUTES = "services/sync-server/src/routes.ts"

/** `METHOD /path`, with every parameter as `:` and without a query string. */
const routeKey = (method, path) =>
  `${method} ${path
    .replace(/\/\$\{[^}]*\}/g, "/:")
    .replace(/[?$].*$/s, "")
    .replace(/:[a-z]+/gi, ":")}`

/** Every route the client calls. Throws on a call it cannot read. */
export function clientSyncRoutes(source) {
  const routes = new Set()
  for (const [call, first] of source.matchAll(
    /this\.(?:send|exchange)(?:<[^(]*>)?\(\s*("[A-Z]+",\s*["`][^"`]+["`]|[^\s,]+)/g
  )) {
    if (first === "method") continue
    const literal = /^"([A-Z]+)",\s*["`]([^"`]+)["`]$/.exec(first)
    if (!literal) throw new Error(`${SYNC_CLIENT}: cannot read the route of ${call}`)
    routes.add(routeKey(literal[1], literal[2]))
  }
  return routes
}

/** Every route the service's table lists. */
export function serviceSyncRoutes(source) {
  return new Set(
    [...source.matchAll(/method: "([A-Z]+)", path: "([^"]+)"/g)].map(([, method, path]) =>
      routeKey(method, path)
    )
  )
}

/** Routes the client calls and the service lacks. */
export function syncRouteProblems(clientSource, serviceSource) {
  const called = clientSyncRoutes(clientSource)
  const served = serviceSyncRoutes(serviceSource)
  const problems = []
  if (called.size === 0) problems.push(`${SYNC_CLIENT} calls no route this check can read`)
  if (served.size === 0) problems.push(`${SYNC_ROUTES} lists no route this check can read`)
  for (const route of called)
    if (!served.has(route))
      problems.push(
        `${SYNC_CLIENT} calls ${route}, which ${SYNC_ROUTES} does not serve at the pinned revision`
      )
  return problems
}

export async function readPin(root) {
  const pin = JSON.parse(await readFile(resolve(root, PIN_FILE), "utf8"))
  if (pin.repository !== SERVICES_REPOSITORY || !/^[a-f0-9]{40}$/.test(pin.revision ?? ""))
    throw new Error(`${PIN_FILE} must name ${SERVICES_REPOSITORY} and a 40-hex revision`)
  return pin
}

/** Returns the human-readable list of problems; empty when every spelling agrees. */
export async function pinProblems(root) {
  const { revision } = await readPin(root)
  const problems = []

  const cargo = await readFile(resolve(root, "Cargo.toml"), "utf8")
  const dependency = /^cognia-signaling-core\s*=\s*\{([^}]*)\}/m.exec(cargo)?.[1] ?? ""
  if (!dependency.includes(`git = "${GIT_URL}"`) || !dependency.includes(`rev = "${revision}"`))
    problems.push(
      `Cargo.toml [workspace.dependencies] cognia-signaling-core must be { git = "${GIT_URL}", rev = "${revision}" }`
    )

  for (const [manifest, names] of Object.entries(PACKAGE_REFERENCES)) {
    const pkg = JSON.parse(await readFile(resolve(root, manifest), "utf8"))
    const declared = { ...pkg.dependencies, ...pkg.devDependencies }
    for (const name of names) {
      const expected = `git+${GIT_URL}.git#${revision}&path:${PACKAGE_DIRECTORIES[name]}`
      if (declared[name] !== expected)
        problems.push(
          `${manifest} ${name} must be "${expected}", found ${JSON.stringify(declared[name])}`
        )
    }
  }

  // A lock left behind by a pin bump installs the old contract silently.
  const [cargoLock, pnpmLock] = await Promise.all([
    readFile(resolve(root, "Cargo.lock"), "utf8").then(parseToml),
    readFile(resolve(root, "pnpm-lock.yaml"), "utf8").then(parseYaml),
  ])
  problems.push(...cargoLockProblems(cargoLock, revision), ...pnpmLockProblems(pnpmLock, revision))
  return problems
}

/** Crates `Cargo.lock` resolves from the services repository at another revision. */
export function cargoLockProblems(lock, revision) {
  const expected = `git+${GIT_URL}?rev=${revision}#${revision}`
  const crates = (lock.package ?? []).filter(
    ({ name, source }) =>
      name === "cognia-signaling-core" || source?.includes(`/${SERVICES_REPOSITORY}`)
  )
  if (crates.length === 0) return [`Cargo.lock does not resolve ${SERVICES_REPOSITORY}`]
  return crates
    .filter(({ source }) => source !== expected)
    .map(({ name, source }) => `Cargo.lock resolves ${name} from ${source}, not ${expected}`)
}

/** Packages `pnpm-lock.yaml` resolves from the services repository at another revision. */
export function pnpmLockProblems(lock, revision) {
  const problems = []
  const tarball = `https://codeload.github.com/${SERVICES_REPOSITORY}/tar.gz/${revision}`
  for (const [manifest, names] of Object.entries(PACKAGE_REFERENCES)) {
    const importer = lock.importers?.[IMPORTERS[manifest]]
    const resolved = { ...importer?.dependencies, ...importer?.devDependencies }
    for (const name of names) {
      const expected = `${tarball}#path:${PACKAGE_DIRECTORIES[name]}`
      if (resolved[name]?.version !== expected)
        problems.push(
          `pnpm-lock.yaml resolves ${name} of ${manifest} to ${resolved[name]?.version ?? "nothing"}, not ${expected}`
        )
    }
  }
  for (const [id, { resolution }] of Object.entries(lock.packages ?? {})) {
    if (!id.includes(`/${SERVICES_REPOSITORY}/`)) continue
    if (resolution?.tarball !== tarball)
      problems.push(`pnpm-lock.yaml installs ${id} from ${resolution?.tarball}, not ${tarball}`)
    else if (!resolution.integrity)
      problems.push(
        `pnpm-lock.yaml has no integrity for ${id}, so an install cannot verify it; rerun pnpm cognia-services:pin`
      )
  }
  return problems
}

function servicesHead(servicesRoot) {
  return execFileSync("git", ["-C", servicesRoot, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim()
}

/** Returns the list of contract drifts between the app and a pinned checkout. */
export async function contractProblems(root, servicesRoot, head = servicesHead) {
  const { revision } = await readPin(root)
  const problems = []
  const checkedOut = head(servicesRoot)
  if (checkedOut !== revision)
    problems.push(`${servicesRoot} is at ${checkedOut}, not the pinned ${revision}`)

  for (const [appPath, servicesPath] of VENDORED_COPIES) {
    const [ours, theirs] = await Promise.all([
      readFile(resolve(root, appPath)),
      readFile(resolve(servicesRoot, servicesPath)),
    ])
    if (!ours.equals(theirs))
      problems.push(
        `${appPath} differs from ${servicesPath} at the pinned revision; change the contract in cognia-services first, then copy it here with the pin bump`
      )
  }

  for (const [appPath, servicesPath] of SHARED_VECTORS) {
    const [ours, theirs] = await Promise.all([
      readFile(resolve(root, appPath), "utf8").then(JSON.parse),
      readFile(resolve(servicesRoot, servicesPath), "utf8").then(JSON.parse),
    ])
    if (JSON.stringify(ours.vectors) !== JSON.stringify(theirs.vectors))
      problems.push(`${appPath} and ${servicesPath} list different vectors`)
  }

  const [client, service] = await Promise.all([
    readFile(resolve(root, SYNC_CLIENT), "utf8"),
    readFile(resolve(servicesRoot, SYNC_ROUTES), "utf8"),
  ])
  problems.push(...syncRouteProblems(client, service))
  return problems
}

/**
 * Check out `revision` of `url` (cognia-services by default) into `directory`
 * with a shallow fetch, reusing an earlier checkout there.
 */
export function fetchPinned(revision, directory, url = `${GIT_URL}.git`) {
  mkdirSync(directory, { recursive: true })
  if (!existsSync(resolve(directory, ".git"))) {
    execFileSync("git", ["init", "--quiet", directory])
    execFileSync("git", ["-C", directory, "remote", "add", "origin", url])
  } else execFileSync("git", ["-C", directory, "remote", "set-url", "origin", url])
  execFileSync("git", ["-C", directory, "fetch", "--quiet", "--depth=1", "origin", revision], {
    stdio: "inherit",
  })
  execFileSync("git", ["-C", directory, "checkout", "--quiet", "--detach", revision], {
    stdio: "inherit",
  })
}

function argValue(argv, flag) {
  const index = argv.indexOf(flag)
  if (index === -1) return undefined
  const value = argv[index + 1]
  return value && !value.startsWith("--") ? value : null
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.cwd()
  const argv = process.argv.slice(2)
  if (argv.includes("--fetch")) {
    const directory = resolve(root, argValue(argv, "--fetch") ?? DEFAULT_SERVICES_ROOT)
    const { revision } = await readPin(root)
    fetchPinned(revision, directory)
    console.log(`${SERVICES_REPOSITORY}@${revision} checked out at ${directory}`)
    process.exit(0)
  }
  const problems = await pinProblems(root)
  const servicesRoot = argValue(argv, "--services-root")
  if (servicesRoot === null) problems.push("--services-root needs a directory")
  else if (servicesRoot)
    problems.push(...(await contractProblems(root, resolve(root, servicesRoot))))
  if (problems.length) {
    for (const problem of problems) console.error(`✗ ${problem}`)
    process.exit(1)
  }
  console.log(
    servicesRoot
      ? `cognia-services pin and ${VENDORED_COPIES.length + SHARED_VECTORS.length} contract copies verified, and every sync route is served`
      : "cognia-services pin is consistent"
  )
}
