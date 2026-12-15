import type { QuickJSWASMModule } from "quickjs-emscripten-core"

let engine: Promise<QuickJSWASMModule> | undefined

async function loadEngine() {
  const [{ newQuickJSWASMModuleFromVariant }, { default: variant }] = await Promise.all([
    import("quickjs-emscripten-core"),
    import("@jitl/quickjs-singlefile-browser-release-sync"),
  ])
  return newQuickJSWASMModuleFromVariant(variant)
}

// Share only the WebAssembly module. Each evaluation owns a fresh heap, no
// host callbacks, module loader or I/O, and one budget across all promise jobs.
export async function evaluateWorkflowScript(
  body: string,
  bindings: Record<string, unknown>,
  signal?: AbortSignal
): Promise<unknown> {
  const quickJS = await (engine ??= loadEngine().catch((error) => {
    engine = undefined
    throw error
  }))
  const deadline = performance.now() + 5000
  const interrupted = () => Boolean(signal?.aborted) || performance.now() >= deadline
  if (interrupted()) throw new Error("Workflow run aborted")
  const vm = quickJS.newContext()
  try {
    vm.runtime.setMemoryLimit(32 * 1024 * 1024)
    vm.runtime.setMaxStackSize(512 * 1024)
    vm.runtime.setInterruptHandler(interrupted)
    // Only the executor supplies binding names. Values cross as JSON, so no
    // live objects, accessors or references from the host can enter the guest.
    const args = JSON.stringify(JSON.stringify(bindings))
    const source = `(async function(inputs){
      "use strict";
      const {${Object.keys(bindings).join(",")}}=inputs;
      ${body}
    })(JSON.parse(${args}))`
    const promise = vm.unwrapResult(vm.evalCode(source, "workflow.js", { type: "global" }))
    try {
      for (;;) {
        if (interrupted()) throw new Error("Workflow script interrupted")
        const state = vm.getPromiseState(promise)
        if (state.type !== "pending") {
          const result = vm.unwrapResult(state)
          try {
            return vm.dump(result)
          } finally {
            if (result !== promise) result.dispose()
          }
        }
        if (!vm.runtime.hasPendingJob())
          throw new Error("Workflow script returned an unsettled promise")
        vm.unwrapResult(vm.runtime.executePendingJobs(32))
      }
    } finally {
      promise.dispose()
    }
  } finally {
    vm.dispose()
  }
}
