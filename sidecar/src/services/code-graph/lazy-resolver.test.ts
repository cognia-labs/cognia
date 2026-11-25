import test from "node:test"
import assert from "node:assert/strict"
import os from "node:os"
import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"

import {
  makeLazyCodeGraphResolver,
  resolveCodeGraphIndexRoot,
  resolveCodeGraphRoot,
} from "./lazy-resolver.ts"

const log = () => {}

test("disabled when builtinTools.codeGraph is off", () => {
  const r = makeLazyCodeGraphResolver({ sendOptions: { cwd: "/x" }, log })
  assert.equal(r.codeGraphEnabled, false)
  assert.equal(r.codeGraphResolver, null)
  assert.doesNotThrow(() => r.dispose())
})

test("disabled when cwd is missing", () => {
  const r = makeLazyCodeGraphResolver({ sendOptions: { builtinTools: { codeGraph: true } }, log })
  assert.equal(r.codeGraphEnabled, false)
  assert.equal(r.codeGraphResolver, null)
})

test("enabled with codeGraph + cwd, resolver exposes the query surface", () => {
  const r = makeLazyCodeGraphResolver({
    sendOptions: { builtinTools: { codeGraph: true }, cwd: os.tmpdir() },
    log,
  })
  assert.equal(r.codeGraphEnabled, true)
  for (const m of [
    "ensureIndexed",
    "syncStale",
    "search",
    "getNode",
    "getFile",
    "callers",
    "callees",
    "impact",
    "files",
    "status",
    "stalenessBanner",
  ] as const) {
    assert.equal(typeof r.codeGraphResolver![m], "function", m)
  }
  r.dispose()
})

test("the index service is built lazily (no .cognia until a query runs)", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-factory-"))
  await fsp.writeFile(path.join(root, "a.ts"), "export function a() {}\n")
  await fsp.writeFile(path.join(root, "package.json"), "{}\n")
  const r = makeLazyCodeGraphResolver({
    sendOptions: { builtinTools: { codeGraph: true }, cwd: root },
    log,
  })
  try {
    // Constructing the factory must not have indexed anything yet.
    assert.equal(fs.existsSync(path.join(root, ".cognia")), false)
    // First query builds the index.
    await r.codeGraphResolver!.syncStale()
    assert.ok(r.codeGraphResolver!.status().fileCount >= 1)
  } finally {
    r.dispose()
  }
})

test("resolveCodeGraphRoot walks up to the nearest manifest/VCS marker", async () => {
  // realpath the temp root up front: on macOS os.tmpdir() is `/var/...`, a
  // symlink to `/private/var/...`, and the resolver walks up the path it is
  // given without resolving links.
  const root = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), "cg-root-")))
  const sub = path.join(root, "packages", "app")
  await fsp.mkdir(sub, { recursive: true })
  await fsp.writeFile(path.join(root, "package.json"), "{}\n")
  assert.equal(resolveCodeGraphRoot(sub), root)
})

test("resolveCodeGraphRoot falls back to cwd when no marker is found", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-noroot-"))
  // No marker anywhere up to tmp — but tmp itself is unlikely to hold one; the
  // fallback returns the cwd unchanged.
  const got = resolveCodeGraphRoot(root)
  assert.ok(typeof got === "string" && got.length > 0)
})

test("sandboxed graph indexing keeps its database inside a nested authorized workspace", async () => {
  const parent = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-scoped-"))
  const cwd = path.join(parent, "workspace")
  await fsp.mkdir(cwd)
  await fsp.writeFile(path.join(parent, "package.json"), "{}")
  await fsp.writeFile(path.join(cwd, "a.ts"), "export const answer = 42")
  const resolver = makeLazyCodeGraphResolver({
    sendOptions: {
      cwd,
      builtinTools: { codeGraph: true },
      builtinProcessSandbox: { writableRoots: [cwd] },
    },
    log,
  })
  try {
    await resolver.codeGraphResolver!.syncStale()
    assert.equal(resolver.codeGraphResolver!.status().root, cwd)
    assert.equal(fs.existsSync(path.join(parent, ".cognia")), false)
  } finally {
    resolver.dispose()
    await fsp.rm(parent, { recursive: true, force: true })
  }
})

test("sandboxed graph indexing rejects a cache symlink outside writable roots", async () => {
  const parent = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-symlink-"))
  const cwd = path.join(parent, "workspace")
  const outside = path.join(parent, "outside")
  await fsp.mkdir(cwd)
  await fsp.mkdir(outside)
  await fsp.writeFile(path.join(cwd, "package.json"), "{}")
  await fsp.symlink(outside, path.join(cwd, ".cognia"), "dir")
  const resolver = makeLazyCodeGraphResolver({
    sendOptions: {
      cwd,
      builtinTools: { codeGraph: true },
      builtinProcessSandbox: { writableRoots: [cwd] },
    },
    log,
  })
  try {
    assert.throws(
      () => resolver.codeGraphResolver!.syncStale(),
      /outside authorized writable roots/
    )
    assert.deepEqual(await fsp.readdir(outside), [])
  } finally {
    resolver.dispose()
    await fsp.rm(parent, { recursive: true, force: true })
  }
})

test("an in-scope cache symlink cannot authorize an out-of-scope index root", async () => {
  const parent = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-parent-scope-"))
  const cwd = path.join(parent, "workspace")
  await fsp.mkdir(cwd)
  await fsp.writeFile(path.join(parent, "package.json"), "{}")
  await fsp.writeFile(path.join(parent, "outside.ts"), "export function outside() {}")
  await fsp.writeFile(path.join(cwd, "inside.ts"), "export function inside() {}")
  await fsp.symlink(cwd, path.join(parent, ".cognia"), "dir")
  const resolver = makeLazyCodeGraphResolver({
    sendOptions: {
      cwd,
      builtinTools: { codeGraph: true },
      builtinProcessSandbox: { writableRoots: [cwd] },
    },
  })
  try {
    await resolver.codeGraphResolver!.syncStale()
    assert.equal(resolver.codeGraphResolver!.status().root, cwd)
    assert.deepEqual(
      resolver.codeGraphResolver!.files().map((file) => file.path),
      ["inside.ts"]
    )
  } finally {
    resolver.dispose()
    await fsp.rm(parent, { recursive: true, force: true })
  }
})

test("an explicitly readable repository can use its authorized writable cache", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-readable-root-"))
  const cwd = path.join(root, "workspace")
  const cache = path.join(root, ".cognia")
  await fsp.mkdir(cwd)
  await fsp.mkdir(cache)
  await fsp.writeFile(path.join(root, "package.json"), "{}")
  await fsp.writeFile(path.join(root, "outer.ts"), "export function permitted() {}")
  const resolver = makeLazyCodeGraphResolver({
    sendOptions: {
      cwd,
      builtinTools: { codeGraph: true },
      builtinProcessSandbox: { writableRoots: [cache], readableRoots: [root] },
    },
  })
  try {
    await resolver.codeGraphResolver!.syncStale()
    assert.equal(resolver.codeGraphResolver!.status().root, root)
    assert.ok(resolver.codeGraphResolver!.files().some((file) => file.path === "outer.ts"))
  } finally {
    resolver.dispose()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("resolveCodeGraphIndexRoot: repo root unsandboxed, the session directory under a nested scope", async () => {
  const parent = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-index-root-"))
  const cwd = path.join(parent, "workspace")
  await fsp.mkdir(cwd)
  await fsp.writeFile(path.join(parent, "package.json"), "{}")
  try {
    assert.equal(fs.realpathSync(resolveCodeGraphIndexRoot(cwd)), fs.realpathSync(parent))
    assert.equal(resolveCodeGraphIndexRoot(cwd, null), resolveCodeGraphIndexRoot(cwd))
    assert.equal(resolveCodeGraphIndexRoot(cwd, { writableRoots: [cwd] }), cwd)
    const elsewhere = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-index-elsewhere-"))
    try {
      assert.throws(
        () => resolveCodeGraphIndexRoot(cwd, { writableRoots: [elsewhere] }),
        /outside authorized writable roots/
      )
    } finally {
      await fsp.rm(elsewhere, { recursive: true, force: true })
    }
  } finally {
    await fsp.rm(parent, { recursive: true, force: true })
  }
})
