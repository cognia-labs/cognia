#!/usr/bin/env node
/** Read-only checkout census. Reading Cargo metadata is opt-in. */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"

const digest = (value) => (typeof value === "string" && /^[a-f0-9]{64}$/.test(value) ? value : null)
const bytes = () => ({ files: 0, bytes: 0, uniqueBytes: 0, allocatedBytes: 0, latestMtimeMs: null })

// The staging lease reader removes dead records. A census must leave even torn
// records intact and must never infer ownership from a PID alone.
function readerStatus(record) {
  if (
    record?.windowsJob ||
    record?.unconfirmedFamily ||
    !Number.isSafeInteger(record?.pid) ||
    record.pid <= 0
  )
    return "unknown"
  try {
    process.kill(record.processGroup && process.platform !== "win32" ? -record.pid : record.pid, 0)
    return "observed"
  } catch (error) {
    return error.code === "ESRCH" ? "not-observed" : "unknown"
  }
}

// Attribute repeated flags within one profile. A different profile or target
// triple can reuse the same hash. Keep paths, env values and raw flags private.
function cargoInspector(root) {
  const variants = {
    fingerprints: 0,
    distinctRustflagSets: 0,
    repeatedTokioUnstable: 0,
    unreadableMetadata: 0,
    manifestOrigins: { checkout: 0, nested: 0, external: 0 },
    directAllocatedBytes: 0,
    incrementalAllocatedBytes: 0,
    linkedSessions: 0,
  }
  const flagSets = new Set()
  const repeated = new Set()
  const allocations = new Map()
  const links = new Map()
  const sessions = new Map()
  return {
    inspect(file, section, parts, info) {
      const name = parts.at(-1)
      const hash = /-([a-f0-9]{16})(?:\.|$)/.exec(parts[0])?.[1]
      const fingerprint = section === ".fingerprint" && name.endsWith(".json")
      if (hash && (fingerprint || (section === "deps" && name.endsWith(".d")))) {
        try {
          if (info.size > 1048576n) throw new Error("Oversized Cargo metadata")
          const source = fs.readFileSync(file, "utf8")
          if (fingerprint) {
            const { rustflags } = JSON.parse(source)
            if (!Array.isArray(rustflags) || !rustflags.every((arg) => typeof arg === "string")) {
              throw new Error("Invalid Cargo fingerprint")
            }
            flagSets.add(JSON.stringify(rustflags))
            variants.fingerprints++
            const flags = rustflags.filter(
              (arg, i) =>
                arg === "--cfg=tokio_unstable" ||
                (arg === "tokio_unstable" && rustflags[i - 1] === "--cfg")
            )
            if (flags.length > 1) repeated.add(hash)
          } else {
            const manifest = /^# env-dep:CARGO_MANIFEST_DIR=(.+)$/m.exec(source)?.[1]
            if (manifest && path.isAbsolute(manifest)) {
              const relative = path.relative(root, manifest).split(path.sep).join("/")
              if (relative === ".." || relative.startsWith("../") || path.isAbsolute(relative))
                variants.manifestOrigins.external++
              else if (/\/(?:crates\/[^/]+|src-tauri)$/.test(relative))
                variants.manifestOrigins.nested++
              else variants.manifestOrigins.checkout++
            }
          }
        } catch {
          variants.unreadableMetadata++
        }
      }
      const inode = info.nlink > 1n ? `${info.dev}:${info.ino}` : null
      const size = Number(info.blocks) * 512
      // Sorted traversal visits deps before incremental. Count the linked
      // object there once, and classify the rest of its specific s-* session.
      if (section === "incremental" && parts.length >= 3) {
        const id = `${parts[0]}/${parts[1]}`
        if (!sessions.has(id)) sessions.set(id, { hashes: new Set(), bytes: 0 })
        const session = sessions.get(id)
        if (inode && links.has(inode)) {
          const owner = links.get(inode)
          if (owner) session.hashes.add(owner)
        } else {
          session.bytes += size
          if (inode) links.set(inode, null)
        }
      } else if (hash && ["deps", "build", ".fingerprint"].includes(section)) {
        if (inode && links.has(inode)) return
        if (inode) links.set(inode, hash)
        allocations.set(hash, (allocations.get(hash) ?? 0) + size)
      }
    },
    finish() {
      variants.distinctRustflagSets = flagSets.size
      variants.repeatedTokioUnstable = repeated.size
      for (const hash of repeated) variants.directAllocatedBytes += allocations.get(hash) ?? 0
      for (const { hashes, bytes } of sessions.values()) {
        if (hashes.size && [...hashes].every((hash) => repeated.has(hash))) {
          variants.linkedSessions++
          variants.incrementalAllocatedBytes += bytes
        }
      }
      return variants
    },
  }
}

export function buildFootprint(checkout, { cargoVariants = false } = {}) {
  const root = path.resolve(checkout)
  if (!fs.statSync(root).isDirectory()) throw new Error("Expected a checkout directory")
  const total = bytes()
  const links = new Map()
  let skippedLinks = 0
  let unavailable = 0

  // Count one inode per reporting scope. A linked executable appears in both
  // profile reports but only once in the checkout total.
  function count(stat, ...scopes) {
    const size = Number(stat.size)
    const modified = Number(stat.mtimeMs)
    let seen
    if (stat.nlink > 1n) {
      const key = `${stat.dev}:${stat.ino}`
      if (!links.has(key)) links.set(key, new Set())
      seen = links.get(key)
    }
    for (const scope of [total, ...scopes]) {
      scope.files++
      scope.bytes += size
      scope.latestMtimeMs = Math.max(scope.latestMtimeMs, modified)
      if (seen?.has(scope)) continue
      seen?.add(scope)
      scope.uniqueBytes += size
      scope.allocatedBytes += Number(stat.blocks) * 512
    }
  }

  function stat(file) {
    try {
      const info = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })
      if (info?.isSymbolicLink()) skippedLinks++
      else return info
    } catch (error) {
      if (!["EACCES", "EPERM", "ENOTDIR"].includes(error.code)) throw error
      unavailable++
    }
  }

  function names(directory) {
    try {
      return fs.readdirSync(directory).sort()
    } catch (error) {
      if (!["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(error.code)) throw error
      unavailable++
      return []
    }
  }

  function walk(directory, visit, prefix = "") {
    for (const name of names(directory)) {
      const file = path.join(directory, name)
      const info = stat(file)
      if (info?.isDirectory()) walk(file, visit, prefix + name + "/")
      else if (info?.isFile()) visit(prefix + name, info, file)
    }
  }

  function scan(dir, visit) {
    if (stat(dir)?.isDirectory()) walk(dir, visit)
  }

  const cargo = { total: bytes(), profiles: Object.create(null) }
  const inspectors = new Map()
  scan(path.join(root, "target"), (relative, info, file) => {
    const parts = relative.split("/")
    const profiles = ["debug", "dev-full", "release"]
    const profile = profiles.includes(parts[0])
      ? parts[0]
      : profiles.includes(parts[1])
        ? parts.slice(0, 2).join("/")
        : "other"
    const scope = (cargo.profiles[profile] ??= {
      total: bytes(),
      deps: bytes(),
      build: bytes(),
      incremental: {
        total: bytes(),
        depGraph: bytes(),
        queryCache: bytes(),
        workProducts: bytes(),
        other: bytes(),
      },
    })
    const offset = profile.includes("/") ? 2 : 1
    const section = profile === "other" ? null : parts[offset]
    if (cargoVariants && profile !== "other") {
      if (!inspectors.has(scope)) inspectors.set(scope, cargoInspector(root))
      inspectors.get(scope).inspect(file, section, parts.slice(offset + 1), info)
    }
    const groups = [cargo.total, scope.total]
    if (section === "incremental") {
      const kind =
        {
          "dep-graph.bin": "depGraph",
          "query-cache.bin": "queryCache",
          "work-products.bin": "workProducts",
        }[parts.at(-1)] ?? "other"
      groups.push(scope.incremental.total, scope.incremental[kind])
    } else if (section === "deps" || section === "build") groups.push(scope[section])
    count(info, ...groups)
  })
  for (const [scope, inspector] of inspectors) scope.variants = inspector.finish()

  function nextTree(name) {
    const tree = {
      total: bytes(),
      dev: bytes(),
      devLockFile: false,
      buildLockFile: false,
      static: bytes(),
      server: bytes(),
      sourceMaps: bytes(),
      javaScript: bytes(),
      cache: bytes(),
      turbopack: bytes(),
      webpack: bytes(),
      temporaryPacks: bytes(),
      webpackIndexes: 0,
      webpackDirectories: {},
    }
    scan(path.join(root, name), (relative, info) => {
      const scopes = [tree.total]
      if (relative === "dev/lock") tree.devLockFile = true
      if (relative === "lock") tree.buildLockFile = true
      if (relative.startsWith("dev/")) scopes.push(tree.dev)
      if (/^(dev\/)?cache\//.test(relative)) {
        scopes.push(tree.cache)
        if (relative.includes("cache/turbopack/")) scopes.push(tree.turbopack)
        if (relative.includes("cache/webpack/")) {
          scopes.push(tree.webpack)
          const dir = path.posix.dirname(relative)
          const group = (tree.webpackDirectories[dir] ??= {
            hasIndex: false,
            temporaryPacks: bytes(),
          })
          if (relative.endsWith(".pack.gz_")) scopes.push(tree.temporaryPacks, group.temporaryPacks)
          if (relative.endsWith("/index.pack.gz")) {
            tree.webpackIndexes++
            group.hasIndex = true
          }
        }
      } else if (relative.startsWith("dev/")) {
        if (relative.startsWith("dev/static/")) scopes.push(tree.static)
        if (relative.startsWith("dev/server/")) scopes.push(tree.server)
        if (relative.endsWith(".map")) scopes.push(tree.sourceMaps)
        if (/\.[cm]?js$/.test(relative)) scopes.push(tree.javaScript)
      }
      count(info, ...scopes)
    })
    return tree
  }
  const next = { web: nextTree(".next"), mobile: nextTree(".next-mobile-dev") }

  const plugins = {
    total: bytes(),
    pin: null,
    current: null,
    receipt: null,
    readers: [],
    releases: {},
    sets: {},
    reviewBytes: null,
  }
  const debug = { total: bytes(), logs: bytes(), sandboxes: bytes(), sessionFile: false }
  const cache = path.join(root, ".cache")
  const integrations = path.join(root, "integrations")
  const skippedBeforePlugins = skippedLinks + unavailable
  let uncertain = false
  function metadata(file) {
    if (!stat(file)?.isFile()) return null
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"))
    } catch {
      uncertain = true
      return null
    }
  }
  if (stat(integrations)?.isDirectory()) {
    const pin = metadata(path.join(integrations, "cognia-plugins.json"))
    plugins.pin = {
      tag: /^v[\d.]+$/.test(pin?.tag) ? pin.tag : null,
      release: digest(pin?.archive?.sha256),
      set: digest(pin?.set?.manifestSha256),
    }
  }
  if (stat(cache)?.isDirectory()) {
    const access = path.join(cache, "plugin-artifact-access")
    if (stat(access)?.isDirectory()) {
      for (const file of names(access)) {
        if (file === "receipt.json") {
          plugins.receipt = digest(metadata(path.join(access, file))?.artifactSha256)
          if (!plugins.receipt) uncertain = true
        }
        if (/^\.reader-.*\.pending$/.test(file)) uncertain = true
        if (!/^reader-.*\.json$/.test(file)) continue
        const lease = metadata(path.join(access, file))
        const artifactSha256 = digest(lease?.artifactSha256)
        const status = readerStatus(lease)
        if (!artifactSha256 || status === "unknown") uncertain = true
        plugins.readers.push({ artifactSha256, status })
      }
    }
    let reviewBytes = 0
    for (const type of ["releases", "sets"]) {
      const directory = path.join(cache, "plugin-artifact-" + type)
      if (!stat(directory)?.isDirectory()) continue
      const ids = names(directory)
      const release = type === "releases"
      if (release && ids.includes("current")) {
        try {
          const target = fs.readlinkSync(path.join(directory, "current"))
          const relative = path.relative(directory, path.resolve(directory, target))
          plugins.current = digest(relative.split(path.sep)[0])
        } catch {
          uncertain = true
        }
        if (!plugins.current) uncertain = true
      }
      for (const id of ids.filter(digest)) {
        const references = []
        if (id === (release ? plugins.pin?.release : plugins.pin?.set)) references.push("pin")
        if (release && id === plugins.current) references.push("current")
        if (!release && id === plugins.receipt) references.push("receipt")
        if (!release && plugins.readers.some((reader) => reader.artifactSha256 === id))
          references.push("reader")
        const generation = { ...bytes(), references }
        plugins[type][id] = generation
        scan(path.join(directory, id), (_, info) => {
          count(info, plugins.total, generation)
          if (!references.length && info.nlink === 1n) reviewBytes += Number(info.size)
        })
      }
    }
    if (
      plugins.pin?.release &&
      plugins.pin?.set &&
      !uncertain &&
      skippedLinks + unavailable === skippedBeforePlugins
    )
      plugins.reviewBytes = reviewBytes

    scan(path.join(cache, "tauri-agent-debug"), (relative, info) => {
      const scopes = [debug.total]
      if (relative === "session.json") debug.sessionFile = true
      if (relative.endsWith(".log")) scopes.push(debug.logs)
      if (relative.split("/")[1] === "home") scopes.push(debug.sandboxes)
      count(info, ...scopes)
    })
  }
  return {
    schemaVersion: 1,
    readOnly: true,
    measuredAt: new Date().toISOString(),
    total,
    cargo,
    next,
    plugins,
    debug,
    skippedLinks,
    unavailable,
    notes: [
      "Checkout target, Next output, plugin generations and Tauri debug files only. Directory entries and symlinks excluded.",
      "bytes counts paths. uniqueBytes and allocatedBytes count each inode once per scope. Shared blocks and links outside a scope may remain.",
      "Scopes overlap. Cargo debug can include dev, test and check. Latest modification does not establish last use.",
      ...(cargoVariants
        ? [
            "Cargo variants attribute files and linked incremental sessions to repeated tokio_unstable flags. These are not reclaimable-size estimates. Manifest counts cover dep-info files recording CARGO_MANIFEST_DIR.",
          ]
        : []),
      "Locks and session files do not establish activity. Reader status is a point-in-time PID observation. No caches or leases are changed.",
      "Temporary packs and plugin reviewBytes require manual review. The estimate excludes linked files and all referenced generations. Null indicates uncertainty.",
    ],
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      root: { type: "string" },
      json: { type: "boolean" },
      "cargo-variants": { type: "boolean" },
      "cargo-max-mib": { type: "string" },
    },
  })
  const checkout = values.root ?? fileURLToPath(new URL("../..", import.meta.url))
  const limit = values["cargo-max-mib"]
  const maxBytes = Number(limit) * 1024 * 1024
  if (limit !== undefined && (!/^\d+$/.test(limit) || !Number.isSafeInteger(maxBytes))) {
    throw new Error(
      "--cargo-max-mib expects a nonnegative whole MiB limit within the safe byte range"
    )
  }
  const report = buildFootprint(checkout, { cargoVariants: values["cargo-variants"] })
  if (limit !== undefined) {
    const exceeded = report.cargo.total.allocatedBytes > maxBytes
    report.cargo.budget = { maxBytes, exceeded }
    if (exceeded) process.exitCode = 1
  }
  console.log(JSON.stringify(report, null, 2))
}
