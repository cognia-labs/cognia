import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import { createServer } from "node:http"
import os from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"

import { rpcContractDigest } from "../build/lib/rpc-contract.mjs"
import { checkPublishedHosts, isPublished } from "./published-agent-host.mjs"

const REPO_ROOT = path.resolve(import.meta.dirname, "../..")
const HOSTS = ["darwin-arm64", "linux-x64", "win32-x64"].map(
  (target) => `@cognia/agent-host-${target}`
)

/** Real npm against a registry of this test's own. */
const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-host-registry-"))
/** @type {Map<string, Map<string, Buffer>>} package name → version → tarball */
const published = new Map()
let failing = false
let requests = 0

const server = createServer((request, response) => {
  requests += 1
  const url = decodeURIComponent(request.url)
  const send = (status, body) => {
    response.writeHead(status, { "content-type": "application/json" })
    response.end(body)
  }
  if (failing) return send(503, "{}")
  const [, name, version] = /^\/(@cognia\/[^/]+)(?:\/(.+)\.tgz)?$/.exec(url) ?? []
  const versions = published.get(name)
  if (!versions || (version && !versions.has(version))) return send(404, "{}")
  if (version) return send(200, versions.get(version))
  send(
    200,
    JSON.stringify({
      name,
      "dist-tags": { latest: [...versions.keys()].at(-1) },
      versions: Object.fromEntries(
        [...versions].map(([entry, tarball]) => [
          entry,
          {
            name,
            version: entry,
            dist: {
              tarball: `http://127.0.0.1:${server.address().port}/${name}/${entry}.tgz`,
              integrity: `sha512-${createHash("sha512").update(tarball).digest("base64")}`,
            },
          },
        ])
      ),
    })
  )
})

function publish(name, version, integrity) {
  const root = fs.mkdtempSync(path.join(directory, "package-"))
  const content = path.join(root, "package")
  fs.mkdirSync(content)
  fs.writeFileSync(path.join(content, "package.json"), JSON.stringify({ name, version }))
  fs.writeFileSync(path.join(content, "integrity.json"), JSON.stringify(integrity))
  const tarball = path.join(root, "package.tgz")
  execFileSync("tar", ["-czf", tarball, "-C", root, "package"])
  if (!published.has(name)) published.set(name, new Map())
  published.get(name).set(version, fs.readFileSync(tarball))
}

/** A checkout whose SDK names `version` of every Host, with the real protocol. */
function checkout(version) {
  const root = fs.mkdtempSync(path.join(directory, "checkout-"))
  const agent = path.join(root, "packages/agent")
  fs.cpSync(path.join(REPO_ROOT, "packages/agent/src"), path.join(agent, "src"), {
    recursive: true,
  })
  fs.symlinkSync(
    path.join(REPO_ROOT, "packages/agent/node_modules"),
    path.join(agent, "node_modules"),
    "junction"
  )
  fs.writeFileSync(
    path.join(agent, "package.json"),
    JSON.stringify({
      optionalDependencies: Object.fromEntries(HOSTS.map((name) => [name, version])),
    })
  )
  return root
}

before(async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const settings = path.join(directory, "npmrc")
  fs.writeFileSync(settings, "")
  Object.assign(process.env, {
    npm_config_registry: `http://127.0.0.1:${server.address().port}/`,
    npm_config_userconfig: settings,
    npm_config_cache: path.join(directory, "cache"),
    npm_config_fetch_retries: "0",
  })
})

after(() => {
  server.close()
  fs.rmSync(directory, { recursive: true, force: true })
})

test("an absent version is told apart from a registry that does not answer", async (t) => {
  const name = "@cognia/agent-host-probe"
  assert.equal(await isPublished(name, "1.0.0"), false, "no such package")
  publish(name, "1.0.0", {})
  assert.equal(await isPublished(name, "1.0.0"), true)
  assert.equal(await isPublished(name, "1.0.1"), false, "no such version")

  failing = true
  t.after(() => (failing = false))
  await assert.rejects(isPublished(name, "1.0.0"), /could not say whether .*@1\.0\.0 is published/)
})

test("an SDK is released only against published Hosts with the same RPC contract", async () => {
  const root = checkout("0.1.0")
  const contract = await rpcContractDigest(root)
  const lines = []
  const check = () =>
    checkPublishedHosts(root, { attempts: 1, delayMs: 0, log: (line) => lines.push(line) })

  await assert.rejects(check(), /names @cognia\/agent-host-darwin-arm64@0\.1\.0.*not on npm/)

  for (const name of HOSTS) publish(name, "0.1.0", { rpcContract: contract })
  await check()
  assert.deepEqual(
    lines,
    HOSTS.map((name) => `${name}@0.1.0 records this checkout's RPC contract`)
  )

  // The protocol moves on and nobody gives the Host a new version.
  const protocol = path.join(root, "packages/agent/src/rpc/protocol.ts")
  const source = fs.readFileSync(protocol, "utf8")
  fs.writeFileSync(protocol, source.replace("sessionBusy: -32001", "sessionBusy: -32101"))
  assert.notEqual(await rpcContractDigest(root), contract)
  await assert.rejects(check(), /already published with another RPC contract.*new version/s)
})

test("one stale Host among three is enough to refuse", async () => {
  const root = checkout("0.2.0")
  const contract = await rpcContractDigest(root)
  const [darwin, linux, windows] = HOSTS
  publish(darwin, "0.2.0", { rpcContract: contract })
  publish(linux, "0.2.0", { rpcContract: contract })
  publish(windows, "0.2.0", {})
  await assert.rejects(
    checkPublishedHosts(root, { attempts: 1, log: () => {} }),
    /agent-host-win32-x64@0\.2\.0 .*none recorded/s
  )
})

test("waits for a Host that npm does not serve yet", async () => {
  const root = checkout("0.3.0")
  const contract = await rpcContractDigest(root)
  for (const name of HOSTS.slice(1)) publish(name, "0.3.0", { rpcContract: contract })
  const checked = checkPublishedHosts(root, { attempts: 20, delayMs: 50, log: () => {} })
  const seen = requests
  while (requests === seen) await new Promise((resolve) => setTimeout(resolve, 20))
  publish(HOSTS[0], "0.3.0", { rpcContract: contract })
  await checked
})
