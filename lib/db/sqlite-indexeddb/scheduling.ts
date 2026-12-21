/**
 * Macrotask scheduler for IndexedDB request and transaction dispatch.
 *
 * IndexedDB transactions MUST schedule database tasks on the macrotask queue
 * (`setImmediate`), never on `process.nextTick` or microtasks, so Dexie's
 * Promise/PSD continuations drain before a transaction checks for auto-commit.
 *
 * We capture real `setImmediate` at module evaluation time (before Jest's
 * fake timers can replace globals) and preserve the `jsdom` escape hatch for
 * environments where jsdom hides `setImmediate`. Never uses `MessageChannel`
 * because `scripts/test/audit-db-fixtures.mjs` excludes only
 * `["setImmediate", "nextTick", "queueMicrotask"]` from fake timers.
 */

type ImmediateFn = (fn: () => void) => unknown

function resolveNativeSetImmediate(): ImmediateFn | undefined {
  if (typeof globalThis.setImmediate === "function") {
    return globalThis.setImmediate.bind(globalThis)
  }
  // jsdom hides setImmediate on its sandbox global; retrieve Node's real one
  // through the outer realm constructor when running inside jsdom.
  if (
    typeof navigator !== "undefined" &&
    /jsdom/i.test(navigator.userAgent) &&
    typeof Node === "function"
  ) {
    try {
      const outerFunction = Node.constructor as new (body: string) => () => ImmediateFn | undefined
      const candidate = new outerFunction(
        "return typeof setImmediate === 'function' ? setImmediate : undefined"
      )()
      if (typeof candidate === "function") return candidate
    } catch {
      // Fall back to setTimeout below.
    }
  }
  return undefined
}

const capturedSetImmediate = resolveNativeSetImmediate()
const capturedSetTimeout = globalThis.setTimeout.bind(globalThis)

export function queueTask(fn: () => void): void {
  const immediate =
    (typeof globalThis.setImmediate === "function" ? globalThis.setImmediate : undefined) ??
    capturedSetImmediate
  if (immediate) {
    immediate(fn)
    return
  }
  capturedSetTimeout(fn, 0)
}
