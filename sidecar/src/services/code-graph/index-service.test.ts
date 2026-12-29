import test from "node:test"
import assert from "node:assert/strict"
import os from "node:os"
import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import type { Worker } from "node:worker_threads"
import { execFileSync } from "node:child_process"
import { setTimeout as delay } from "node:timers/promises"

import { createIndexService } from "./index-service.ts"
import { createStore, loadSqliteBinding } from "./store.ts"

test("explicit indexing workers are lazy, shared across sessions and preserve queries", async () => {
  const workers: Worker[] = []
  const observe = (worker: Worker) => workers.push(worker)
  process.on("worker", observe)
  const firstRoot = await tmpRepo({
    "format.ts": "export function format(s: string) { return s.trim(); }",
    "run.ts": "import {format} from './format'; export function run() { return format('x'); }",
  })
  const secondRoot = await tmpRepo({ "other.py": "def other():\n    return 1\n" })
  const first = createIndexService({ root: firstRoot, dbPath: ":memory:", extractionWorkers: 2 })
  const second = createIndexService({ root: secondRoot, dbPath: ":memory:", extractionWorkers: 2 })
  try {
    assert.equal(workers.length, 0)
    await Promise.all([first.ensureIndexed(), second.ensureIndexed()])
    assert.equal(workers.length, 2, "sessions share the same two threads")
    const format = first
      .search("format")
      .map((h) => h.node)
      .find((n) => n.name === "format")!
    assert.equal(first.callers(format.id).incomplete, undefined)
    assert.ok(first.callers(format.id).some((row) => row.node?.name === "run"))
    assert.ok(
      second
        .search("other")
        .map((h) => h.node)
        .some((n) => n.name === "other")
    )
    first.dispose()
    assert.ok(second.search("other").length)
  } finally {
    first.dispose()
    second.dispose()
    process.off("worker", observe)
    await Promise.all(workers.map((worker) => worker.terminate()))
    await fsp.rm(firstRoot, { recursive: true, force: true })
    await fsp.rm(secondRoot, { recursive: true, force: true })
  }
})

for (const [runtime, executable] of [
  ["node", process.execPath],
  ["bun", process.env.COGNIA_TEST_BUN],
] as const) {
  test(
    `actual ${runtime} worker indexing matches serial graphs and fails back without replaying writes`,
    { skip: !executable, timeout: 30_000 },
    () => {
      const source = `
      const assert=(await import("node:assert/strict")).default;
      const fs=await import("node:fs/promises");
      const os=await import("node:os");const path=await import("node:path");
      const {createIndexService}=await import(${JSON.stringify(new URL("./index-service.ts", import.meta.url).href)});
      const root=await fs.mkdtemp(path.join(os.tmpdir(),"cg-thread-parity-"));
      const files={"a.ts":"export function first(){return second()} export function second(){return 1}","b.tsx":"export function View(){return <div/>}","c.rs":"pub fn rust_fn() {}","d.py":"def python_fn():\\n    return 1\\n"};
      for(const [rel,text]of Object.entries(files))await fs.writeFile(path.join(root,rel),text);
      const normalize=value=>JSON.parse(JSON.stringify(value),(key,v)=>["updated_at","indexed_at","modified_at","root"].includes(key)?undefined:v);
      let clock=10000,created=0;
      const observe=()=>created++;process.on("worker",observe);
      const serial=createIndexService({root,dbPath:":memory:",extractionWorkers:0,now:()=>clock});
      const parallel=createIndexService({root,dbPath:":memory:",extractionWorkers:2,now:()=>clock});
      const snapshot=svc=>({status:normalize(svc.status()),files:normalize(svc.files()),queries:["first","second","View","rust_fn","python_fn","changed"].map(q=>svc.search(q).map((h) => h.node).map(n=>({node:normalize(n),snippet:svc.snippetFor(n),calls:normalize(svc.callees(n.id)),callers:normalize(svc.callers(n.id))})))});
      try {
        await serial.ensureIndexed();assert.equal(created,0);
        await parallel.ensureIndexed();assert.equal(created,2);assert.deepEqual(snapshot(parallel),snapshot(serial));
        clock+=5000;await fs.writeFile(path.join(root,"a.ts"),"export function changed(){return 2}");await fs.unlink(path.join(root,"c.rs"));await fs.writeFile(path.join(root,"added.ts"),"export function added(){}");
        await serial.syncStale();await parallel.syncStale();assert.deepEqual(snapshot(parallel),snapshot(serial));
      } finally {serial.dispose();parallel.dispose();process.off("worker",observe)}
      let attempted=0;
      const crash=w=>{attempted++;if(attempted===1)void w.terminate()};process.on("worker",crash);
      const fallback=createIndexService({root,dbPath:":memory:",extractionWorkers:2,now:()=>clock});
      try {
        await fallback.ensureIndexed();assert.ok(fallback.search("changed").length);assert.equal(attempted,2);
        clock+=5000;await fs.writeFile(path.join(root,"a.ts"),"export function afterCrash(){}");await fallback.syncStale();
        assert.ok(fallback.search("afterCrash").length);assert.equal(attempted,2,"failed worker pool must stay disabled for this index");
      } finally {fallback.dispose();process.off("worker",crash);await fs.rm(root,{recursive:true,force:true})}
    `
      execFileSync(
        executable!,
        [...(runtime === "bun" ? ["--no-env-file"] : []), "--input-type=module", "--eval", source],
        { timeout: 25_000, stdio: "pipe", env: { ...process.env, COGNIA_CODE_INDEX_WORKERS: "0" } }
      )
    }
  )
}

test("dispose fences queued extraction and never recreates an index store", async () => {
  const root = await tmpRepo({ "a.ts": "export function cancelled() {}" })
  const service = createIndexService({ root, extractionWorkers: 2 })
  const pending = assert.rejects(service.ensureIndexed(), /disposed/)
  service.dispose()
  await pending
  await assert.rejects(service.ensureIndexed(), /disposed/)
  await assert.rejects(service.syncStale(), /disposed/)
  assert.equal(service.status().indexed, false)
  assert.equal(service.status().watching, false)
  await fsp.rm(root, { recursive: true, force: true })
})

test("dispose during actual worker startup refuses late index publication", async () => {
  const root = await tmpRepo({ "a.ts": "export function cancelledDuringStartup() {}" })
  // The extraction threads of an in-thread writer, which this thread sees start.
  const service = createIndexService({ root, extractionWorkers: 2, writer: "thread" })
  const workers: Worker[] = []
  const observe = (worker: Worker) => {
    workers.push(worker)
    service.dispose()
  }
  process.on("worker", observe)
  try {
    await assert.rejects(service.ensureIndexed(), /disposed/)
    assert.equal(workers.length, 2, "Node reports worker startup after the pair is constructed")
    assert.equal(service.status().fileCount, 0)
    assert.equal(service.status().indexed, false)
    await assert.rejects(service.syncStale(), /disposed/)
  } finally {
    process.off("worker", observe)
    service.dispose()
    await Promise.all(workers.map((worker) => worker.terminate()))
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("a file-backed index is written on its own thread, and queries here see its writes", async () => {
  const root = await tmpRepo({
    "a.ts": "export function target() { return 1 }\n",
    "b.ts": "import { target } from './a'\nexport function caller() { return target() }\n",
  })
  const placements: string[] = []
  const service = createIndexService({ root, onWriter: (placement) => placements.push(placement) })
  try {
    await service.ensureIndexed()
    assert.deepEqual(placements, ["worker"])
    const target = service.search("target").find((hit) => hit.node.name === "target")!.node
    assert.deepEqual(
      service.callers(target.id).map((row) => row.node?.name),
      ["caller"]
    )
    assert.equal(service.progress().files, 2)
    // A change goes through the thread too.
    await fsp.writeFile(path.join(root, "c.ts"), "export function third() { return target() }\n")
    await delay(1600)
    assert.equal(await service.syncStale(), 1)
    assert.ok(service.search("third").some((hit) => hit.node.name === "third"))
  } finally {
    service.dispose()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("dispose while the writer thread starts refuses late index publication", async () => {
  const root = await tmpRepo({ "a.ts": "export function cancelledDuringStartup() {}" })
  const service = createIndexService({ root })
  const workers: Worker[] = []
  const observe = (worker: Worker) => {
    workers.push(worker)
    service.dispose()
  }
  process.on("worker", observe)
  try {
    await assert.rejects(service.ensureIndexed(), /disposed/)
    assert.equal(workers.length, 1, "the writer thread")
    assert.equal(service.status().indexed, false)
    assert.equal(service.progress().files, 0)
    await assert.rejects(service.syncStale(), /disposed/)
  } finally {
    process.off("worker", observe)
    service.dispose()
    await Promise.all(workers.map((worker) => worker.terminate()))
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("a writer thread that cannot start leaves the index written in this thread", async () => {
  const root = await tmpRepo({ "a.ts": "export function stillIndexed() {}\n" })
  const placements: string[] = []
  const { setWriterWorkerFactory } = await import("./index-writer-worker.ts")
  const previous = setWriterWorkerFactory(() => {
    throw new Error("threads are not available here")
  })
  const service = createIndexService({ root, onWriter: (placement) => placements.push(placement) })
  try {
    await service.ensureIndexed()
    assert.deepEqual(placements, ["fallback"])
    assert.ok(service.search("stillIndexed").length >= 1)
  } finally {
    setWriterWorkerFactory(previous)
    service.dispose()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

async function tmpRepo(files: Record<string, string>): Promise<string> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-svc-"))
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel)
    await fsp.mkdir(path.dirname(abs), { recursive: true })
    await fsp.writeFile(abs, content)
  }
  return root
}

test("unchanged callers rebind after an indexed definition moves", async () => {
  const root = await tmpRepo({
    "a.ts": "export function target() { return 1 }\n",
    "b.ts": "import { target } from './a'\nexport function caller() { return target() }\n",
  })
  let now = 1000
  let index = createIndexService({ root, now: () => now })
  try {
    await index.ensureIndexed()
    const old = index
      .search("target")
      .map((h) => h.node)
      .find((node) => node.name === "target")!
    assert.deepEqual(
      index.callers(old.id).map((row) => row.node?.name),
      ["caller"]
    )
    assert.match(index.status().binding, /sqlite/)
    index.dispose()
    const extractions: string[] = []
    index = createIndexService({
      root,
      now: () => now,
      onExtraction: (event) => extractions.push(event),
    })
    await index.ensureIndexed()
    assert.match(index.status().binding, /sqlite/)
    assert.deepEqual(extractions, [], "warm reopen must reuse unchanged graph data")
    await fsp.writeFile(path.join(root, "a.ts"), "// move\nexport function target() { return 1 }\n")
    now += 2000
    await index.syncStale()
    const current = index
      .search("target")
      .map((h) => h.node)
      .find((node) => node.name === "target")!
    assert.notEqual(current.id, old.id)
    assert.deepEqual(
      index.callers(current.id).map((row) => row.node?.name),
      ["caller"]
    )
  } finally {
    index.dispose()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("a resolution pass a previous process did not finish runs on the next open", async () => {
  const root = await tmpRepo({
    "a.ts": "export function target() { return 1 }\n",
    "b.ts": "import { target } from './a'\nexport function caller() { return target() }\n",
  })
  const callerNames = (index: ReturnType<typeof createIndexService>) => {
    const target = index
      .search("target")
      .map((h) => h.node)
      .find((node) => node.name === "target")!
    return index.callers(target.id).map((row) => row.node?.name)
  }
  let index = createIndexService({ root, now: () => 1000 })
  try {
    await index.ensureIndexed()
    assert.deepEqual(callerNames(index), ["caller"])
    index.dispose()

    // What a process leaves when it re-indexes a file and dies before the
    // pass: a.ts written again (dropping the call linked into it), unlinked.
    const store = createStore({ dbPath: path.join(root, ".cognia", "codegraph.db") })
    const nodes = [
      store.getNode("a.ts")!,
      ...store.allNodes().filter((node) => node.file_path === "a.ts"),
    ]
    const target = nodes.find((node) => node.name === "target")!
    store.replaceFileGraph("a.ts", {
      nodes,
      edges: nodes
        .flatMap((node) => store.edgesFrom(node.id))
        .filter((edge) => edge.ref_id === null),
      unresolved: [],
      file: store.getFile("a.ts")!,
    })
    assert.deepEqual(store.edgesTo(target.id, "calls"), [])
    assert.equal(store.resolutionCurrent(), false)
    store.close()

    const extractions: string[] = []
    index = createIndexService({
      root,
      now: () => 1000,
      onExtraction: (event) => extractions.push(event),
    })
    await index.ensureIndexed()
    assert.deepEqual(extractions, [], "no file changed, so none is extracted again")
    assert.deepEqual(callerNames(index), ["caller"], "the unfinished pass ran again")
  } finally {
    index.dispose()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("watcher updates preserve ignore and symlink admission and react to ignore changes", async (t) => {
  const root = await tmpRepo({
    ".gitignore": "ignored/\n",
    "ignored/private.ts": "export function ignoredBefore() {}",
    "visible.ts": "export function visibleBefore() {}",
  })
  const outside = await tmpRepo({ "external.ts": "export function externalSymbol() {}" })
  const index = createIndexService({ root, watch: true, dbPath: ":memory:", now: () => 1000 })
  async function waitForSync(predicate: () => boolean) {
    for (let attempt = 0; attempt < 100; attempt++) {
      await delay(25)
      await index.syncStale()
      if (predicate()) return
    }
    assert.fail("watcher did not index the expected change")
  }
  try {
    await index.ensureIndexed()
    if (!index.status().watching) return t.skip("recursive filesystem watcher unavailable")
    await fsp.writeFile(path.join(root, "ignored/private.ts"), "export function ignoredAfter() {}")
    await fsp.symlink(path.join(outside, "external.ts"), path.join(root, "link.ts"))
    await fsp.writeFile(path.join(root, "visible.ts"), "export function visibleAfter() {}")
    await waitForSync(
      () =>
        index.files().some((file) => file.path === "visible.ts") &&
        index
          .search("visibleAfter")
          .map((h) => h.node)
          .some((node) => node.name === "visibleAfter")
    )
    assert.deepEqual(
      index.files().map((file) => file.path),
      ["visible.ts"]
    )
    await fsp.writeFile(path.join(root, ".gitignore"), "visible.ts\n")
    await waitForSync(() => index.files().some((file) => file.path === "ignored/private.ts"))
    assert.deepEqual(
      index.files().map((file) => file.path),
      ["ignored/private.ts"]
    )
  } finally {
    index.dispose()
    await Promise.all([root, outside].map((dir) => fsp.rm(dir, { recursive: true, force: true })))
  }
})

test("snippets never combine indexed locations with a different file generation", async () => {
  const root = await tmpRepo({ "a.ts": "export function oldSymbol() {}\n" })
  const index = createIndexService({ root, dbPath: ":memory:", now: () => 1000 })
  try {
    await index.ensureIndexed()
    const old = index.search("oldSymbol")[0]!.node
    await fsp.writeFile(path.join(root, "a.ts"), "export function replacement() {}\n")
    assert.equal(index.snippetFor(old), "")
    assert.match(index.stalenessBanner(), /pending/)
    await index.syncStale()
    assert.equal(index.search("oldSymbol").length, 0)
    assert.match(index.snippetFor(index.search("replacement")[0]!.node), /replacement/)
  } finally {
    index.dispose()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("files that grow past the index limit no longer expose stale symbols", async () => {
  const root = await tmpRepo({ "a.ts": "export function before() {}" })
  let now = 0
  const index = createIndexService({ root, dbPath: ":memory:", now: () => now })
  try {
    await index.ensureIndexed()
    await fsp.writeFile(path.join(root, "a.ts"), "x".repeat(5 * 1024 * 1024 + 1))
    now += 2000
    await index.syncStale()
    assert.equal(index.search("before").length, 0)
    assert.match(index.stalenessBanner(), /skipped.*5 MiB/)
  } finally {
    index.dispose()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("ensureIndexed builds the graph; status/search/callers work", async () => {
  const root = await tmpRepo({
    "src/fmt.ts": `export function format(s: string): string { return s.trim(); }\n`,
    "src/app.ts": `import { format } from "./fmt";\nexport function run(x: string) { return format(x); }\n`,
    "README.md": "# Formatting\n\nHow run formats its input.\n",
  })
  const svc = createIndexService({ root, dbPath: ":memory:" })
  try {
    await svc.ensureIndexed()
    const st = svc.status()
    assert.equal(st.indexed, true)
    assert.equal(st.fileCount, 3) // the .ts files and README.md
    assert.ok(st.nodeCount >= 3)
    assert.equal(st.languages.typescript, 2)
    assert.equal(st.languages.markdown, 1)

    // search finds format
    const hits = svc.search("format").map((h) => h.node)
    const fmt = hits.find((h) => h.name === "format")
    assert.ok(fmt)

    // cross-file call resolved: run() calls format()
    const callers = svc.callers(fmt.id)
    assert.ok(callers.some((c) => c.node?.name === "run"))

    // verbatim snippet
    const node = svc.getNode(fmt.id)
    assert.match(svc.snippetFor(node), /return s\.trim/)

    // one search ranks symbols and Markdown sections together, best first
    const ranked = svc.search("format")
    assert.ok(ranked.some((h) => h.node.kind === "section" && h.node.name === "Formatting"))
    assert.ok(ranked.some((h) => h.node.kind === "function"))
    for (let i = 1; i < ranked.length; i++) assert.ok(ranked[i - 1]!.score >= ranked[i]!.score)
    assert.ok(ranked.every((h) => h.node.kind !== "file"))
    const section = ranked.find((h) => h.node.kind === "section")!.node
    assert.match(svc.snippetFor(section), /How run formats its input/)
    assert.equal(svc.getFile("README.md")?.language, "markdown")

    // files listing
    assert.equal(svc.files().length, 3)
  } finally {
    svc.dispose()
  }
})

test("Bun.file and Bun.CryptoHasher drive source hashing when available", async () => {
  const root = await tmpRepo({
    "native.ts": `export function nativeHash() { return true; }\n`,
  })
  const calls: [string, string | number][] = []
  class CryptoHasher {
    constructor(algorithm: string) {
      calls.push(["hasher", algorithm])
    }
    update(bytes: Uint8Array) {
      calls.push(["update", bytes.byteLength])
      return this
    }
    digest(encoding: string) {
      calls.push(["digest", encoding])
      return "bun-native-sha1"
    }
  }
  const bunRuntime = {
    CryptoHasher,
    file(abs: string) {
      calls.push(["file", path.basename(abs)])
      return {
        bytes: async () => new TextEncoder().encode(await fsp.readFile(abs, "utf8")),
      }
    },
  }
  const svc = createIndexService({ root, dbPath: ":memory:", bunRuntime })
  try {
    await svc.ensureIndexed()
    assert.ok(svc.search("nativeHash").length >= 1)
    assert.deepEqual(calls.slice(0, 4), [
      ["file", "native.ts"],
      ["hasher", "sha1"],
      ["update", 46],
      ["digest", "hex"],
    ])
  } finally {
    svc.dispose()
  }
})

test("partial Bun hashing capabilities fall back to Node file IO and crypto", async () => {
  const root = await tmpRepo({
    "portable.ts": `export function portableHash() { return true; }\n`,
  })
  const partialBun = {
    file() {
      throw new Error("partial Bun.file must not be selected")
    },
  }
  const svc = createIndexService({ root, dbPath: ":memory:", bunRuntime: partialBun })
  try {
    await svc.ensureIndexed()
    assert.ok(svc.search("portableHash").length >= 1)
  } finally {
    svc.dispose()
  }
})

test("syncStale picks up a content change and re-resolves", async () => {
  const root = await tmpRepo({
    "a.ts": `export function alpha() { return 1; }\n`,
  })
  const svc = createIndexService({ root, dbPath: ":memory:", now: makeClock() })
  try {
    await svc.ensureIndexed()
    assert.equal(svc.search("beta").length, 0)
    await fsp.writeFile(path.join(root, "a.ts"), `export function beta() { return 2; }\n`)
    // advance throttle window by re-creating clock effect: now() jumps below.
    const changed = await svc.syncStale()
    assert.ok(changed >= 1)
    assert.ok(svc.search("beta").length >= 1)
    assert.equal(svc.search("alpha").length, 0) // old symbol gone
  } finally {
    svc.dispose()
  }
})

test("a deleted file is dropped from the index", async () => {
  const root = await tmpRepo({
    "keep.ts": `export function keep() {}\n`,
    "gone.ts": `export function gone() {}\n`,
  })
  const svc = createIndexService({ root, dbPath: ":memory:", now: makeClock() })
  try {
    await svc.ensureIndexed()
    assert.equal(svc.status().fileCount, 2)
    await fsp.rm(path.join(root, "gone.ts"))
    await svc.syncStale()
    assert.equal(svc.status().fileCount, 1)
    assert.equal(svc.search("gone").length, 0)
  } finally {
    svc.dispose()
  }
})

test("persists to a real .cognia/codegraph.db across service instances (sqlite)", async () => {
  const root = await tmpRepo({ "x.ts": `export function persisted() {}\n` })
  const svc1 = createIndexService({ root })
  await svc1.ensureIndexed()
  assert.equal(svc1.status().binding, "sqlite")
  svc1.dispose()
  assert.ok(fs.existsSync(path.join(root, ".cognia", "codegraph.db")))
  const svc2 = createIndexService({ root })
  await svc2.ensureIndexed()
  assert.ok(svc2.search("persisted").length >= 1)
  svc2.dispose()
})

test("a corrupt index file is deleted and rebuilt once (D17)", async () => {
  const root = await tmpRepo({
    "x.ts": `export function rebuilt() {}\n`,
    ".cognia/codegraph.db": "this is not a sqlite database, it is a corrupt cache file",
  })
  const svc = createIndexService({ root })
  try {
    await svc.ensureIndexed()
    assert.equal(svc.status().binding, "sqlite")
    assert.equal(svc.status().unavailable, undefined)
    assert.ok(svc.search("rebuilt").length >= 1)
  } finally {
    svc.dispose()
  }
  const reopened = createIndexService({ root })
  try {
    await reopened.ensureIndexed()
    assert.ok(reopened.search("rebuilt").length >= 1, "the rebuilt index persists")
  } finally {
    reopened.dispose()
  }
})

test("an index that cannot open after the rebuild makes the code domain unavailable (D17)", async () => {
  const root = await tmpRepo({ "x.ts": `export function unreachable() {}\n` })
  // A directory where the index file belongs: SQLite cannot open it, and the
  // rebuild cannot delete it, so the second attempt fails too.
  const dbPath = path.join(root, ".cognia", "codegraph.db")
  await fsp.mkdir(dbPath, { recursive: true })
  const svc = createIndexService({ root, dbPath })
  try {
    const first = await svc.ensureIndexed().then(
      () => null,
      (error: unknown) => error
    )
    assert.ok(first instanceof Error)
    assert.match(first.message, /code graph unavailable: the index could not be opened/)
    assert.equal((first as { reason?: string }).reason, "index-unopenable")
    assert.match(svc.status().unavailable ?? "", /code graph unavailable/)
    // Later queries report the same reason without another rebuild.
    const second = await svc.ensureIndexed().then(
      () => null,
      (error: unknown) => error
    )
    assert.equal(second, first)
    assert.ok(fs.statSync(dbPath).isDirectory())
  } finally {
    svc.dispose()
  }
})

test("stalenessBanner is empty when current", async () => {
  const root = await tmpRepo({ "a.ts": `export function a() {}\n` })
  const svc = createIndexService({ root, dbPath: ":memory:" })
  try {
    await svc.ensureIndexed()
    assert.equal(svc.stalenessBanner(), "")
  } finally {
    svc.dispose()
  }
})

/** Monotonic clock that always reports a time past the sync throttle. */
function makeClock() {
  let t = 0
  return () => {
    t += 5000
    return t
  }
}

test("definitions that share a line and a name stay apart in the index and its full text", async () => {
  const root = await tmpRepo({
    "pair.ts":
      "export class Pair { get value() { return 1 } set value(v: number) { this.v = v } v = 0 }\n",
  })
  const dbPath = path.join(root, ".cognia", "codegraph.db")
  const index = createIndexService({ root, dbPath, writer: "thread" })
  try {
    await index.ensureIndexed()
    const accessors = index.search("value").map((hit) => hit.node)
    assert.equal(accessors.filter((node) => node.name === "value").length, 2)
    assert.equal(new Set(accessors.map((node) => node.id)).size, accessors.length)
    await fsp.writeFile(path.join(root, "pair.ts"), "export class Zebra { run() { return 1 } }\n")
    await delay(1_600)
    await index.syncStale()
    assert.deepEqual(index.search("value"), [], "no row survives from the replaced file")
    assert.deepEqual(
      index.search("run").map((hit) => hit.node.qualified_name),
      ["Zebra.run"]
    )
  } finally {
    index.dispose()
  }
  const Database = loadSqliteBinding()!
  const db = new Database(dbPath)
  try {
    // Fails with "database disk image is malformed" when the text and its rows disagree.
    db.exec("INSERT INTO nodes_fts(nodes_fts, rank) VALUES ('integrity-check', 1)")
  } finally {
    db.close()
    await fsp.rm(root, { recursive: true, force: true })
  }
})
