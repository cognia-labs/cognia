import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import {
  MAX_PRECACHE_ASSET_BYTES,
  PRECACHE_PUBLIC_FILES,
  publicPrecacheEntries,
  readPrecacheManifest,
  removeStaleServiceWorker,
  verifyExportPrecache,
} from "./sw-precache-policy.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const script = path.join(root, "scripts/build/sw-precache-policy.mjs")

async function scratch(run) {
  const directory = await mkdtemp(path.join(tmpdir(), "cognia-sw-precache-"))
  try {
    return await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function put(directory, file, contents) {
  const target = path.join(directory, file)
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, contents)
}

test("the offline shell lists offline.html, what it shows and the manifest icons", () => {
  assert.ok(PRECACHE_PUBLIC_FILES.includes("offline.html"))
  const offline = fs.readFileSync(path.join(root, "public/offline.html"), "utf8")
  for (const [, src] of offline.matchAll(/\bsrc="\/([^"]+)"/g)) {
    assert.ok(PRECACHE_PUBLIC_FILES.includes(src), `offline.html shows /${src}`)
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "public/manifest.webmanifest"), "utf8"))
  const icons = [manifest, ...manifest.shortcuts]
    .flatMap((entry) => entry.icons)
    .map(({ src }) => src.slice(1))
  assert.ok(icons.length > 0)
  for (const icon of icons) {
    assert.ok(PRECACHE_PUBLIC_FILES.includes(icon), `manifest icon /${icon}`)
  }
})

test("the real offline shell exists and stays far under the per-file cap", () => {
  const entries = publicPrecacheEntries(path.join(root, "public"))
  assert.deepEqual(
    entries.map((entry) => entry.url),
    PRECACHE_PUBLIC_FILES.map((file) => `/${file}`)
  )
  let total = 0
  for (const file of PRECACHE_PUBLIC_FILES) total += fs.statSync(path.join(root, "public", file)).size
  // The whole install is the shell: the audit measured 128.62 MiB of public
  // files alone under the old glob.
  assert.ok(total < MAX_PRECACHE_ASSET_BYTES, `offline shell is ${total} bytes`)
})

test("revisions follow content, and a missing or oversized shell file fails the build", async () => {
  await scratch(async (publicDir) => {
    await put(publicDir, "offline.html", "a")
    const [first] = publicPrecacheEntries(publicDir, { files: ["offline.html"] })
    await put(publicDir, "offline.html", "b")
    const [second] = publicPrecacheEntries(publicDir, { files: ["offline.html"] })
    assert.equal(first.url, "/offline.html")
    assert.notEqual(first.revision, second.revision)

    assert.throws(
      () => publicPrecacheEntries(publicDir, { files: ["icons/missing.png"] }),
      /public\/icons\/missing\.png does not exist/
    )
    await put(publicDir, "big.bin", Buffer.alloc(11))
    assert.throws(
      () => publicPrecacheEntries(publicDir, { files: ["big.bin"], maxBytes: 10 }),
      /11 bytes, over the 10-byte cap/
    )
  })
})

test("next.config.ts hands Serwist the shell list and keeps build output out of the precache", () => {
  const config = fs.readFileSync(path.join(root, "next.config.ts"), "utf8")
  assert.match(config, /from "\.\/scripts\/build\/sw-precache-policy\.mjs"/)
  assert.match(config, /additionalPrecacheEntries:[\s\S]{0,120}publicPrecacheEntries\(/)
  assert.match(config, /exclude: \[\(\) => true\]/)
  // The glob is what appended every public file after the size filter.
  assert.doesNotMatch(config, /globPublicPatterns/)
  assert.match(config, /cacheOnNavigation: false/)
})

test("app/sw.ts caches build output cache-first, sized past Serwist's 64-entry default", () => {
  const source = fs.readFileSync(path.join(root, "app/sw.ts"), "utf8")
  assert.match(source, /NEXT_BUILD_OUTPUT_PREFIX = "\/_next\/static\/"/)
  assert.match(source.split("...defaultCache")[0], /request.cache === "no-store"[\s\S]*new NetworkOnly\(/)
  const rule = source.slice(source.indexOf('cacheName: "next-build-output"') - 400)
  assert.match(rule, /new CacheFirst\(/)
  const maxEntries = Number(/maxEntries: (\d+)/.exec(rule)?.[1])
  assert.ok(maxEntries >= 500, `next-build-output keeps ${maxEntries} entries`)
  assert.match(rule, /purgeOnQuotaError: true/)
  // It must run before `defaultCache`, whose 64-entry rule would match first.
  assert.ok(source.indexOf("next-build-output") < source.indexOf("...defaultCache"))
  // The plugin and image caches stay bounded and on demand.
  assert.match(source, /\/_cognia\/builtin-plugins\//)
  assert.match(source, /\/_cognia\/plugin-icons\//)
})

test("removes only the worker files Serwist writes into public/", async () => {
  await scratch(async (publicDir) => {
    for (const file of [
      "sw.js",
      "sw.js.map",
      "swe-worker-f61931bc2770d10b.js",
      "swe-worker-f61931bc2770d10b.js.map",
      "offline.html",
      "swirl.js",
      "icons/sw.js",
    ]) {
      await put(publicDir, file, "x")
    }
    const removed = removeStaleServiceWorker(publicDir).sort()
    assert.deepEqual(removed, [
      "sw.js",
      "sw.js.map",
      "swe-worker-f61931bc2770d10b.js",
      "swe-worker-f61931bc2770d10b.js.map",
    ])
    assert.deepEqual(fs.readdirSync(publicDir).sort(), ["icons", "offline.html", "swirl.js"])
    assert.ok(fs.existsSync(path.join(publicDir, "icons/sw.js")))
    assert.deepEqual(removeStaleServiceWorker(path.join(publicDir, "nope")), [])
  })
})

test("reads the manifest Serwist injects, in either quote style or key order", () => {
  const source =
    "precacheEntries:[{'revision':'abc','url':'/offline.html'}," +
    '{"revision":null,"url":"/_next/static/chunks/a.js"},' +
    "{revision:'def',url:'/icons/icon-192.png'}," +
    '{"url":"/icons/icon-512.png","revision":"ghi"},' +
    "{url:'/_next/static/chunks/b.js',revision:null}]"
  assert.deepEqual(readPrecacheManifest(source), [
    { revision: "abc", url: "/offline.html" },
    { revision: null, url: "/_next/static/chunks/a.js" },
    { revision: "def", url: "/icons/icon-192.png" },
    { revision: "ghi", url: "/icons/icon-512.png" },
    { revision: null, url: "/_next/static/chunks/b.js" },
  ])
})

test("verifies an export's worker against the files the export carries", async () => {
  await scratch(async (outDir) => {
    assert.deepEqual(verifyExportPrecache(outDir), {
      present: false,
      entries: 0,
      totalBytes: 0,
      missing: [],
      oversized: [],
      invalid: [],
    })
    await put(outDir, "offline.html", "12345")
    await put(outDir, "_next/static/chunks/big.js", Buffer.alloc(20))
    await put(
      outDir,
      "sw.js",
      "precacheEntries:[{'revision':'a','url':'/offline.html'}," +
        "{'revision':null,'url':'/_next/static/chunks/big.js'}," +
        "{'revision':null,'url':'/_next/static/chunks/from-another-build.js'}]"
    )
    assert.deepEqual(verifyExportPrecache(outDir, { maxBytes: 10 }), {
      present: true,
      entries: 3,
      totalBytes: 25,
      invalid: [
        "stale revision /offline.html",
        "unexpected or duplicate entry /_next/static/chunks/big.js",
        "unexpected or duplicate entry /_next/static/chunks/from-another-build.js",
        ...PRECACHE_PUBLIC_FILES.slice(1).map(file => `missing shell entry /${file}`),
      ],
      missing: ["/_next/static/chunks/from-another-build.js"],
      oversized: [{ url: "/_next/static/chunks/big.js", bytes: 20 }],
    })
  })
})

test("the CLI fails a build whose worker names files the export lacks", async () => {
  await scratch(async (outDir) => {
    const run = () => spawnSync(process.execPath, [script, "verify", outDir], { encoding: "utf8" })
    assert.equal(run().status, 0)
    await put(outDir, "offline.html", "ok")
    await put(outDir, "sw.js", "self.addEventListener('fetch', () => {})")
    const empty = run()
    assert.equal(empty.status, 1)
    assert.match(empty.stderr, /0 precache entries/)
    await put(outDir, "sw.js", "precacheEntries:[{'revision':'a','url':'/offline.html'}]")
    assert.equal(run().status, 1)
    for (const file of PRECACHE_PUBLIC_FILES) await put(outDir, file, "ok")
    const entries = publicPrecacheEntries(outDir)
    await put(outDir, "sw.js", JSON.stringify(entries))
    assert.equal(run().status, 0)
    await put(outDir, "sw.js", JSON.stringify([...entries, entries[0]]))
    assert.equal(run().status, 1)
    await put(outDir, "sw.js", JSON.stringify(entries))
    await put(outDir, "offline.html", "changed")
    assert.equal(run().status, 1)
    await put(
      outDir,
      "sw.js",
      "precacheEntries:[{'revision':'a','url':'/offline.html'},{'revision':null,'url':'/gone.js'}]"
    )
    const failed = run()
    assert.equal(failed.status, 1)
    assert.match(failed.stderr, /missing from the export: \/gone\.js/)
    assert.equal(spawnSync(process.execPath, [script], { encoding: "utf8" }).status, 2)
  })
})
