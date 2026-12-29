// How often the code index links a call to the right function.
//
//   node scripts/eval/benchmarks/code-index-accuracy.mjs [--commit <sha>] [--rebuild] [--json] [--samples <n>]
//
// The corpus is this repository at a pinned commit, checked out below `.cache/`
// and never copied into the repository. The TypeScript compiler says where each
// call goes; its answer is cached per commit, so a run after an engine change
// costs one index build and one comparison.
//
// A call is checkable when it names a named import directly and that import
// resolves to a function declaration with a body, at the top level of another
// file of the corpus. That is the part of a call graph a compiler can settle
// without types, and the bar of ADR-0282 decision 5 is set on it. It says
// nothing about dynamic calls, Python or Rust.
//
// Member calls (`store.get()`) are compared as well where the compiler finds a
// method declared in the corpus. The index follows written-down types only, so
// many of these stay unlinked; what counts is that none is linked wrongly.
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..")
const engine = path.join(root, "sidecar/src/services/code-graph")
const cacheRoot = path.join(root, ".cache/code-index-bench")

/** The commit the published numbers were measured on. */
export const CORPUS_COMMIT = "017d1fff4f"
export const CORPUS_PATHS = ["lib/ai", "lib/retrieval", "lib/claude", "sidecar/src", "cli/src"]
/** ADR-0282 decision 5. */
export const MAX_WRONG_FILE = 0
export const MAX_MISSING_SHARE = 0.001

const isSource = (file) =>
  /\.tsx?$/.test(file) && !file.endsWith(".d.ts") && !/(^|\/)generated\//.test(file)

/** Check the corpus out once; returns its directory and its files. */
export function prepareCorpus(commit = CORPUS_COMMIT) {
  const sha = execFileSync("git", ["rev-parse", "--short=10", commit], {
    cwd: root,
    encoding: "utf8",
  }).trim()
  const dir = path.join(cacheRoot, sha)
  const corpus = path.join(dir, "corpus")
  const manifest = path.join(dir, "files.json")
  if (!fs.existsSync(manifest)) {
    fs.rmSync(corpus, { recursive: true, force: true })
    fs.mkdirSync(corpus, { recursive: true })
    const files = execFileSync(
      "git",
      ["ls-tree", "-r", "--name-only", sha, "--", ...CORPUS_PATHS],
      {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      }
    )
      .split("\n")
      .filter((file) => file && isSource(file))
      .sort()
    const archive = execFileSync(
      "git",
      ["archive", "--format=tar", sha, "--", "tsconfig.json", ...CORPUS_PATHS],
      {
        cwd: root,
        maxBuffer: 1024 * 1024 * 1024,
      }
    )
    execFileSync("tar", ["-x", "-C", corpus], { input: archive, maxBuffer: 1024 * 1024 * 1024 })
    // Only the measured files stay: the index and the compiler must see the same set.
    const keep = new Set(files)
    for (const entry of fs.readdirSync(corpus, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue
      const file = path
        .relative(corpus, path.join(entry.parentPath, entry.name))
        .split(path.sep)
        .join("/")
      if (!keep.has(file) && file !== "tsconfig.json") fs.rmSync(path.join(corpus, file))
    }
    fs.writeFileSync(path.join(corpus, "package.json"), '{ "name": "corpus", "private": true }\n')
    fs.writeFileSync(manifest, JSON.stringify(files))
  }
  return { sha, dir, corpus, files: JSON.parse(fs.readFileSync(manifest, "utf8")) }
}

/** What the compiler says about every checkable call: `[file, line, col, name, targetFile, targetName, alias, renamed]`. */
export async function compilerTruth({ dir, corpus, files }) {
  const cached = path.join(dir, "truth-3.json")
  if (fs.existsSync(cached)) return JSON.parse(fs.readFileSync(cached, "utf8"))
  const { default: ts } = await import("typescript")
  const scope = new Set(files)
  const program = ts.createProgram(
    files.map((file) => path.join(corpus, file)),
    {
      noLib: true,
      noEmit: true,
      types: [],
      allowImportingTsExtensions: true,
      jsx: ts.JsxEmit.Preserve,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      module: ts.ModuleKind.ESNext,
      paths: { "@/*": ["./*"] },
      pathsBasePath: corpus,
    }
  )
  const checker = program.getTypeChecker()
  const relative = (sourceFile) =>
    path.relative(corpus, sourceFile.fileName).split(path.sep).join("/")
  const calls = []
  const members = []
  /** `Class.method` or `Interface.method` for a method declared in one. */
  const methodName = (declaration) => {
    const isMethod = ts.isMethodDeclaration(declaration) || ts.isMethodSignature(declaration)
    const owner = declaration.parent
    const isOwned = ts.isClassDeclaration(owner) || ts.isInterfaceDeclaration(owner)
    return isMethod && isOwned && owner.name
      ? `${owner.name.text}.${declaration.name.getText()}`
      : null
  }
  /**
   * Recursion is no relation to the index. And for `this` in an object literal
   * the compiler answers with the interface the literal has to satisfy, the
   * index with the function next to it.
   */
  const isComparable = (call, target) => {
    if (ts.findAncestor(call, (node) => node === target)) return false
    if (call.expression.expression.kind !== ts.SyntaxKind.ThisKeyword) return true
    const owner = ts.getThisContainer(call, false, false)
    return !ts.isObjectLiteralExpression(owner.parent)
  }
  for (const sourceFile of program.getSourceFiles()) {
    const file = relative(sourceFile)
    if (!scope.has(file)) continue
    const visit = (node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const { name } = node.expression
        const target = checker.getSymbolAtLocation(name)?.valueDeclaration
        const method = target && isComparable(node, target) ? methodName(target) : null
        const targetFile = method ? relative(target.getSourceFile()) : null
        if (targetFile && scope.has(targetFile)) {
          const { line, character } = sourceFile.getLineAndCharacterOfPosition(
            name.getStart(sourceFile)
          )
          members.push([file, line + 1, character, name.text, targetFile, method, 0, 0])
        }
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const symbol = checker.getSymbolAtLocation(node.expression)
        const specifier =
          symbol && symbol.flags & ts.SymbolFlags.Alias
            ? symbol.declarations?.find((declaration) => ts.isImportSpecifier(declaration))
            : undefined
        const target = specifier ? checker.getAliasedSymbol(symbol)?.valueDeclaration : undefined
        if (
          target &&
          ts.isFunctionDeclaration(target) &&
          target.body &&
          target.name &&
          target.parent === target.getSourceFile()
        ) {
          const targetFile = relative(target.getSourceFile())
          if (scope.has(targetFile) && targetFile !== file) {
            const { line, character } = sourceFile.getLineAndCharacterOfPosition(
              node.getStart(sourceFile)
            )
            const from = specifier.parent.parent.parent.moduleSpecifier.text
            calls.push([
              file,
              line + 1,
              character,
              node.expression.text,
              targetFile,
              target.name.text,
              from.startsWith("@/") ? 1 : 0,
              specifier.propertyName ? 1 : 0,
            ])
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sourceFile)
  }
  fs.writeFileSync(cached, JSON.stringify({ calls, members }))
  return { calls, members }
}

/** Build the current engine's index of the corpus; returns its file and the build time. */
export async function buildIndex({ dir, corpus }, { rebuild = true } = {}) {
  const database = path.join(corpus, ".cognia", "codegraph.db")
  if (!rebuild && fs.existsSync(database)) return { database, ms: null }
  fs.rmSync(path.join(corpus, ".cognia"), { recursive: true, force: true })
  fs.mkdirSync(path.dirname(database), { recursive: true })
  const { createIndexWriter } = await import(path.join(engine, "index-writer.ts"))
  const writer = createIndexWriter({ root: corpus, dbPath: database })
  const started = performance.now()
  try {
    await writer.sync("all")
    return { database, ms: Math.round(performance.now() - started), dir }
  } finally {
    writer.dispose()
  }
}

/** Every linked call of the index: call position → the functions it links to. */
export async function indexedCalls(database) {
  const { DatabaseSync } = await import("node:sqlite")
  const { createStore } = await import(path.join(engine, "store.ts"))
  const { createGraph } = await import(path.join(engine, "graph.ts"))
  const db = new DatabaseSync(database, { readOnly: true })
  const store = createStore({ dbPath: database, reader: true })
  const graph = createGraph(store)
  const calls = new Map()
  try {
    const rows = db.prepare(`
      SELECT r.*, f.path AS file FROM relations r
      JOIN nodes n ON n.key = r.source JOIN files f ON f.id = n.file
      WHERE r.kind = 'calls'
    `)
    for (const row of rows.iterate()) {
      const target = graph.target(row)
      if (!target) continue
      const key = `${row.file}!${row.line}!${row.col}`
      const found = `${target.file_path}::${target.qualified_name}`
      const targets = calls.get(key)
      if (targets) targets.push(found)
      else calls.set(key, [found])
    }
  } finally {
    store.close()
    db.close()
  }
  return calls
}

/** Compare the index with the compiler, over every call and over the parts that used to fail. */
export function compare(truth, calls, { samples = 0 } = {}) {
  const empty = () => ({ total: 0, right: 0, wrongFile: 0, wrongName: 0, missing: 0 })
  const groups = { all: empty(), production: empty(), alias: empty(), renamed: empty() }
  const examples = { wrongFile: [], wrongName: [], missing: [] }
  for (const [file, line, col, name, targetFile, targetName, alias, renamed] of truth) {
    const targets = calls.get(`${file}!${line}!${col}`)
    let result
    if (!targets) result = "missing"
    else if (targets.includes(`${targetFile}::${targetName}`)) result = "right"
    else if (targets.some((target) => target.startsWith(`${targetFile}::`))) result = "wrongName"
    else result = "wrongFile"
    const memberships = [
      "all",
      ...(/\.test\./.test(file) ? [] : ["production"]),
      ...(alias ? ["alias"] : []),
      ...(renamed ? ["renamed"] : []),
    ]
    for (const group of memberships) {
      groups[group].total += 1
      groups[group][result] += 1
    }
    if (result !== "right" && examples[result].length < samples)
      examples[result].push({
        call: `${file}:${line}:${col + 1} ${name}`,
        expected: `${targetFile}::${targetName}`,
        found: targets ?? [],
      })
  }
  return { groups, examples }
}

/** Why the measured result misses the bar of ADR-0282, or an empty list. */
export function barFailures({ all, members }) {
  const failures = []
  const wrong = [all, members].reduce(
    (sum, group) => sum + (group ? group.wrongFile + group.wrongName : 0),
    0
  )
  if (wrong > MAX_WRONG_FILE)
    failures.push(`${wrong} calls link to a wrong target, at most ${MAX_WRONG_FILE} may`)
  if (all.missing > all.total * MAX_MISSING_SHARE)
    failures.push(
      `${all.missing} calls have no link, at most ${Math.floor(all.total * MAX_MISSING_SHARE)} may`
    )
  return failures
}

async function main() {
  const args = process.argv.slice(2)
  const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined)
  const corpus = prepareCorpus(value("--commit"))
  const truth = await compilerTruth(corpus)
  const index = await buildIndex(corpus, { rebuild: !args.includes("--reuse") })
  const samples = Number(value("--samples") ?? 0)
  const indexed = await indexedCalls(index.database)
  const { groups, examples } = compare(truth.calls, indexed, { samples })
  const members = compare(truth.members, indexed, { samples })
  groups.members = members.groups.all
  for (const [kind, list] of Object.entries(members.examples)) examples[`members ${kind}`] = list
  const size = Math.round(fs.statSync(index.database).size / 1024 / 1024)
  if (args.includes("--json")) {
    console.log(
      JSON.stringify(
        {
          commit: corpus.sha,
          files: corpus.files.length,
          buildMs: index.ms,
          databaseMb: size,
          groups,
          examples,
        },
        null,
        2
      )
    )
  } else {
    console.log(
      `corpus ${corpus.sha}, ${corpus.files.length} files; built in ${index.ms ?? "-"} ms, ${size} MB`
    )
    console.table(groups)
    for (const [kind, list] of Object.entries(examples))
      for (const example of list) console.log(kind, JSON.stringify(example))
  }
  const failures = barFailures(groups)
  for (const failure of failures) console.error(`below the bar: ${failure}`)
  process.exitCode = failures.length > 0 ? 1 : 0
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))
  await main()
