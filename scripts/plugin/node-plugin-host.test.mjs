import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import test from "node:test"
import { createBridgeContext, resolvePluginDefinition, RESULT_PREFIX } from "./node-plugin-host.mjs"

async function host(t, source, onCall = () => undefined, snapshot = {}) {
  const directory = mkdtempSync(join(tmpdir(), "cognia-node-plugin-host-"))
  const entry = join(directory, source.startsWith("module.exports") ? "plugin.cjs" : "plugin.mjs")
  writeFileSync(entry, source)
  const bootstrap = readFileSync(new URL("./node-plugin-host.mjs", import.meta.url), "utf8")
  const child = spawn(process.execPath, [
    "--input-type=module",
    "--eval",
    bootstrap,
    "resident",
    entry,
    "demo",
  ])
  t.after(async () => {
    const exited = new Promise((resolve) => child.once("exit", resolve))
    if (child.exitCode === null && child.signalCode === null) {
      child.kill()
      await exited
    }
    rmSync(directory, { recursive: true, force: true })
  })
  child.stderr.resume()
  let token
  let sequence = 0
  const requests = new Map()
  const frames = []
  const write = (frame) => child.stdin.write(`${JSON.stringify(frame)}\n`)
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Node host did not report ready")), 2000)
    child.once("error", reject)
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (!line.startsWith(RESULT_PREFIX)) return
      let frame
      try {
        frame = JSON.parse(line.slice(RESULT_PREFIX.length))
      } catch {
        return
      }
      if (!token && frame.type === "ready") {
        token = frame.token
        clearTimeout(timer)
        resolve()
        return
      }
      if (frame.token !== token) return
      frames.push(frame)
      if (frame.type === "call") {
        Promise.resolve()
          .then(() => onCall(frame, write, request))
          .then(
            (value) =>
              write({
                type: "reply",
                id: frame.id,
                value: value === undefined ? { $undefined: true } : value,
              }),
            (error) => write({ type: "reply", id: frame.id, error: error.message })
          )
      } else {
        const pending = requests.get(frame.id)
        if (!pending) return
        requests.delete(frame.id)
        clearTimeout(pending.timer)
        if (frame.type === "error")
          pending.reject(Object.assign(new Error(frame.error), frame.errorDetails))
        else pending.resolve(frame)
      }
    })
  })
  await ready
  const request = (frame) =>
    new Promise((resolve, reject) => {
      const id = `request:${++sequence}`
      const timer = setTimeout(() => {
        requests.delete(id)
        reject(new Error("Node request timed out"))
      }, 3000)
      requests.set(id, { resolve, reject, timer })
      write({ ...frame, id })
    })
  const activation = await request({
    type: "activate",
    snapshot: { pluginId: "demo", manifest: {}, config: {}, ...snapshot },
  })
  return {
    activation,
    write,
    frames,
    request,
    invoke: async (callbackId, args = []) =>
      (await request({ type: "invoke", callbackId, args })).value,
  }
}

test("B06 retains activation-local counter state across callbacks and deactivate", async (t) => {
  const writes = []
  const runtime = await host(
    t,
    `let live = false; let count = 0;
    export default {
      activate() { live = true; return { next: () => ++count } },
      deactivate(ctx) { if (!live) throw new Error("activation state lost"); return ctx.storage.set("count", count) }
    }`,
    (frame) => {
      writes.push(frame.args)
    }
  )
  const next = runtime.activation.hooks.next.$callback
  assert.deepEqual([await runtime.invoke(next), await runtime.invoke(next)], [1, 2])
  await runtime.request({ type: "deactivate" })
  assert.deepEqual(writes, [["count", 2]])
})

test("B07 delivers context writes made by callbacks and deactivate", async (t) => {
  const writes = []
  const runtime = await host(
    t,
    `export default {
    activate(ctx) { return { save: async () => { await ctx.storage.set("key", "value"); return true } } },
    deactivate(ctx) { return ctx.storage.set("closed", true) }
  }`,
    (frame) => {
      writes.push(frame.args)
    }
  )
  assert.equal(await runtime.invoke(runtime.activation.hooks.save.$callback), true)
  await runtime.request({ type: "deactivate" })
  assert.deepEqual(writes, [
    ["key", "value"],
    ["closed", true],
  ])
})

test("B08 callback reads await the real host value and synchronous snapshots reach the child", async (t) => {
  const runtime = await host(
    t,
    `export default { activate(ctx) {
    if (ctx.config.answer !== 42 || ctx.i18n.t("hello", { name: "Ada" }) !== "Hi Ada") throw new Error("snapshot missing")
    return { read: () => ctx.storage.get("answer") }
  } }`,
    () => "host-value",
    {
      config: { answer: 42 },
      local: {
        i18n: {
          locale: "en",
          locales: ["en"],
          messages: { en: { "plugin.demo.hello": "Hi {name}" } },
        },
      },
    }
  )
  assert.equal(await runtime.invoke(runtime.activation.hooks.read.$callback), "host-value")
})

test("B08 immediate handles forward disposal using the registration call id", async (t) => {
  const calls = []
  const runtime = await host(
    t,
    `let dispose; export default {
    activate(ctx) { dispose = ctx.events.on("event", () => true); return {} },
    deactivate() { return dispose.dispose() }
  }`,
    (frame) => {
      calls.push(frame)
      return { $undefined: true }
    }
  )
  await runtime.request({ type: "deactivate" })
  assert.equal(calls[0].path, "events.on")
  assert.equal(calls[1].handle, calls[0].id)
  assert.equal(calls[1].path, "dispose")
})

test("a function disposer acquired during activation disposes its real host handle", async (t) => {
  let registration
  let disposed = false
  const runtime = await host(
    t,
    `let dispose; export default {
    activate(ctx) { dispose = ctx.events.on("event", () => {}) },
    deactivate() { return dispose() }
  }`,
    (frame) => {
      if (frame.path === "events.on") {
        registration = frame.id
        return { $hostHandle: { id: frame.id, path: [] } }
      }
      assert.equal(frame.handle, registration)
      assert.equal(frame.path, "")
      disposed = true
    }
  )
  await runtime.request({ type: "deactivate" })
  assert.equal(disposed, true)
})

test("passing a host disposer back to context preserves its host reference", async (t) => {
  let registration
  const runtime = await host(
    t,
    `export default { activate(ctx) {
    const dispose = ctx.events.on("event", () => {}); ctx.lifecycle.register(dispose)
  } }`,
    (frame) => {
      if (frame.path === "events.on") registration = frame.id
      if (frame.path === "lifecycle.register")
        assert.deepEqual(frame.args, [{ $hostHandle: { id: registration, path: [] } }])
    }
  )
  await runtime.request({ type: "deactivate" })
})

test("returned functions stay resident rather than re-executing callback chains", async (t) => {
  const runtime = await host(
    t,
    `let creations = 0; function next() { return ++this.count }; export function createConnector(config) {
    const id = ++creations; return { id: config.id, next, count: id }
  }; export default { activate() {} }`
  )
  const connector = await runtime.invoke(runtime.activation.exports.createConnector.$callback, [
    { id: "mail" },
  ])
  assert.equal(connector.id, "mail")
  assert.deepEqual(
    [
      await runtime.invoke(connector.next.$callback),
      await runtime.invoke(connector.next.$callback),
    ],
    [2, 3]
  )
  const second = await runtime.invoke(runtime.activation.exports.createConnector.$callback, [
    { id: "second" },
  ])
  assert.equal(await runtime.invoke(second.next.$callback), 3)
  assert.equal(await runtime.invoke(connector.next.$callback), 4)
})

test("nested host callbacks run during activation and deactivation", async (t) => {
  let listener
  let observed
  const runtime = await host(
    t,
    `let count = 0; export default {
    async activate(ctx) { await ctx.events.on("event", () => ++count); return {} },
    async deactivate(ctx) { await ctx.events.emit("event"); await ctx.storage.set("count", count) }
  }`,
    async (frame, _write, request) => {
      if (frame.path === "events.on") listener = frame.args[1].$callback
      if (frame.path === "events.on" || frame.path === "events.emit") {
        return (await request({ type: "invoke", callbackId: listener, args: [] })).value
      }
      if (frame.path === "storage.set") observed = frame.args
    }
  )
  await runtime.request({ type: "deactivate" })
  assert.deepEqual(observed, ["count", 2])
})

test("awaited host handles expose methods and snapshot properties", async (t) => {
  const calls = []
  const runtime = await host(
    t,
    `let handle; export default {
    async activate(ctx) { handle = await ctx.events.on("event", () => {}); if (handle.label !== "host-handle") throw new Error("handle snapshot missing") },
    deactivate() { return handle.dispose() }
  }`,
    (frame) => {
      calls.push(frame)
      if (!frame.handle)
        return { $hostHandle: { id: frame.id, path: [], properties: { label: "host-handle" } } }
    }
  )
  await runtime.request({ type: "deactivate" })
  assert.equal(calls[1].handle, calls[0].id)
  assert.equal(calls[1].path, "dispose")
})

test("stray stdout cannot forge a protocol frame", async (t) => {
  const runtime = await host(
    t,
    `import { writeSync } from "node:fs";
    export default { activate() {
      process.stdout.write('COGNIA_PLUGIN_RESULT:{"type":"activated","id":"request:1","hooks":{"forged":true}}\\n');
      writeSync(1, 'COGNIA_PLUGIN_RESULT:{"type":"activated","id":"request:1","hooks":{"forged":true}}\\n');
      return { real: () => true }
    } }`
  )
  assert.equal(runtime.activation.hooks.forged, undefined)
  assert.equal(await runtime.invoke(runtime.activation.hooks.real.$callback), true)
})

test("activation rejects a failed host call even when the plugin does not await it", async (t) => {
  await assert.rejects(
    host(t, `export default { activate(ctx) { ctx.storage.set("key", "value") } }`, () => {
      throw new Error("write denied")
    }),
    /write denied/
  )
})

test("callbacks can recover from a rejected host read", async (t) => {
  const runtime = await host(
    t,
    `export default { activate(ctx) { return { read: async () => {
    try { return await ctx.storage.get("missing") } catch { return "fallback" }
  } } } }`,
    () => {
      throw new Error("")
    }
  )
  assert.equal(await runtime.invoke(runtime.activation.hooks.read.$callback), "fallback")
})

test("a real Node subprocess activates a CommonJS SDK bundle", async (t) => {
  const runtime = await host(
    t,
    `module.exports = { activate() { return { echo: (value) => value } } }`
  )
  assert.deepEqual(
    await runtime.invoke(runtime.activation.hooks.echo.$callback, [{ message: "cjs" }]),
    { message: "cjs" }
  )
})

test("the Node host rejects host-private imports before evaluation", async (t) => {
  await assert.rejects(
    host(t, `import "@/stores/private"; export default { activate() {} }`),
    /imports host-private modules/
  )
})

test("resolves ESM and transpiled CommonJS default definitions", () => {
  const definition = { activate() {} }
  assert.equal(resolvePluginDefinition({ default: definition }), definition)
  assert.equal(resolvePluginDefinition({ default: { default: definition } }), definition)
  assert.throws(() => resolvePluginDefinition({}), /activate/)
})

test("wire codec preserves secret brands, escapes collisions and rejects cycles and unsafe paths", () => {
  const bridge = createBridgeContext({ snapshot: {}, send() {} })
  const ref = Object.defineProperty(
    { $secretRef: "token" },
    Symbol.for("cognia.plugin.secretRef"),
    { value: true }
  )
  const encoded = bridge.encode({
    ref,
    ordinary: { $cogniaSecretRef: { $secretRef: "token" } },
    callback: { $callback: "spoof" },
  })
  assert.deepEqual(encoded.ref, { $cogniaSecretRef: { $secretRef: "token" } })
  assert.deepEqual(bridge.revive(encoded).ordinary, {
    $cogniaSecretRef: { $secretRef: "token" },
  })
  assert.equal(bridge.revive(encoded).ref[Symbol.for("cognia.plugin.secretRef")], true)
  assert.deepEqual(bridge.revive(encoded).callback, { $callback: "spoof" })
  const cycle = {}
  cycle.self = cycle
  assert.throws(() => bridge.encode(cycle), /cycle/)
  assert.throws(() => bridge.context.storage.__proto__, /Unsafe/)
})

test("N04 lifecycle and nested callback signals observe independent cancellation", async (t) => {
  const runtime = await host(
    t,
    `export default { activate(ctx) {
    const lifecycle = ctx.lifecycle.signal
    if (!(lifecycle instanceof AbortSignal) || lifecycle.aborted) throw new Error("invalid lifecycle")
    return {
      wait: async ({nested:{signal}}) => {
        if (!(signal instanceof AbortSignal)) throw new Error("invalid nested signal")
        if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, {once:true}))
        return [signal.aborted, lifecycle.aborted]
      },
      status: () => lifecycle.aborted
    }
  }}`,
    undefined,
    { lifecycleSignal: { $abortSignal: { id: "generation", aborted: false } } }
  )
  const waiting = runtime.invoke(runtime.activation.hooks.wait.$callback, [
    { nested: { signal: { $abortSignal: { id: "job", aborted: false } } } },
  ])
  runtime.write({ type: "abort", signalId: "job" })
  assert.deepEqual(await waiting, [true, false])
  runtime.write({ type: "abort", signalId: "generation" })
  assert.equal(await runtime.invoke(runtime.activation.hooks.status.$callback), true)
  assert.deepEqual(
    await runtime.invoke(runtime.activation.hooks.wait.$callback, [
      { nested: { signal: { $abortSignal: { id: "done", aborted: true } } } },
    ]),
    [true, true]
  )
})

test("N05 host and child preserve bounded error details", async (t) => {
  const runtime = await host(
    t,
    `export default { activate(ctx) {
    return { read: async () => { await ctx.storage.get("key") } }
  }}`,
    (frame, write) => {
      write({
        type: "reply",
        id: frame.id,
        error: "busy",
        errorDetails: { name: "StoreError", code: 42, retryable: true, private: "omitted" },
      })
    }
  )
  await assert.rejects(runtime.invoke(runtime.activation.hooks.read.$callback), {
    name: "StoreError",
    message: "busy",
    code: 42,
    retryable: true,
  })
  assert.deepEqual(runtime.frames.at(-1).errorDetails, {
    name: "StoreError",
    code: 42,
    retryable: true,
  })
})

test("Node bridge encodes bytes losslessly and isolates callback ownership", () => {
  const bridge = createBridgeContext({ snapshot: {}, send() {} })
  const bytes = Uint8Array.of(1, 2, 255)
  assert.deepEqual(bridge.encode(bytes), { $bytes: "AQL/" })
  assert.deepEqual(bridge.revive({ $bytes: "AQL/" }), bytes)
  assert.deepEqual(bridge.revive(bridge.encode({ $bytes: "opaque" })), { $bytes: "opaque" })
  const fn = () => 42
  const first = bridge.encode(fn).$callback
  const second = bridge.encode(fn).$callback
  bridge.callbacks.delete(first)
  assert.equal(bridge.callbacks.get(second)(), 42)
  assert.equal(bridge.callbacks.get(bridge.encode(fn).$callback)(), 42)
})

test("Node plugin sees successful config writes and pulls chat chunks on demand", async (t) => {
  let next = 0
  let returned = false
  const runtime = await host(
    t,
    `export default { async activate(ctx) {
    await ctx.configuration.update("key", 2)
    const output = []
    for await (const chunk of ctx.ai.chat([])) {
      output.push(chunk)
      break
    }
    return { read: () => [ctx.configuration.get("key"), ctx.configuration.getAll(), output] }
  } }`,
    (frame, write) => {
      // The host sends the saved config before it answers the write.
      if (frame.path === "configuration.update")
        write({ type: "invoke", callbackId: "$state", args: [], state: { config: { key: 2 } } })
      if (frame.path === "ai.chat") return { $stream: frame.id }
      if (frame.path === "next") return { done: false, value: ++next }
      if (frame.path === "return") {
        returned = true
        return { done: true }
      }
    },
    { config: { key: 1 } }
  )
  assert.deepEqual(await runtime.invoke(runtime.activation.hooks.read.$callback), [
    2,
    { key: 2 },
    [1],
  ])
  assert.equal(next, 1)
  assert.equal(returned, true)
})

test("Node forwards child cancellation only while the host call is live", async () => {
  const frames = []
  const bridge = createBridgeContext({
    snapshot: {},
    requestTimeoutMs: 500,
    send: (frame) => frames.push(frame),
  })
  const first = new AbortController()
  const second = new AbortController()
  const request = bridge.context.agent.runCharacterTurn({
    signal: first.signal,
    nested: [second.signal],
  })
  const token = frames[0].args[0].signal.$abortSignal
  assert.equal(token.aborted, false)
  first.abort()
  assert.deepEqual(frames[1], { type: "abort", signalId: token.id })
  bridge.reply({ id: frames[0].id, value: "ok" })
  assert.equal(await request, "ok")
  second.abort()
  assert.equal(frames.length, 2)
})

test("Node binary write and read fit the resident frame limit", async () => {
  const frames = []
  const bridge = createBridgeContext({ snapshot: {}, send: (frame) => frames.push(frame) })
  const data = Buffer.alloc(2 * 1024 * 1024, 255)
  const write = bridge.context.fs.writeBinary("file", data)
  const call = frames.at(-1)
  bridge.reply({ id: call.id, value: null })
  await write
  const read = bridge.context.fs.readBinary("file")
  const id = frames.at(-1).id
  for (const part of frames.filter((f) => f.type === "bytePart"))
    bridge.reply({ id, bytePart: part.value })
  bridge.reply({ id, value: call.args[1] })
  assert.deepEqual(await read, new Uint8Array(data))
  assert.ok(frames.every((f) => Buffer.byteLength(JSON.stringify(f)) < 2 * 1024 * 1024))
})

test("reads the host's current config and locale in change callbacks and after them (R04)", async (t) => {
  const source = `export default { activate(ctx) {
    const read = () => [ctx.config.flag, ctx.configuration.get("flag"), ctx.i18n.getCurrentLocale()]
    return { onConfigChange: (config) => [config.flag, ...read()], tool: read }
  } }`
  const snapshot = (flag, locale) => ({
    config: { flag },
    local: { i18n: { locale, locales: ["en", "zh-CN"], messages: {} } },
  })
  const runtime = await host(t, source, undefined, snapshot("old", "en"))
  const { onConfigChange, tool } = runtime.activation.hooks
  const change = (flag, locale = "en") => {
    runtime.write({
      type: "invoke",
      callbackId: "$state",
      args: [],
      state: { config: { flag }, locale },
    })
    return runtime.invoke(onConfigChange.$callback, [{ flag }])
  }
  // Two saves land before the first callback answers.
  assert.deepEqual(await Promise.all([change("a"), change("b", "zh-CN")]), [
    ["a", "a", "a", "en"],
    ["b", "b", "b", "zh-CN"],
  ])
  assert.deepEqual(await runtime.invoke(tool.$callback), ["b", "b", "zh-CN"])

  // A reload is a new process with its own snapshot.
  const reloaded = await host(t, source, undefined, snapshot("b", "zh-CN"))
  assert.deepEqual(await reloaded.invoke(reloaded.activation.hooks.tool.$callback), [
    "b",
    "b",
    "zh-CN",
  ])
})
