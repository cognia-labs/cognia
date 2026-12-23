import type { QuickJSHandle } from "quickjs-emscripten-core"

const TIME_BUDGET_MS = 5000
const MAX_STACK_BYTES = 512 * 1024
const WASM_PAGE_BYTES = 64 * 1024
/** What the engine needs to start: 16 MB, most of it untouched. */
const INITIAL_PAGES = 256
/** The most a script can hold, engine included: 32 MB. */
const MAX_PAGES = 512
const MAX_BYTES = MAX_PAGES * WASM_PAGE_BYTES

const outOfMemory = () =>
  new Error(
    `out of memory: a script, its inputs and its result share ${MAX_BYTES / 1024 / 1024} MB`
  )

async function importEngine() {
  const [core, { default: variant }] = await Promise.all([
    import("quickjs-emscripten-core"),
    import("@jitl/quickjs-singlefile-browser-release-sync"),
  ])
  return { core, variant }
}

let engine: ReturnType<typeof importEngine> | undefined

/**
 * Runs `body` as an async function whose only inputs are `bindings` and whose
 * only effect is what it returns. Values cross as JSON both ways, so no live
 * object, accessor or reference reaches either side.
 *
 * Every call gets its own WebAssembly instance: a fresh heap, no host
 * callbacks, module loader or I/O, and one time budget across all promise jobs.
 * The instance's memory carries the cap, because QuickJS's `setMemoryLimit`
 * does not hold in this build: a script under a 32 MB limit reached 2 GB.
 * Nothing is disposed. The instance is dropped whole, and freeing a runtime
 * that still owns handles aborts it and hides the script's own error.
 *
 * The script runs on the calling thread, so a busy loop holds it for the whole
 * time budget.
 */
export async function evaluateWorkflowScript(
  body: string,
  bindings: Record<string, unknown>,
  signal?: AbortSignal
): Promise<unknown> {
  // The text and the values parsed from it have to fit together. The engine
  // does not check: it writes a text it has no room for over its own heap.
  const inputs = JSON.stringify(bindings)
  if (new TextEncoder().encode(inputs).length > MAX_BYTES / 2) throw outOfMemory()

  const { core, variant } = await (engine ??= importEngine().catch((error) => {
    engine = undefined
    throw error
  }))
  const wasmMemory = new WebAssembly.Memory({ initial: INITIAL_PAGES, maximum: MAX_PAGES })
  const quickJS = await core.newQuickJSWASMModuleFromVariant(
    core.newVariant(variant, { wasmMemory })
  )
  const deadline = performance.now() + TIME_BUDGET_MS
  const expired = () => performance.now() >= deadline
  const interrupted = () => Boolean(signal?.aborted) || expired()
  if (interrupted()) throw new Error("Workflow run aborted")

  const vm = quickJS.newContext()
  vm.runtime.setMaxStackSize(MAX_STACK_BYTES)
  vm.runtime.setInterruptHandler(interrupted)

  const interruption = () =>
    new Error(
      expired()
        ? `Workflow script interrupted: it ran longer than ${TIME_BUDGET_MS / 1000} seconds`
        : "Workflow script interrupted"
    )
  const failure = (thrown: QuickJSHandle): Error => {
    if (interrupted()) return interruption()
    const value: unknown = vm.dump(thrown)
    if (typeof value === "object" && value && "message" in value) {
      const message = String(value.message)
      return message === "out of memory" ? outOfMemory() : new Error(message, { cause: value })
    }
    // With no memory left to build an error, QuickJS throws null.
    if (value === null && wasmMemory.buffer.byteLength > INITIAL_PAGES * WASM_PAGE_BYTES) {
      return outOfMemory()
    }
    return new Error(typeof value === "string" ? value : JSON.stringify(value), { cause: value })
  }
  const unwrap = <T>(result: { value: T; error?: undefined } | { error: QuickJSHandle }): T => {
    if (result.error) throw failure(result.error)
    return result.value
  }

  // Taken before the script runs, so it cannot be replaced.
  const stringify = vm.getProp(vm.getProp(vm.global, "JSON"), "stringify")
  const read = (value: QuickJSHandle): unknown => {
    if (vm.typeof(value) !== "object") return vm.dump(value)
    const json = unwrap(vm.callFunction(stringify, vm.undefined, value))
    return vm.typeof(json) === "string" ? JSON.parse(vm.getString(json)) : undefined
  }

  // Only the executor supplies binding names.
  const source = `(async function(inputs){
    "use strict";
    inputs=JSON.parse(inputs);
    const {${Object.keys(bindings).join(",")}}=inputs;
    ${body}
  })`
  const script = unwrap(vm.evalCode(source, "workflow.js", { type: "global" }))
  const promise = unwrap(vm.callFunction(script, vm.undefined, vm.newString(inputs)))
  for (;;) {
    if (interrupted()) throw interruption()
    const state = vm.getPromiseState(promise)
    if (state.type === "fulfilled") return read(state.value)
    if (state.type === "rejected") throw failure(state.error)
    if (!vm.runtime.hasPendingJob())
      throw new Error("Workflow script returned an unsettled promise")
    unwrap(vm.runtime.executePendingJobs(32))
  }
}
