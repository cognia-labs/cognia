/** Build-time identity and mechanical runtime compatibility admission shared by producer and Host. */
import { fork } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import { createRequire, isBuiltin } from "node:module"
import path from "node:path"
import { createPluginCompilerContract } from "./plugin-compiler-contract.mjs"
import { createPluginStyleContract } from "./plugin-style-contract.mjs"
import { assertSetRelativePath, BUILTIN_CHUNK_URL_PREFIX } from "./plugin-artifact-format.mjs"

export const PRODUCT_PROFILE_FILE = "lib/plugin/distribution/product-profile.json"
export const AUTHORING_KIT_PIN = "lib/plugin/distribution/authoring-kit.json"
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  if (value !== null && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`
  return JSON.stringify(value)
}
export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")
export const valueSha256 = (value) => sha256(canonicalJson(value))
const read = (root, file) => JSON.parse(fs.readFileSync(path.join(root, file), "utf8"))

const moduleRequire = createRequire(import.meta.url)

export function createProductProfile({ root, pluginsRoot = path.join(root, "plugins") }) {
  const browserIds = read(root, "lib/plugin/distribution/browser-builtins.json")
  const distribution = read(root, "lib/plugin/distribution/distribution.json")
  const browser = browserIds.map((directory) => {
    assertSetRelativePath(directory)
    const manifest = JSON.parse(
      fs.readFileSync(path.join(pluginsRoot, directory, "plugin.json"), "utf8")
    )
    return { directory, id: manifest.id }
  })
  return {
    schema: 1,
    name: "first-party",
    browser,
    desktop: distribution.bundled ?? {},
    companions: browser.filter(
      ({ directory }) =>
        JSON.parse(fs.readFileSync(path.join(pluginsRoot, directory, "plugin.json"), "utf8"))
          .nodeRuntime
    ),
    devOnly: distribution.devOnly ?? {},
  }
}

export function readProductProfile(root) {
  const profile = read(root, PRODUCT_PROFILE_FILE)
  equal(
    profile.browser?.map((entry) => entry.directory),
    read(root, "lib/plugin/distribution/browser-builtins.json"),
    "Host browser profile"
  )
  const distribution = read(root, "lib/plugin/distribution/distribution.json")
  equal(profile.desktop, distribution.bundled ?? {}, "Host desktop profile")
  equal(profile.devOnly, distribution.devOnly ?? {}, "Host dev-only profile")
  return profile
}

/** The workspace packages the authoring kit distributes. */
const AUTHORING_PACKAGES = ["packages/plugin-sdk", "packages/plugin-ui", "packages/github-bot-kit"]
/** The style and compiler toolchain every plugin chunk and stylesheet is built with. */
const AUTHORING_TOOLCHAIN = ["esbuild", "tailwindcss", "@tailwindcss/postcss"]
/** Optional Host style packages whose animations/tokens affect plugin UI runtime. */
const OPTIONAL_AUTHORING_TOOLCHAIN = ["tw-animate-css"]
const RUNTIME_GROUPS = ["dependencies", "peerDependencies", "optionalDependencies"]
const TOOLCHAIN_GROUPS = [...RUNTIME_GROUPS, "devDependencies"]
const EXCLUDED_SDK_EXPORTS = new Set([".", "./package.json", "./testing"])
const EXCLUDED_SHARED_MODULES = new Set(["@cognia/plugin-sdk/testing"])
const packageNameOf = (specifier) =>
  specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : specifier.split("/")[0]

/**
 * The versions the Host lock resolves for the packages the authoring kit and
 * runtime shared surface actually depend on, as name -> version:
 * - direct non-workspace runtime dependencies of the kit packages (never
 *   recursing into unrelated workspace packages or devDependencies);
 * - external packages directly imported by the non-testing authoring sources,
 *   resolved from runtime dependency groups;
 * - the style and compiler toolchain and runtime shared modules from the root.
 */
export function readAuthoringDependencies(root, { sourceFiles, sharedModules }) {
  const { parse } = moduleRequire("yaml")
  const ts = moduleRequire("typescript")
  const lock = parse(fs.readFileSync(path.join(root, "pnpm-lock.yaml"), "utf8")) ?? {}
  const importers = lock.importers ?? {}
  const resolved = (importer, name, groups) => {
    for (const group of groups) {
      const version = importers[importer]?.[group]?.[name]?.version
      if (version !== undefined) return String(version)
    }
  }
  const versions = new Map()
  const add = (name, version) => {
    if (!versions.has(name)) versions.set(name, new Set())
    versions.get(name).add(version.replace(/\(.*$/, ""))
  }
  for (const importer of AUTHORING_PACKAGES) {
    const entry = importers[importer]
    if (!entry) fail(`the Host lock has no importer ${importer}`)
    for (const group of RUNTIME_GROUPS) {
      for (const [name, { version }] of Object.entries(entry[group] ?? {})) {
        const value = String(version)
        if (!value.startsWith("link:")) add(name, value)
      }
    }
  }
  for (const file of sourceFiles) {
    if (!/\.[cm]?tsx?$/.test(file)) continue
    const { importedFiles } = ts.preProcessFile(
      fs.readFileSync(path.join(root, file), "utf8"),
      true,
      true
    )
    for (const { fileName } of importedFiles) {
      if (/^(?:\.|@\/|@cognia\/)/.test(fileName) || isBuiltin(fileName)) continue
      const name = packageNameOf(fileName)
      const owner = /^packages\/[^/]+/.exec(file)?.[0]
      const version =
        (owner && resolved(owner, name, RUNTIME_GROUPS)) ?? resolved(".", name, RUNTIME_GROUPS)
      if (version === undefined)
        fail(`authoring source ${file} imports ${name}, which the Host lock does not resolve`)
      if (!version.startsWith("link:")) add(name, version)
    }
  }
  for (const name of AUTHORING_TOOLCHAIN) {
    const version = resolved(".", name, TOOLCHAIN_GROUPS)
    if (version === undefined) fail(`the Host lock does not resolve ${name}`)
    add(name, version)
  }
  for (const name of OPTIONAL_AUTHORING_TOOLCHAIN) {
    const version = resolved(".", name, TOOLCHAIN_GROUPS)
    if (version !== undefined) add(name, version)
  }
  const sharedRootPackages = sharedModules
    .filter((specifier) => !specifier.startsWith("@cognia/"))
    .map(packageNameOf)
  for (const name of sharedRootPackages) {
    const version = resolved(".", name, RUNTIME_GROUPS)
    if (version === undefined) fail(`the Host lock does not resolve ${name}`)
    add(name, version)
  }
  return Object.fromEntries(
    [...versions]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, set]) => [name, [...set].sort().join(" ")])
  )
}

/** What differs between two authoring identities, for diagnostics. */
export function describeAuthoringDifference(actual, expected) {
  const changes = []
  for (const key of [...new Set([...Object.keys(actual ?? {}), ...Object.keys(expected ?? {})])].sort()) {
    if (canonicalJson(actual?.[key]) === canonicalJson(expected?.[key])) continue
    if (key !== "dependencies" || !actual?.[key] || !expected?.[key]) {
      changes.push(key)
      continue
    }
    for (const name of [
      ...new Set([...Object.keys(actual[key]), ...Object.keys(expected[key])]),
    ].sort()) {
      const [was, now] = [actual[key][name], expected[key][name]]
      if (was !== now) changes.push(`${name} ${was ?? "(none)"} → ${now ?? "(none)"}`)
    }
  }
  return changes.join(", ")
}

function listAuthoringSourceFiles(root, directory, { excludeTesting = false } = {}) {
  const fullDir = path.join(root, directory)
  if (!fs.existsSync(fullDir)) return []
  return fs
    .readdirSync(fullDir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => {
      const relative = `${directory}/${entry.name}`
      if (entry.isSymbolicLink()) fail(`symlink in authoring source ${relative}`)
      if (excludeTesting && (entry.name === "testing" || /^testing(?:\.|-)/.test(entry.name))) {
        return []
      }
      return entry.isDirectory()
        ? listAuthoringSourceFiles(root, relative, { excludeTesting })
        : /\.(?:tsx?|json)$/.test(relative) && !/\.test\./.test(relative)
          ? [relative]
          : []
    })
}

function listPythonSdkFiles(root, directory) {
  const fullDir = path.join(root, directory)
  if (!fs.existsSync(fullDir)) return []
  return fs
    .readdirSync(fullDir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => {
      if (entry.name === "__pycache__" || entry.name.endsWith(".egg-info")) return []
      const relative = `${directory}/${entry.name}`
      if (entry.isSymbolicLink()) fail(`symlink in authoring source ${relative}`)
      return entry.isDirectory()
        ? listPythonSdkFiles(root, relative)
        : /\.py$/.test(relative) && !/(?:^|\/)test_[^/]+\.py$|_test\.py$/.test(relative)
          ? [relative]
          : []
    })
}

export function readHostAuthoringAbi(root) {
  const sdk = read(root, "packages/plugin-sdk/package.json")
  const ui = read(root, "packages/plugin-ui/package.json")
  const catalog = read(root, "packages/plugin-contract/contract/catalog.json")
  const hashFiles = (files) =>
    valueSha256(
      Object.fromEntries(
        files.map((file) => [file, sha256(fs.readFileSync(path.join(root, file)))])
      )
    )
  const sdkRuntimeFiles = listAuthoringSourceFiles(root, "packages/plugin-sdk/src", {
    excludeTesting: true,
  })
  const contractFiles = listAuthoringSourceFiles(root, "packages/plugin-contract/src")
  const typeFiles = listAuthoringSourceFiles(root, "types/plugin")
  const pythonFiles = listPythonSdkFiles(root, "plugin-sdk/python/src")
  const sdkFiles = [
    ...sdkRuntimeFiles,
    ...contractFiles,
    ...typeFiles,
    ...pythonFiles,
    "packages/plugin-sdk/package.json",
    "packages/plugin-contract/package.json",
    "plugin-sdk/python/pyproject.toml",
  ]
  const uiFiles = [
    ...listAuthoringSourceFiles(root, "packages/plugin-ui/src", { excludeTesting: true }),
    "packages/plugin-ui/package.json",
  ]
  const githubKitFiles = [
    ...listAuthoringSourceFiles(root, "packages/github-bot-kit/src", { excludeTesting: true }),
    "packages/github-bot-kit/package.json",
  ]
  const sharedModules = [
    "react",
    "react/jsx-runtime",
    "react/jsx-dev-runtime",
    "@cognia/plugin-sdk",
    "@cognia/plugin-ui",
    "lucide-react",
    ...Object.keys(sdk.exports ?? {})
      .filter((entry) => !EXCLUDED_SDK_EXPORTS.has(entry))
      .map((entry) => `@cognia/plugin-sdk/${entry.slice(2)}`),
  ]
  const styleContract = createPluginStyleContract(root)
  const styleContractSha256 = valueSha256({
    styleContract: {
      schema: styleContract.schema,
      css: styleContract.css,
      hostVariables: styleContract.hostVariables,
    },
    stylesheetRuntimeSha256: sha256(
      fs.readFileSync(path.join(root, "lib/plugin/styles/plugin-stylesheet.ts"))
    ),
  })
  const identity = {
    sdkVersion: sdk.version,
    uiVersion: ui.version,
    contractVersion: catalog.contractVersion,
    catalogSha256: valueSha256(catalog),
    sharedModulesSha256: hashFiles([
      "lib/plugin/core/shared-modules.ts",
      "lib/plugin/core/sdk-subpath-loaders.ts",
    ]),
    styleContractSha256,
    compilerContractSha256: valueSha256({ ...createPluginCompilerContract(root), inputs: [] }),
    witSha256: sha256(fs.readFileSync(path.join(root, "src-tauri/wit/cognia-plugin.wit"))),
    sdkSourceSha256: hashFiles(sdkFiles),
    uiSourceSha256: hashFiles(uiFiles),
    dependencies: readAuthoringDependencies(root, {
      sourceFiles: [...sdkRuntimeFiles, ...typeFiles, ...uiFiles, ...githubKitFiles],
      sharedModules,
    }),
    githubKitSourceSha256: hashFiles(githubKitFiles),
    sharedModules,
  }
  return identity
}

export function readHostAuthoringIdentity(root) {
  const identity = readHostAuthoringAbi(root)
  const pin = read(root, AUTHORING_KIT_PIN)
  if (canonicalJson(pin.authoring) !== canonicalJson(identity))
    fail(
      `Host authoring kit ABI mismatch (${describeAuthoringDifference(pin.authoring, identity)}); ` +
        "regenerate and validate the kit before updating its pin"
    )
  if (!/^[a-f0-9]{64}$/.test(pin.sha256 ?? "")) fail("invalid Host authoring kit pin")
  return { ...identity, kitSha256: pin.sha256 }
}

/**
 * Authoring identity for local source-lane artifact production without an explicit kit:
 * uses the pinned `kitSha256` only when the live ABI matches the pin, and otherwise
 * derives a content-addressed digest of the live ABI (never forging a stale pin digest).
 */
export function resolveHostAuthoringIdentity(root) {
  const identity = readHostAuthoringAbi(root)
  const pinFile = path.join(root, AUTHORING_KIT_PIN)
  if (fs.existsSync(pinFile)) {
    const pin = JSON.parse(fs.readFileSync(pinFile, "utf8"))
    if (
      /^[a-f0-9]{64}$/.test(pin.sha256 ?? "") &&
      canonicalJson(pin.authoring) === canonicalJson(identity)
    ) {
      return { ...identity, kitSha256: pin.sha256 }
    }
  }
  return { ...identity, kitSha256: valueSha256(identity) }
}

/**
 * Analyze a compiled CJS plugin chunk with lexical scoping.
 * Returns every literal `require(...)` specifier and every statically consumed
 * `(specifier -> Set<namedExport>)` across bindings and direct accesses.
 */
export function analyzePluginChunk(code) {
  const ts = moduleRequire("typescript")
  const sf = ts.createSourceFile("chunk.cjs", code, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS)
  const requires = new Set()
  const consumed = new Map()
  const addSym = (spec, sym) => {
    if (!sym || sym === "default" || sym === "__esModule") return
    if (!consumed.has(spec)) consumed.set(spec, new Set())
    consumed.get(spec).add(sym)
  }
  const literalRequireArg = (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "require" &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      return node.arguments[0].text
    }
    return null
  }
  const unwrapRequire = (node) => {
    if (!node) return null
    const direct = literalRequireArg(node)
    if (direct) return direct
    if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      return unwrapRequire(node.arguments[0])
    }
    return null
  }
  const collectBindingNames = (name, fn) => {
    if (ts.isIdentifier(name)) fn(name.text)
    else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
      for (const el of name.elements) {
        if (ts.isBindingElement(el)) collectBindingNames(el.name, fn)
      }
    }
  }
  const walk = (node, env) => {
    const directReq = literalRequireArg(node)
    if (directReq) requires.add(directReq)

    if (ts.isFunctionLike(node)) {
      const next = new Map(env)
      if (node.name && ts.isIdentifier(node.name)) next.delete(node.name.text)
      for (const p of node.parameters) collectBindingNames(p.name, (n) => next.delete(n))
      if (node.body) walk(node.body, next)
      return
    }
    if (ts.isCatchClause(node)) {
      const next = new Map(env)
      if (node.variableDeclaration)
        collectBindingNames(node.variableDeclaration.name, (n) => next.delete(n))
      walk(node.block, next)
      return
    }
    if (ts.isBlock(node) || ts.isSourceFile(node)) {
      const next = new Map(env)
      for (const stmt of node.statements) {
        if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name)
          next.delete(stmt.name.text)
        if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            const req = unwrapRequire(decl.initializer)
            if (req && ts.isIdentifier(decl.name)) {
              next.set(decl.name.text, req)
            } else if (req && ts.isObjectBindingPattern(decl.name)) {
              for (const el of decl.name.elements) {
                const prop = el.propertyName
                  ? ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName)
                    ? el.propertyName.text
                    : null
                  : ts.isIdentifier(el.name)
                    ? el.name.text
                    : null
                addSym(req, prop)
                collectBindingNames(el.name, (n) => next.delete(n))
              }
            } else {
              collectBindingNames(decl.name, (n) => next.delete(n))
            }
          }
        }
      }
      for (const stmt of node.statements) walk(stmt, next)
      return
    }
    if (ts.isPropertyAccessExpression(node)) {
      const spec = ts.isIdentifier(node.expression)
        ? env.get(node.expression.text)
        : unwrapRequire(node.expression)
      if (spec) addSym(spec, node.name.text)
    }
    if (
      ts.isElementAccessExpression(node) &&
      node.argumentExpression &&
      ts.isStringLiteral(node.argumentExpression)
    ) {
      const spec = ts.isIdentifier(node.expression)
        ? env.get(node.expression.text)
        : unwrapRequire(node.expression)
      if (spec) addSym(spec, node.argumentExpression.text)
    }
    ts.forEachChild(node, (child) => walk(child, env))
  }
  walk(sf, new Map())
  return { requires: [...requires].sort(), consumed }
}

function resolveTsSourceTarget(fromFile, specifier, root) {
  let base
  if (specifier.startsWith(".")) base = path.resolve(path.dirname(fromFile), specifier)
  else if (specifier.startsWith("@/")) base = path.join(root, specifier.slice(2))
  else if (specifier.startsWith("@cognia/")) {
    const [, pkg, ...rest] = specifier.split("/")
    const pkgDir = path.join(root, "packages", pkg)
    if (!fs.existsSync(pkgDir)) return null
    if (rest.length === 0) {
      const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"))
      const exp = pkgJson.exports?.["."]
      const entry =
        typeof exp === "string" ? exp : (exp?.["cognia-source"] ?? exp?.source ?? "./src/index.ts")
      base = path.resolve(pkgDir, entry)
    } else {
      base = path.join(pkgDir, "src", ...rest)
    }
  } else {
    return null
  }
  for (const candidate of [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.mjs`,
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
    base.replace(/\.js$/, ".ts"),
    base.replace(/\.js$/, ".tsx"),
  ]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate
  }
  return null
}

function collectModuleValueExports(filePath, root, ts, visited = new Set()) {
  const real = path.resolve(filePath)
  if (visited.has(real)) return new Set()
  visited.add(real)
  const code = fs.readFileSync(real, "utf8")
  const sf = ts.createSourceFile(
    real,
    code,
    ts.ScriptTarget.ES2022,
    false,
    real.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  )
  const out = new Set()
  const isExported = (node) => node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
  const collectBinding = (name) => {
    if (ts.isIdentifier(name)) out.add(name.text)
    else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
      for (const el of name.elements) if (ts.isBindingElement(el)) collectBinding(el.name)
    }
  }
  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt) && isExported(stmt)) {
      for (const decl of stmt.declarationList.declarations) collectBinding(decl.name)
    } else if (
      (ts.isFunctionDeclaration(stmt) ||
        ts.isClassDeclaration(stmt) ||
        ts.isEnumDeclaration(stmt)) &&
      isExported(stmt) &&
      stmt.name
    ) {
      out.add(stmt.name.text)
    } else if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly) {
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          if (!el.isTypeOnly) out.add(el.name.text)
        }
      } else if (stmt.exportClause && ts.isNamespaceExport(stmt.exportClause)) {
        out.add(stmt.exportClause.name.text)
      } else if (
        !stmt.exportClause &&
        stmt.moduleSpecifier &&
        ts.isStringLiteral(stmt.moduleSpecifier)
      ) {
        const target = resolveTsSourceTarget(real, stmt.moduleSpecifier.text, root)
        if (target) {
          for (const name of collectModuleValueExports(target, root, ts, visited)) out.add(name)
        }
      }
    }
  }
  return out
}

function readSdkRuntimeEntries(root, ts) {
  const configPath = path.join(root, "packages/plugin-sdk/tsup.config.ts")
  if (!fs.existsSync(configPath)) return {}
  const sf = ts.createSourceFile(
    configPath,
    fs.readFileSync(configPath, "utf8"),
    ts.ScriptTarget.ES2022,
    false,
    ts.ScriptKind.TS
  )
  const entries = {}
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue
    for (const decl of stmt.declarationList.declarations) {
      if (
        ts.isIdentifier(decl.name) &&
        decl.name.text === "runtimeEntries" &&
        decl.initializer &&
        ts.isObjectLiteralExpression(decl.initializer)
      ) {
        for (const prop of decl.initializer.properties) {
          if (
            ts.isPropertyAssignment(prop) &&
            (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) &&
            ts.isStringLiteral(prop.initializer)
          ) {
            entries[prop.name.text] = prop.initializer.text
          }
        }
      }
    }
  }
  return entries
}

/**
 * Read the Host's live runtime value export table for every shared module.
 * Returns `null` only in synthetic test roots that have no SDK package tree.
 */
export function readHostRuntimeExports(root) {
  const sdkPkgPath = path.join(root, "packages/plugin-sdk/package.json")
  if (!fs.existsSync(sdkPkgPath)) return null
  const ts = moduleRequire("typescript")
  const exportsMap = new Map()
  const sdkPkg = JSON.parse(fs.readFileSync(sdkPkgPath, "utf8"))
  const runtimeEntries = readSdkRuntimeEntries(root, ts)
  for (const [subpath, exp] of Object.entries(sdkPkg.exports ?? {})) {
    if (subpath === "./package.json" || subpath === "./testing") continue
    const specifier = subpath === "." ? "@cognia/plugin-sdk" : `@cognia/plugin-sdk/${subpath.slice(2)}`
    const targetPath =
      typeof exp === "string"
        ? exp
        : (exp?.["cognia-source"] ?? exp?.source ?? exp?.import ?? exp?.default)
    const entryKey = targetPath?.replace(/^\.\/dist\//, "").replace(/\.js$/, "")
    const srcRel = runtimeEntries[entryKey]
    const file = srcRel
      ? path.join(root, "packages/plugin-sdk", srcRel)
      : targetPath
        ? path.resolve(root, "packages/plugin-sdk", targetPath)
        : null
    if (file && fs.existsSync(file)) {
      exportsMap.set(specifier, collectModuleValueExports(file, root, ts))
    }
  }
  const uiSrc = path.join(root, "packages/plugin-ui/src/index.ts")
  if (fs.existsSync(uiSrc)) {
    exportsMap.set("@cognia/plugin-ui", collectModuleValueExports(uiSrc, root, ts))
  }
  const lucideCatalog = path.join(root, "lib/icons/lucide-catalog.generated.json")
  if (fs.existsSync(lucideCatalog)) {
    const parsed = JSON.parse(fs.readFileSync(lucideCatalog, "utf8"))
    exportsMap.set("lucide-react", new Set(Object.keys(parsed.exportNames ?? {})))
  }
  for (const reactSpec of ["react", "react/jsx-runtime", "react/jsx-dev-runtime"]) {
    exportsMap.set(reactSpec, new Set(Object.keys(moduleRequire(reactSpec))))
  }
  return exportsMap
}

function fail(message) {
  throw new Error(`Plugin artifact contract: ${message}`)
}
function object(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`invalid ${label}`)
  return value
}
function equal(actual, expected, label) {
  if (canonicalJson(actual) !== canonicalJson(expected)) fail(`${label} mismatch`)
}
function jsonFile(files, name) {
  const bytes = files.get(name)
  if (!bytes) fail(`missing ${name}`)
  try {
    return object(JSON.parse(bytes.toString()), name)
  } catch (error) {
    fail(`${name}: ${error.message}`)
  }
}
function sameKeys(actual, expected, label) {
  equal(Object.keys(actual).sort(), expected.slice().sort(), label)
}

function parseSemverTuple(raw) {
  if (typeof raw !== "string") return null
  const first = raw.trim().split(/\s+/)[0]
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+][\w.-]+)?$/.exec(first ?? "")
  if (!match) return null
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) }
}

/**
 * WASM contract patches before the current one. The Host runs a guest built against
 * any patch of its own minor (`HOST_API_VERSION` in `cognia-plugin-runtime`), so an
 * artifact set built against one of these stays usable. When the contract changes,
 * its previous text goes to `fixtures/wit/` and its digest here; the contract test
 * then proves the change only added to it. A breaking change empties the list.
 */
export const EARLIER_WIT_CONTRACTS = Object.freeze({
  "0.2.0": "0e295ecf5fdd8c61d317d51dd0aa212b58dedea924b0f288054c0f14ef49925c",
  "0.2.1": "ccd3b60e5c3d6b6163698aa66f460be848e47e452d95124f77ccde92802d77b5",
})

/**
 * Hard runtime ABI checks shared by all plugin artifacts regardless of Host source commit:
 * - WASM WIT interface must be the Host's or an earlier patch of it;
 * - compiler contract digest must match;
 * - contractVersion major must match;
 * - React runtime must share major.minor.
 */
export function verifyAuthoringCompatibility({ manifestAuthoring, hostAuthoring }) {
  const issues = []
  if (
    manifestAuthoring.witSha256 !== hostAuthoring.witSha256 &&
    !Object.values(EARLIER_WIT_CONTRACTS).includes(manifestAuthoring.witSha256)
  )
    issues.push("witSha256")
  if (manifestAuthoring.compilerContractSha256 !== hostAuthoring.compilerContractSha256)
    issues.push("compilerContractSha256")

  const actualContract = parseSemverTuple(manifestAuthoring.contractVersion)
  const expectedContract = parseSemverTuple(hostAuthoring.contractVersion)
  if (!actualContract || !expectedContract || actualContract.major !== expectedContract.major) {
    issues.push(
      `contractVersion ${manifestAuthoring.contractVersion} → ${hostAuthoring.contractVersion}`
    )
  }

  const actualReact = manifestAuthoring.dependencies?.react
  const expectedReact = hostAuthoring.dependencies?.react
  if (actualReact !== undefined || expectedReact !== undefined) {
    const a = parseSemverTuple(actualReact)
    const e = parseSemverTuple(expectedReact)
    if (!a || !e || a.major !== e.major || a.minor !== e.minor) {
      issues.push(`react ${actualReact ?? "(none)"} → ${expectedReact ?? "(none)"}`)
    }
  }

  if (issues.length > 0) fail(`authoring ABI mismatch (${issues.join(", ")})`)
}

export function assertArtifactIdentity(manifest) {
  object(manifest.source, "source identity")
  if (
    !/^[\w.-]+\/[\w.-]+$/.test(manifest.source.repository ?? "") ||
    !/^[a-f0-9]{40}$/.test(manifest.source.revision ?? "") ||
    !/^[a-f0-9]{64}$/.test(manifest.source.sourceTreeSha256 ?? "") ||
    !/^[a-f0-9]{64}$/.test(manifest.source.lockfileSha256 ?? "")
  )
    fail("invalid source identity")
  object(manifest.authoring, "authoring identity")
  for (const key of [
    "kitSha256",
    "catalogSha256",
    "sharedModulesSha256",
    "styleContractSha256",
    "compilerContractSha256",
    "witSha256",
    "sdkSourceSha256",
    "uiSourceSha256",
    "githubKitSourceSha256",
  ]) {
    if (!/^[a-f0-9]{64}$/.test(manifest.authoring[key] ?? "")) fail(`invalid authoring ${key}`)
  }
  const dependencies = object(manifest.authoring.dependencies, "authoring dependencies")
  for (const [name, version] of Object.entries(dependencies))
    if (!name || typeof version !== "string" || !version) fail("invalid authoring dependencies")
  for (const key of ["sdkVersion", "uiVersion", "contractVersion"]) {
    if (!/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(manifest.authoring[key] ?? ""))
      fail(`invalid authoring ${key}`)
  }
  object(manifest.profile, "profile identity")
  if (
    typeof manifest.profile.name !== "string" ||
    !/^[a-f0-9]{64}$/.test(manifest.profile.sha256 ?? "")
  )
    fail("invalid profile identity")
  if (!Array.isArray(manifest.inventory)) fail("missing release inventory")
  const ids = new Set(),
    directories = new Set()
  for (const entry of manifest.inventory) {
    if (
      !entry ||
      !/^[a-z0-9][a-z0-9._-]*$/.test(entry.id ?? "") ||
      !/^[a-z0-9][a-z0-9._-]*$/.test(entry.directory ?? "") ||
      !["frontend", "python", "wasm"].includes(entry.type) ||
      typeof entry.version !== "string" ||
      !entry.version ||
      !/^[a-f0-9]{64}$/.test(entry.manifestSha256 ?? "") ||
      ids.has(entry.id) ||
      directories.has(entry.directory)
    )
      fail("invalid or duplicate inventory identity")
    ids.add(entry.id)
    directories.add(entry.directory)
  }
}

function pathValues(value, expression) {
  const [head, ...tail] = expression.split(".")
  const values =
    head === "*"
      ? Object.values(value ?? {})
      : head.endsWith("[]")
        ? (value?.[head.slice(0, -2)] ?? [])
        : [value?.[head]]
  return values.flatMap((item) =>
    tail.length ? pathValues(item, tail.join(".")) : typeof item === "string" ? [item] : []
  )
}

function verifyManifestAgainstCatalog(plugin, id, contractCatalog) {
  if (Array.isArray(contractCatalog?.capabilities) && Array.isArray(plugin.capabilities)) {
    const validCapabilities = new Set(
      contractCatalog.capabilities.map((cap) => (typeof cap === "string" ? cap : cap?.id))
    )
    for (const capability of plugin.capabilities) {
      if (!validCapabilities.has(capability))
        fail(`unsupported capability ${id}/${capability}`)
    }
  }
  if (Array.isArray(contractCatalog?.permissions) && Array.isArray(plugin.permissions)) {
    const validPermissions = new Set(contractCatalog.permissions)
    for (const permission of plugin.permissions) {
      if (!validPermissions.has(permission))
        fail(`unsupported permission ${id}/${permission}`)
    }
  }
}

function verifyChunkCode({ requires, consumed }, { id, declaredModules, allowedModules, hostExports }) {
  for (const specifier of requires) {
    if (specifier.startsWith("@/")) fail(`host-private import ${id}/${specifier}`)
    if (specifier.startsWith(".") || isBuiltin(specifier)) continue
    if (!declaredModules.has(specifier)) fail(`undeclared shared module ${id}/${specifier}`)
    if (!allowedModules.has(specifier)) fail(`disallowed shared module ${id}/${specifier}`)
  }
  if (hostExports) {
    for (const [specifier, symbols] of consumed) {
      if (specifier.startsWith(".") || isBuiltin(specifier)) continue
      const available = hostExports.get(specifier)
      if (!available) fail(`missing host shared module ${id}/${specifier}`)
      for (const symbol of symbols) {
        if (!available.has(symbol)) fail(`missing host export ${id}/${specifier}#${symbol}`)
      }
    }
  }
}

function hostContract(root, { profile, authoring, contractCatalog, hostExports }) {
  return {
    profile: profile ?? readProductProfile(root),
    authoring: authoring ?? readHostAuthoringAbi(root),
    contractCatalog: contractCatalog ?? read(root, "packages/plugin-contract/contract/catalog.json"),
    hostExports: hostExports === undefined ? readHostRuntimeExports(root) : hostExports,
  }
}

// The dev wrapper owns the lease for the lifetime of Next. Do the two
// independent, parser-heavy jobs in short-lived processes so their TypeScript
// and YAML heaps can be reclaimed before the compiler starts.
if (import.meta.main && process.send) {
  process.once("message", ({ root, host, chunks }) => {
    try {
      process.send({ result: chunks ? chunks.map(analyzePluginChunk) : hostContract(root, host) })
    } catch (error) {
      process.send({ error })
    }
  })
}

function isolatedContractJob(input) {
  return new Promise((resolve, reject) => {
    const worker = fork(new URL(import.meta.url), [], {
      serialization: "advanced",
      // Most ASTs die after one file. Keep their nursery small while both
      // parsers run, without capping live data or changing the compiler heap.
      execArgv: ["--max-semi-space-size=1"],
    })
    let reply
    worker.once("message", (value) => {
      reply = value
    })
    worker.once("error", reject)
    worker.once("exit", (code) => {
      if (reply?.error) reject(reply.error)
      else if (code !== 0 || !reply?.result)
        reject(new Error(`Plugin verification worker exited with code ${code}`))
      else resolve(reply.result)
    })
    worker.send(input)
  })
}

async function analyzeVerifiedChunks(sections) {
  const chunks = new Set()
  const index = jsonFile(sections.builtinIndex, "")
  const add = (file) => {
    const bytes = sections.builtinChunks.get(file)
    if (bytes) chunks.add(bytes.toString("utf8"))
  }
  for (const [id, entry] of Object.entries(index.entries ?? {})) {
    const asset = entry?.asset
    add(`${id}/${asset?.sha256}.cjs`)
    for (const file of Object.keys(asset?.entryHashes ?? {})) {
      if (file !== entry?.manifest?.main && /\.[cm]?js$/.test(file)) add(`${id}/resources/${file}`)
    }
  }
  const sources = [...chunks]
  const facts = await isolatedContractJob({ chunks: sources })
  return new Map(sources.map((source, i) => [source, facts[i]]))
}

// Parse only bytes in the verified set. Lookup by the exact source string,
// never by a path or an on-disk receipt. The regular verifier still checks
// every declared entry and analyzes any code not covered by the prepass.
export async function verifyStagedPluginArtifactContract({ root, sections, development, ...host }) {
  const manifest = sections.manifest
  if (!development) {
    return verifyPluginArtifactContract({ manifest, sections, ...hostContract(root, host) })
  }
  const [inputs, facts] = await Promise.all([
    isolatedContractJob({ root, host }),
    analyzeVerifiedChunks(sections),
  ])
  return verifyContract(
    { manifest, sections, ...inputs },
    (code) => facts.get(code) ?? analyzePluginChunk(code)
  )
}

export function verifyPluginArtifactContract(inputs) {
  return verifyContract(inputs, analyzePluginChunk)
}

function verifyContract(
  { manifest, sections, profile, authoring, contractCatalog, hostExports },
  analyze
) {
  assertArtifactIdentity(manifest)
  if (
    profile?.schema !== 1 ||
    !Array.isArray(profile.browser) ||
    !Array.isArray(profile.companions)
  )
    fail("missing expected product profile")
  equal(manifest.profile, { name: profile.name, sha256: valueSha256(profile) }, "profile")
  verifyAuthoringCompatibility({ manifestAuthoring: manifest.authoring, hostAuthoring: authoring })
  const inventory = new Map(manifest.inventory.map((entry) => [entry.directory, entry]))
  const index = jsonFile(sections.builtinIndex, "")
  if (index.version !== 1) fail("unsupported browser catalog version")
  const entries = object(index.entries, "browser entries")
  sameKeys(
    entries,
    profile.browser.map((entry) => entry.id),
    "browser catalog membership"
  )
  const shared = object(index.sharedResources, "shared resources")
  sameKeys(shared, ["pdfWorker"], "shared resource membership")
  const worker = object(shared.pdfWorker, "PDF worker")
  const workerPath = `_shared/pdf.worker.${worker.sha256}.mjs`
  const workerBytes = sections.builtinChunks.get(workerPath)
  if (
    !/^[a-f0-9]{64}$/.test(worker.sha256 ?? "") ||
    worker.url !== `${BUILTIN_CHUNK_URL_PREFIX}/${workerPath}` ||
    !workerBytes ||
    sha256(workerBytes) !== worker.sha256
  )
    fail("shared PDF worker identity or resource")
  const allowedModules = new Set(
    (
      authoring.sharedModules ?? [
        "react",
        "react/jsx-runtime",
        "react/jsx-dev-runtime",
        "@cognia/plugin-sdk",
        "@cognia/plugin-ui",
        "lucide-react",
      ]
    ).filter((specifier) => !EXCLUDED_SHARED_MODULES.has(specifier))
  )
  const preboot = {}
  const browserChunks = new Set([workerPath])
  const browserResourcePrefixes = []
  for (const { directory, id } of profile.browser) {
    const entry = object(entries[id], `browser ${id}`)
    const plugin = object(entry.manifest, `manifest ${id}`)
    if (
      inventory.get(directory)?.id !== id ||
      plugin.id !== id ||
      plugin.type !== "frontend" ||
      plugin.version !== inventory.get(directory)?.version ||
      entry.path !== `builtin://${id}`
    )
      fail(`browser identity ${id}`)
    verifyManifestAgainstCatalog(plugin, id, contractCatalog)
    const resourcePrefix = `${id}/resources/`
    equal(
      jsonFile(sections.builtinChunks, `${resourcePrefix}plugin.json`),
      plugin,
      `resource manifest ${id}`
    )
    if (valueSha256(plugin) !== inventory.get(directory).manifestSha256)
      fail(`inventory manifest ${id}`)
    const asset = object(entry.asset, `asset ${id}`)
    const chunk = `${id}/${asset.sha256}.cjs`
    browserChunks.add(chunk)
    browserResourcePrefixes.push(resourcePrefix)
    if (
      asset.url !== `${BUILTIN_CHUNK_URL_PREFIX}/${chunk}` ||
      !sections.builtinChunks.has(chunk) ||
      sha256(sections.builtinChunks.get(chunk)) !== asset.sha256 ||
      asset.resourcesUrl !== `${BUILTIN_CHUNK_URL_PREFIX}/${id}/resources/`
    )
      fail(`chunk identity ${id}`)
    assertSetRelativePath(plugin.main)
    if (
      !sections.builtinChunks
        .get(`${resourcePrefix}${plugin.main}`)
        ?.equals(sections.builtinChunks.get(chunk))
    )
      fail(`main resource ${id}`)
    if (plugin.styles) {
      assertSetRelativePath(plugin.styles)
      const css = sections.builtinChunks.get(`${resourcePrefix}${plugin.styles}`)
      if (!css || entry.bundledStyles !== css.toString()) fail(`stylesheet ${id}`)
    }
    if (
      !Array.isArray(asset.sharedModules) ||
      asset.sharedModules.some((name) => !allowedModules.has(name))
    )
      fail(`shared modules ${id}`)
    const declaredModules = new Set(asset.sharedModules)
    verifyChunkCode(analyze(sections.builtinChunks.get(chunk).toString("utf8")), {
      id,
      declaredModules,
      allowedModules,
      hostExports,
    })
    for (const field of contractCatalog?.pathFields ?? []) {
      if (field.path.startsWith("nodeRuntime.") || field.kind === "contained-only") continue
      for (const relative of pathValues(plugin, field.path)) {
        if (field.sentinels?.includes(relative)) continue
        assertSetRelativePath(relative)
        const resource = `${resourcePrefix}${relative}`
        if (
          field.kind === "directory"
            ? ![...sections.builtinChunks.keys()].some((key) => key.startsWith(`${resource}/`))
            : !sections.builtinChunks.has(resource)
        )
          fail(`declared resource ${id}/${relative}`)
        if (
          field.runtime === "javascript" &&
          asset.entryHashes?.[relative] !== sha256(sections.builtinChunks.get(resource))
        )
          fail(`missing entry integrity ${id}/${relative}`)
      }
    }
    for (const [relative, digest] of Object.entries(asset.entryHashes ?? {})) {
      assertSetRelativePath(relative)
      const bytes = sections.builtinChunks.get(`${resourcePrefix}${relative}`)
      if (!bytes || sha256(bytes) !== digest) fail(`entry resource ${id}/${relative}`)
      if (relative !== plugin.main && /\.[cm]?js$/.test(relative)) {
        verifyChunkCode(analyze(bytes.toString("utf8")), {
          id: `${id}/${relative}`,
          declaredModules,
          allowedModules,
          hostExports,
        })
      }
    }
    const fields = Object.fromEntries(
      ["dexie", "characterPacks"]
        .filter((key) => plugin[key] !== undefined)
        .map((key) => [key, plugin[key]])
    )
    if (Object.keys(fields).length) preboot[id] = { version: plugin.version, ...fields }
  }
  for (const relative of sections.builtinChunks.keys()) {
    if (
      browserChunks.has(relative) ||
      browserResourcePrefixes.some((prefix) => relative.startsWith(prefix))
    )
      continue
    fail(`unowned browser payload ${relative}`)
  }
  equal(
    jsonFile(sections.prebootManifests, ""),
    { version: 1, plugins: preboot },
    "preboot projection"
  )
  const desktop = object(jsonFile(sections.desktopCatalog, "").entries, "desktop entries")
  const expectedDesktop = [
    ...Object.entries(profile.desktop ?? {}).map(([directory, entry]) => ({
      directory,
      id: entry.id,
    })),
    ...profile.companions,
  ]
  equal(
    profile.companions,
    profile.browser.filter(({ id }) => entries[id].manifest.nodeRuntime),
    "runtime companion selection"
  )
  sameKeys(
    desktop,
    expectedDesktop.map((entry) => entry.directory),
    "desktop catalog membership"
  )
  const listedDesktop = new Set()
  for (const { directory, id } of expectedDesktop) {
    const entry = object(desktop[directory], `desktop ${directory}`)
    const plugin = jsonFile(sections.desktopPlugins, `${directory}/plugin.json`)
    if (
      entry.id !== id ||
      plugin.id !== id ||
      entry.version !== plugin.version ||
      inventory.get(directory)?.id !== id ||
      inventory.get(directory)?.version !== plugin.version ||
      inventory.get(directory)?.manifestSha256 !== valueSha256(plugin)
    )
      fail(`desktop identity ${directory}`)
    verifyManifestAgainstCatalog(plugin, id, contractCatalog)
    if (!Array.isArray(entry.files) || !entry.files.some((file) => file.path === "plugin.json"))
      fail(`desktop file list ${directory}`)
    if (plugin.nodeRuntime) {
      const runtime = object(plugin.nodeRuntime, `desktop runtime ${directory}`)
      assertSetRelativePath(runtime.directory)
      assertSetRelativePath(runtime.entry)
      for (const required of [
        "package.json",
        "pnpm-lock.yaml",
        "pnpm-workspace.yaml",
        runtime.entry,
      ]) {
        const relative = `${runtime.directory}/${required}`
        if (!entry.files.some((file) => file.path === relative))
          fail(`desktop runtime resource ${directory}/${relative}`)
      }
    }
    for (const field of contractCatalog?.pathFields ?? []) {
      if (field.path.startsWith("nodeRuntime.") || field.kind === "contained-only") continue
      const values = pathValues(plugin, field.path)
      if (field.requiredFor?.includes(plugin.type) && !values.length)
        fail(`desktop missing ${directory}/${field.path}`)
      for (const relative of values) {
        if (field.sentinels?.includes(relative)) continue
        assertSetRelativePath(relative)
        if (
          field.kind === "directory"
            ? !entry.files.some((file) => file.path.startsWith(`${relative}/`))
            : !entry.files.some((file) => file.path === relative)
        )
          fail(`desktop declared resource ${directory}/${relative}`)
      }
    }
    for (const file of entry.files) {
      assertSetRelativePath(file.path)
      const relative = `${directory}/${file.path}`,
        bytes = sections.desktopPlugins.get(relative)
      if (
        listedDesktop.has(relative) ||
        !bytes ||
        bytes.length !== file.bytes ||
        sha256(bytes) !== file.sha256
      )
        fail(`desktop file ${relative}`)
      listedDesktop.add(relative)
    }
  }
  sameKeys(
    Object.fromEntries([...sections.desktopPlugins.keys()].map((key) => [key, true])),
    [...listedDesktop],
    "desktop payload membership"
  )
  for (const relative of sections.pluginIcons.keys()) {
    if (!manifest.inventory.some((entry) => relative.startsWith(`${entry.id}/`)))
      fail(`unowned icon ${relative}`)
  }
  return manifest
}
