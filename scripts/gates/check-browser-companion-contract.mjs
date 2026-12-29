/**
 * Whether a Browser Companion checkout still works with this Host (ADR-0242,
 * ADR-0284). Three things can break it:
 *
 * - A file both sides run or parse differs: the portable client and the page
 *   overlay are compared byte for byte.
 * - The Host changed a route or command the extension calls. The extension's
 *   `provenance/host-contract.json` records the shape of exactly those, as
 *   last adopted; additions that the extension can ignore pass.
 * - The Host no longer sends an error code the extension acts on.
 *
 * The socket's profile, operations and features are checked by the Rust test
 * `published_contract_pins_the_host_profile_and_operations`, against the same
 * `browser-agent-protocol.json` that the byte comparison covers.
 *
 *   node scripts/gates/check-browser-companion-contract.mjs --extension-root <dir> [--write]
 *
 * `--write` records the current shapes, after a review, in the extension. No
 * npm dependency: CI runs this before anything is installed.
 */

import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFile, readdir, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

const CLIENT = "packages/companion-client/src"
const VENDORED_CLIENT = "vendor/companion-client/src"
const SHARED_FILES = [
  ["lib/browser/automation-core.injected.js", "vendor/overlay/automation-core.injected.js"],
  ["lib/browser/overlay.injected.js", "vendor/overlay/overlay.injected.js"],
]
const ROUTES = "protocol/companion-api-routes.json"
const COMMANDS = "protocol/companion-commands.json"
const REQUESTS = "protocol/companion-request-schemas.json"
const RESPONSES = "protocol/companion-response-schemas.json"
/** Where the sign-in handlers and their request and response types are. */
const SIGN_IN = "crates/cognia-companion/src/api.rs"
/** Everything that answers the extension with an error code. */
const ERROR_SOURCES = [
  "crates/cognia-companion/src",
  "crates/cognia-problem/src",
  "lib/browser-companion",
]
const RECORD = "provenance/host-contract.json"
const ERROR_CODES = "src/lib/host-error-codes.ts"

/** Every Host path this check reads, a directory as `<path>/`. */
export const HOST_CONTRACT_INPUTS = [
  `${CLIENT}/`,
  ...SHARED_FILES.map(([host]) => host),
  ROUTES,
  COMMANDS,
  REQUESTS,
  RESPONSES,
  ...ERROR_SOURCES.map((directory) => `${directory}/`),
]

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex")
const isTest = (name) => /(?:^|\/)[^/]*(?:\.|_)(?:test|spec|tests)\.[a-z]+$/.test(name)

async function filesUnder(root, directory, pattern) {
  const names = []
  for (const entry of await readdir(resolve(root, directory), { withFileTypes: true })) {
    const name = `${directory}/${entry.name}`
    if (entry.isSymbolicLink()) throw new Error(`Unpinned symlink: ${name}`)
    if (entry.isDirectory()) names.push(...(await filesUnder(root, name, pattern)))
    else if (pattern.test(name) && !isTest(name)) names.push(name)
  }
  return names.sort()
}

const readAll = (root, names) =>
  Promise.all(names.map((name) => readFile(resolve(root, name), "utf8")))

/** Shared files that differ, or exist on one side only. */
async function sharedFileProblems(productRoot, extensionRoot) {
  const runtime = /\.(?:ts|mts|cts|js|mjs|json)$/
  const [host, vendored] = await Promise.all([
    filesUnder(productRoot, CLIENT, runtime),
    filesUnder(extensionRoot, VENDORED_CLIENT, runtime),
  ])
  const inHost = new Set(host.map((name) => name.slice(CLIENT.length)))
  const inExtension = new Set(vendored.map((name) => name.slice(VENDORED_CLIENT.length)))
  if (inHost.size === 0) return [`${CLIENT} has no client source`]
  const problems = []
  for (const name of new Set([...inHost, ...inExtension])) {
    if (!inExtension.has(name)) problems.push(`${CLIENT}${name} is not in the extension`)
    else if (!inHost.has(name))
      problems.push(`${VENDORED_CLIENT}${name} is no longer in the Host client`)
  }
  const pairs = [
    ...[...inHost]
      .filter((name) => inExtension.has(name))
      .map((name) => [`${CLIENT}${name}`, `${VENDORED_CLIENT}${name}`]),
    ...SHARED_FILES,
  ]
  for (const [hostName, extensionName] of pairs) {
    const [actual, pinned] = await Promise.all([
      readFile(resolve(productRoot, hostName)),
      readFile(resolve(extensionRoot, extensionName)),
    ])
    if (digest(actual) !== digest(pinned)) problems.push(`${hostName} changed`)
  }
  return problems
}

const withoutComments = (source) =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1")

/**
 * What the extension asks of a Host, read from its own source: the routes and
 * commands it calls, the error codes it lists, and every name it mentions (a
 * response property it never mentions is none of its business).
 */
export async function usedByExtension(extensionRoot) {
  const names = [
    ...(await filesUnder(extensionRoot, "src", /\.tsx?$/)),
    ...(await filesUnder(extensionRoot, VENDORED_CLIENT, /\.tsx?$/)),
  ]
  const sources = (await readAll(extensionRoot, names)).map(withoutComments)
  const routes = new Set()
  const commands = new Set()
  sources.forEach((source, index) => {
    for (const [, path] of source.matchAll(/["'`}](\/(?:api\/(?:auth|_rpc)|ws)\/[\w/-]*)/g))
      if (path !== "/api/_rpc/") routes.add(path)
    if (!/["'`}]\/api\/_rpc\//.test(source)) return
    const called = [...source.matchAll(/\bcall(?:<[^()]*>)?\(\s*["'](\w+)["']/g)]
    if (called.length === 0)
      throw new Error(`${names[index]} builds command paths, but none of its commands can be read`)
    for (const [, command] of called) commands.add(command)
  })
  const list = /HOST_ERROR_CODES = \[([^\]]*)\]/.exec(
    withoutComments(await readFile(resolve(extensionRoot, ERROR_CODES), "utf8"))
  )
  const errorCodes = [...(list?.[1] ?? "").matchAll(/"(\w+)"/g)].map(([, code]) => code)
  if (routes.size === 0 || commands.size === 0 || errorCodes.length === 0)
    throw new Error("The extension's routes, commands or error codes can no longer be read")
  const text = sources.join("\n")
  return {
    routes: [...routes].sort(),
    commands: [...commands].sort(),
    errorCodes,
    mentions: new Set(text.match(/\w+/g)),
    values: new Set([...text.matchAll(/["'`]([\w./-]+)["'`]/g)].map(([, value]) => value)),
  }
}

const camelCase = (name) => name.replace(/_(\w)/g, (_, letter) => letter.toUpperCase())
const RENAMES = {
  camelCase,
  lowercase: (name) => name.toLowerCase(),
  snake_case: (name) => name.replace(/(?<!^)([A-Z])/g, "_$1").toLowerCase(),
  "kebab-case": (name) => name.replace(/(?<!^)([A-Z])/g, "-$1").toLowerCase(),
}

/** The members of a rustfmt-formatted item, each with its serde attributes. */
function rustMembers(source, kind, name) {
  const at = new RegExp(`^(?:pub(?:\\([a-z]+\\))? )?${kind} ${name} \\{$`, "m").exec(source)?.index
  if (at === undefined) return null
  const header = source.slice(source.lastIndexOf("\n\n", at), at)
  const rule = /rename_all = "([^"]+)"/.exec(header)?.[1]
  if (rule && !RENAMES[rule]) throw new Error(`${SIGN_IN}: ${name} uses ${rule} names`)
  const members = []
  let serde = ""
  for (const line of source.slice(at, source.indexOf("\n}", at)).split("\n").slice(1)) {
    const text = line.trim()
    if (text === "" || text.startsWith("//")) continue
    if (text.startsWith("#[")) {
      serde += text
      continue
    }
    const member = /^(?:pub(?:\([a-z]+\))? )?(\w+)(?:: (.+))?,$/.exec(text)
    if (!member || /flatten|serialize_with|\bwith\b/.test(serde))
      throw new Error(`${SIGN_IN}: ${name} has a member this check cannot read: ${text}`)
    const rename = /\brename = "([^"]+)"/.exec(serde)?.[1]
    members.push({
      wire: rename ?? (rule ? RENAMES[rule](member[1]) : member[1]),
      type: member[2],
      serde,
    })
    serde = ""
  }
  return members
}

function rustSchema(source, type) {
  const inner = /^(?:Option|Vec)<(.+)>$/.exec(type) ?? /^\[(.+); \d+\]$/.exec(type)
  if (inner) {
    const schema = rustSchema(source, inner[1])
    return type.startsWith("Option") ? schema : { type: "array", items: schema }
  }
  if (/^(?:String|&'static str)$/.test(type)) return { type: "string" }
  if (/^[iu](?:8|16|32|64|size)$/.test(type)) return { type: "integer" }
  if (type === "bool") return { type: "boolean" }
  const variants = rustMembers(source, "enum", type)
  return variants
    ? { type: "string", enum: variants.map(({ wire }) => wire) }
    : { type: `Rust ${type}` }
}

/** A Rust request or response type as the schema of its JSON. */
function rustBody(source, name, sent) {
  const members = rustMembers(source, "struct", name)
  if (!members) throw new Error(`${SIGN_IN} no longer defines ${name}`)
  const kept = members.filter(({ serde }) => !/\bskip\b/.test(serde))
  const optional = ({ type, serde }) =>
    sent
      ? type.startsWith("Option<") || /\bdefault\b/.test(serde)
      : /skip_serializing_if/.test(serde)
  return {
    type: "object",
    required: kept.filter((member) => !optional(member)).map(({ wire }) => wire),
    properties: Object.fromEntries(kept.map(({ wire, type }) => [wire, rustSchema(source, type)])),
  }
}

/** A schema with its references filled in and its prose left out. */
function resolved(schema, definitions, within = []) {
  if (Array.isArray(schema)) return schema.map((item) => resolved(item, definitions, within))
  if (typeof schema !== "object" || schema === null) return schema
  if (schema.$ref) {
    const name = schema.$ref.split("/").at(-1)
    if (within.includes(name) || !definitions?.[name])
      throw new Error(`Cannot write out the wire type ${name}`)
    return resolved(definitions[name], definitions, [...within, name])
  }
  return Object.fromEntries(
    Object.entries(schema)
      .filter(([key]) => key !== "description" && !key.startsWith("x-"))
      .map(([key, value]) => [
        key,
        key === "properties"
          ? Object.fromEntries(
              Object.entries(value).map(([name, property]) => [
                name,
                resolved(property, definitions, within),
              ])
            )
          : resolved(value, definitions, within),
      ])
  )
}

/** The Host's current shape of each route and command in `used`. */
export async function hostContract(productRoot, used) {
  const json = async (name) => JSON.parse(await readFile(resolve(productRoot, name), "utf8"))
  const [routes, commands, requests, responses, signIn] = await Promise.all([
    json(ROUTES),
    json(COMMANDS),
    json(REQUESTS),
    json(RESPONSES),
    readFile(resolve(productRoot, SIGN_IN), "utf8"),
  ])
  const contract = { routes: {}, commands: {} }
  for (const path of used.routes) {
    const route = routes.routes.find((item) => item.path === path)
    if (!route) continue
    contract.routes[path] = { method: route.method }
    // A socket has no body; its frames are the Rust contract test's.
    if (path.startsWith("/ws/")) continue
    const handler = new RegExp(`"${path}", post\\((\\w+)\\)`).exec(signIn)?.[1]
    const signature = new RegExp(
      `async fn ${handler}\\([\\s\\S]*?Json<(\\w+)>[\\s\\S]*?-> ApiResult<(\\w+)>`
    ).exec(signIn)
    if (!handler || !signature) throw new Error(`${SIGN_IN}: cannot read the handler of ${path}`)
    contract.routes[path].request = rustBody(signIn, signature[1], true)
    contract.routes[path].response = rustBody(signIn, signature[2], false)
  }
  for (const name of used.commands) {
    const command = commands.commands.find((item) => item.name === name)
    if (!command?.transports.includes("http")) continue
    if (!requests.commands[name] || !responses.commands[name])
      throw new Error(`The Host publishes no request or response schema for ${name}`)
    contract.commands[name] = {
      capability: command.capability,
      approval: command.approval,
      idempotency: command.idempotency,
      request: resolved(requests.commands[name], requests.$defs),
      response: resolved(responses.commands[name], responses.$defs),
    }
  }
  return contract
}

/** Only what the extension has to do with: the names it mentions, the values it sends. */
function narrowed(schema, used, sent) {
  if (Array.isArray(schema)) return schema.map((item) => narrowed(item, used, sent))
  if (typeof schema !== "object" || schema === null) return schema
  const result = {}
  for (const [key, value] of Object.entries(schema)) {
    if (key === "required") result[key] = value.filter((name) => used.mentions.has(name))
    else if (key === "enum" && sent) result[key] = value.filter((item) => used.values.has(item))
    else if (key === "properties")
      result[key] = Object.fromEntries(
        Object.entries(value)
          .filter(([name]) => used.mentions.has(name))
          .map(([name, property]) => [name, narrowed(property, used, sent)])
      )
    else result[key] = narrowed(value, used, sent)
  }
  return result
}

/** What a consumer built for `was` would send or read wrongly under `now`. */
function schemaProblems(was, now, sent, at) {
  if (now === undefined) return [`${at} is gone`]
  const problems = []
  const structural = ["required", "properties", "items", "oneOf", "enum"]
  for (const key of new Set([...Object.keys(was), ...Object.keys(now)])) {
    if (structural.includes(key)) continue
    if (JSON.stringify(was[key]) !== JSON.stringify(now[key]))
      problems.push(
        `${at}: ${key} was ${JSON.stringify(was[key])}, now ${JSON.stringify(now[key])}`
      )
  }
  // A request must still be accepted, a response still hold what is read.
  const [must, may] = sent ? [was, now] : [now, was]
  if (may.enum) {
    const unknown = must.enum?.filter((value) => !may.enum.includes(value)) ?? ["any value"]
    if (unknown.length > 0)
      problems.push(
        `${at}: ${sent ? "no longer accepts" : "can now be"} ${unknown.map(String).join(", ")}`
      )
  }
  const required = (schema) => schema.required ?? []
  for (const name of sent ? required(now) : required(was))
    if (!(sent ? required(was) : required(now)).includes(name) && (sent || now.properties?.[name]))
      problems.push(`${at}.${name} is ${sent ? "now required" : "no longer always sent"}`)
  for (const [name, property] of Object.entries(was.properties ?? {}))
    problems.push(...schemaProblems(property, now.properties?.[name], sent, `${at}.${name}`))
  if (was.items) problems.push(...schemaProblems(was.items, now.items, sent, `${at}[]`))
  if ((was.oneOf ?? now.oneOf) && was.oneOf?.length !== now.oneOf?.length)
    problems.push(`${at} has other alternatives`)
  else
    was.oneOf?.forEach((option, index) =>
      problems.push(...schemaProblems(option, now.oneOf[index], sent, `${at}(${index + 1})`))
    )
  return problems
}

/** Every way `current` breaks an extension that was built for `recorded`. */
export function contractProblems(recorded, current) {
  const problems = []
  for (const kind of ["routes", "commands"])
    for (const [name, was] of Object.entries(recorded[kind])) {
      const now = current[kind][name]
      if (!now) {
        problems.push(`${name}: the Host no longer offers it`)
        continue
      }
      for (const key of ["method", "capability", "approval", "idempotency"])
        if (was[key] !== now[key]) problems.push(`${name}: ${key} was ${was[key]}, now ${now[key]}`)
      if (was.request)
        problems.push(...schemaProblems(was.request, now.request, true, `${name} request`))
      if (was.response)
        problems.push(...schemaProblems(was.response, now.response, false, `${name} response`))
    }
  return problems
}

/** Whether a Host source still holds each code, outside its tests. */
async function errorCodeProblems(productRoot, codes) {
  const names = (
    await Promise.all(
      ERROR_SOURCES.map((directory) => filesUnder(productRoot, directory, /\.(?:rs|ts)$/))
    )
  ).flat()
  const text = (await readAll(productRoot, names))
    .map((source) => withoutComments(source.split(/^#\[cfg\(test\)\]\n(?:pub )?mod /m)[0]))
    .join("\n")
  return codes
    .filter((code) => !text.includes(`"${code}"`))
    .map((code) => `${ERROR_CODES} acts on "${code}", which the Host never sends`)
}

/** Throws one error that names every incompatibility; returns how much was checked. */
export async function checkBrowserCompanionContract(productRoot, extensionRoot) {
  const used = await usedByExtension(extensionRoot)
  const recorded = JSON.parse(await readFile(resolve(extensionRoot, RECORD), "utf8"))
  const problems = [
    ...(await sharedFileProblems(productRoot, extensionRoot)),
    ...(await errorCodeProblems(productRoot, used.errorCodes)),
  ]
  for (const kind of ["routes", "commands"]) {
    const known = Object.keys(recorded[kind] ?? {})
    for (const name of used[kind])
      if (!known.includes(name)) problems.push(`${RECORD} does not record ${name}`)
    for (const name of known)
      if (!used[kind].includes(name)) problems.push(`${RECORD} records ${name}, which is not used`)
  }
  problems.push(
    ...contractProblems(
      { routes: recorded.routes ?? {}, commands: recorded.commands ?? {} },
      await hostContract(productRoot, used)
    )
  )
  if (problems.length > 0)
    throw new Error(
      `The Browser Companion does not match this Host:\n${problems.map((problem) => `  - ${problem}`).join("\n")}\n` +
        "Adapt and test the extension, refresh its vendor files and record (--write), then move its pin."
    )
  return used.routes.length + used.commands.length + used.errorCodes.length
}

/** Records the shapes the extension uses, as this Host has them at `sourceRevision`. */
export async function recordHostContract(productRoot, extensionRoot, sourceRevision) {
  const used = await usedByExtension(extensionRoot)
  const current = await hostContract(productRoot, used)
  const record = {
    sourceRepository: "https://github.com/cognia-labs/cognia",
    sourceRevision,
    routes: {},
    commands: {},
  }
  for (const kind of ["routes", "commands"])
    for (const name of used[kind]) {
      const now = current[kind][name]
      if (!now) throw new Error(`The extension uses ${name}, which this Host does not offer`)
      const unsent = (now.request?.required ?? []).filter((field) => !used.mentions.has(field))
      if (unsent.length > 0) throw new Error(`${name} requires ${unsent}, which is never sent`)
      record[kind][name] = {
        ...now,
        ...(now.request ? { request: narrowed(now.request, used, true) } : {}),
        ...(now.response ? { response: narrowed(now.response, used, false) } : {}),
      }
    }
  await writeFile(resolve(extensionRoot, RECORD), `${JSON.stringify(record, null, 2)}\n`)
  return record
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.cwd()
  const at = process.argv.indexOf("--extension-root")
  const extensionRoot = at === -1 ? undefined : process.argv[at + 1]
  if (!extensionRoot)
    throw new Error(
      "Pass --extension-root /path/to/cognia-browser-extension; the extension is maintained independently"
    )
  if (process.argv.includes("--write")) {
    const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim()
    const changed = git("status", "--porcelain", "--", ...HOST_CONTRACT_INPUTS)
    if (changed)
      throw new Error(`The record names a commit, and these files differ from it:\n${changed}`)
    await recordHostContract(root, extensionRoot, git("rev-parse", "HEAD"))
  }
  const checked = await checkBrowserCompanionContract(root, extensionRoot)
  console.log(
    `The Browser Companion matches this Host (${checked} routes, commands and error codes)`
  )
}
