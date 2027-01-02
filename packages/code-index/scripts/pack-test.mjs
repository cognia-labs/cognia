/**
 * Install what would be published in an empty project, and use it there.
 *
 * Inside this repository the package resolves its source, its dependencies and its
 * grammars from the workspace, so nothing else shows that the tarball has them.
 *
 *   node scripts/pack-test.mjs [--require-bun] [--node <executable>]...
 *
 * Runs on this Node, on `bun` when there is one, and on each `--node`.
 */
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"

const packageRoot = path.resolve(import.meta.dirname, "..")
const workspaceBin = path.resolve(packageRoot, "../../node_modules/.bin")
const windows = process.platform === "win32"

/** Everything the tarball may hold; what is not needed to run stays out. */
const PACKED = [
  /^package\.json$/,
  /^LICENSE$/,
  /^README\.md$/,
  /^THIRD_PARTY_NOTICES\.md$/,
  /^dist\/(?:index|worker|chunk-[\w-]+)\.js$/,
  /^dist\/index\.d\.ts$/,
  /^dist\/grammars\/tree-sitter-[a-z]+\.wasm$/,
]

const run = (command, args, options) =>
  execFileSync(command, args, { stdio: "inherit", shell: windows, ...options })

function hasBun() {
  try {
    run("bun", ["--version"], { stdio: "ignore" })
    return true
  } catch {
    return false
  }
}

const { values } = parseArgs({
  options: {
    "require-bun": { type: "boolean", default: false },
    node: { type: "string", multiple: true, default: [] },
  },
})

/** The program that uses the package, as its README says to. */
const CONSUMER = `
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { IndexUnavailableError, openIndex, PARTIAL_LANGUAGES } from "@cognia/code-index"

assert.equal(typeof IndexUnavailableError, "function")
assert.ok(PARTIAL_LANGUAGES.size > 0)

const root = fs.mkdtempSync(path.join(import.meta.dirname, "repository-"))
const write = (file, text) => fs.writeFileSync(path.join(root, file), text)
write("config.ts", "/** Reads the settings. */\\nexport function parseConfig(text: string) { return text }\\n")
write("main.tsx", 'import { parseConfig } from "./config"\\nexport function start() { return parseConfig("") }\\n')
write("tool.py", "def measure():\\n    return 1\\n")
write("lib.rs", "pub fn weigh() -> u32 { 1 }\\n")
write("GUIDE.md", "# Guide\\n\\n## Installing it\\n\\nUnpack the archive.\\n")
write("private.ts", "export function hidden() {}\\n")

const index = openIndex({ root, database: path.join(root, ".index/index.db"), exclude: ["private.ts"] })
const WAIT = { waitMs: 30_000 }
const names = async (query) => (await index.search(query, WAIT)).hits.map((hit) => hit.symbol.name)

const { hits, coverage } = await index.search("parse config", WAIT)
assert.equal(hits[0]?.symbol.name, "parseConfig")
assert.deepEqual([coverage.building, coverage.failure, coverage.files.incomplete], [false, null, 0])
const { traversal } = await index.traverse(hits[0].symbol.id, { direction: "callers", ...WAIT })
assert.deepEqual(traversal.reached.map(({ symbol }) => [symbol.name, symbol.file]), [["start", "main.tsx"]])
for (const [query, name] of [["measure", "measure"], ["weigh", "weigh"], ["unpack archive", "Installing it"]])
  assert.ok((await names(query)).includes(name), query)
assert.deepEqual(await names("hidden"), [])

write("config.ts", "export function readSettings() {}\\n")
index.reportChanges([path.join(root, "config.ts")])
assert.deepEqual(await names("readSettings"), ["readSettings"])
assert.deepEqual(await names("parseConfig"), [])

const status = await index.status()
assert.deepEqual([status.unavailable, status.notKept, status.sharesThread], [undefined, undefined, undefined])
await index.close()
console.log("used on " + (process.versions.bun ? "Bun " + process.versions.bun : "Node " + process.versions.node))
`

/** What someone writing TypeScript against the package relies on. */
const TYPED = `
import { openIndex, type CodeIndex, type Traversal } from "@cognia/code-index"

export async function callers(index: CodeIndex, name: string): Promise<Traversal["reached"]> {
  const { traversal } = await index.traverse(name, { direction: "callers", waitMs: 100 })
  return traversal?.reached ?? []
}
export const open = (root: string) => openIndex({ root, database: ":memory:" })
// @ts-expect-error A direction that does not exist.
export const wrong = (index: CodeIndex) => index.traverse("a", { direction: "sideways" })
`

const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"))
// pnpm packs the workspace's licence for a package that has none of its own.
if (!manifest.private && !fs.existsSync(path.join(packageRoot, "LICENSE")))
  throw new Error("the package needs its own LICENSE: it would be published with the repository's")

const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "code-index-pack-")))
try {
  // pnpm, not npm: it is what replaces the entry points with `publishConfig`.
  run("pnpm", ["pack", "--pack-destination", temporary], { cwd: packageRoot })
  const tarball = fs.readdirSync(temporary).find((file) => file.endsWith(".tgz"))

  const consumer = path.join(temporary, "consumer")
  fs.mkdirSync(consumer)
  fs.writeFileSync(
    path.join(consumer, "package.json"),
    JSON.stringify({ name: "code-index-consumer", private: true, type: "module" })
  )
  run("npm", ["install", "--no-audit", "--no-fund", path.join(temporary, tarball)], {
    cwd: consumer,
  })

  const installed = path.join(consumer, "node_modules/@cognia/code-index")
  const files = fs
    .readdirSync(installed, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(installed, path.join(entry.parentPath, entry.name)))
    .map((file) => file.split(path.sep).join("/"))
  const unexpected = files.filter((file) => !PACKED.some((pattern) => pattern.test(file)))
  if (unexpected.length)
    throw new Error(`the tarball holds more than it should: ${unexpected.join(", ")}`)
  const absent = PACKED.filter((pattern) => !files.some((file) => pattern.test(file)))
  if (absent.length) throw new Error(`the tarball lacks ${absent.join(", ")}`)

  fs.writeFileSync(path.join(consumer, "typed.ts"), TYPED)
  fs.writeFileSync(
    path.join(consumer, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        module: "nodenext",
        target: "es2024",
        strict: true,
        noEmit: true,
        // The declarations must stand by themselves, without the types of Node.
        types: [],
        skipLibCheck: false,
      },
      include: ["typed.ts"],
    })
  )
  run(path.join(workspaceBin, "tsc"), ["-p", "tsconfig.json"], { cwd: consumer })

  fs.writeFileSync(path.join(consumer, "use.js"), CONSUMER)
  for (const node of [process.execPath, ...values.node])
    run(node, ["use.js"], { cwd: consumer, shell: false, timeout: 60_000 })
  if (hasBun()) run("bun", ["use.js"], { cwd: consumer, timeout: 60_000 })
  else if (values["require-bun"]) throw new Error("bun was required and is not installed")
  else console.log("bun is not installed: not used on it")
} finally {
  fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 3 })
}
