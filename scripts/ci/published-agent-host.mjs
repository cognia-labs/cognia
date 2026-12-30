/**
 * Compare this checkout's RPC contract with the Host packages the SDK names.
 *
 * `@cognia/agent` is released apart from its Host packages and names one exact
 * Host version (ADR-0284). A contract that changed while the Host version stayed
 * would give every new SDK user a Host that speaks the old one. So an SDK is
 * published only when each Host it names is on npm and records the contract the
 * SDK was built from.
 */
import { execFile } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

import { rpcContractDigest } from "../build/lib/rpc-contract.mjs"
import { INTEGRITY_MANIFEST } from "../build/verify-agent-host-package.mjs"

const HOST_PREFIX = "@cognia/agent-host-"

const run = promisify(execFile)
/** npm is a script on Windows, which only a shell starts. */
const npm = (args) => run("npm", args, { shell: process.platform === "win32" })

/** The Host packages `@cognia/agent` names, as `[name, exact version]`. */
export function namedHosts(root) {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(root, "packages/agent/package.json"), "utf8")
  )
  return Object.entries(manifest.optionalDependencies ?? {}).filter(([name]) =>
    name.startsWith(HOST_PREFIX)
  )
}

/**
 * Whether npm has this exact version. Only npm's own "not found" means no: a
 * network or registry failure is an error, never an absent package.
 *
 * @param {string} name
 * @param {string} version
 * @returns {Promise<boolean>}
 */
export async function isPublished(name, version) {
  try {
    const found = await npm(["view", `${name}@${version}`, "version", "--json", "--prefer-online"])
    return found.stdout.trim() !== ""
  } catch (cause) {
    if (npmErrorCode(cause.stdout) === "E404") return false
    throw new Error(`npm could not say whether ${name}@${version} is published`, { cause })
  }
}

/** The code in npm's JSON error, or undefined when npm printed something else. */
function npmErrorCode(stdout) {
  try {
    return JSON.parse(stdout).error?.code
  } catch {
    return undefined
  }
}

/** Refuse a Host whose recorded contract is not this checkout's. */
export function assertSameContract(name, version, integrity, contract) {
  if (integrity.rpcContract === contract) return
  throw new Error(
    `${name}@${version} is already published with another RPC contract ` +
      `(${integrity.rpcContract ?? "none recorded"}, this checkout has ${contract}). ` +
      "The contract changed, so the Host needs a new version: add a changeset for the " +
      `${HOST_PREFIX}* packages.`
  )
}

async function publishedIntegrity(name, version) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "published-agent-host-"))
  try {
    await npm(["pack", `${name}@${version}`, "--silent", "--pack-destination", directory])
    const [tarball] = fs.readdirSync(directory)
    const integrity = await run("tar", [
      "-xzOf",
      path.join(directory, tarball),
      `package/${INTEGRITY_MANIFEST}`,
    ])
    return JSON.parse(integrity.stdout)
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

/**
 * Wait until npm serves a version this run has just published.
 *
 * @param {string} name
 * @param {string} version
 * @param {{ attempts?: number, delayMs?: number }} [options]
 */
export async function waitUntilPublished(name, version, { attempts = 10, delayMs = 30_000 } = {}) {
  for (let attempt = 1; !(await isPublished(name, version)); attempt += 1) {
    if (attempt >= attempts) {
      throw new Error(
        `@cognia/agent names ${name}@${version}, which is not on npm; publish the Host packages first`
      )
    }
    await sleep(delayMs)
  }
}

/**
 * @param {string} root repository root
 * @param {{ attempts?: number, delayMs?: number, log?: (line: string) => void }} [options]
 */
export async function checkPublishedHosts(root, { log = console.log, ...wait } = {}) {
  const hosts = namedHosts(root)
  if (hosts.length === 0) throw new Error("@cognia/agent names no Host package")
  const contract = await rpcContractDigest(root)
  for (const [name, version] of hosts) {
    await waitUntilPublished(name, version, wait)
    assertSameContract(name, version, await publishedIntegrity(name, version), contract)
    log(`${name}@${version} records this checkout's RPC contract`)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await checkPublishedHosts(path.resolve(import.meta.dirname, "../.."))
}
