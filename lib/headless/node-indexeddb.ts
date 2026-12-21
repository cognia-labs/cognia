/**
 * Node IndexedDB shim (ADR-0059 / T-A1).
 *
 * Canonical home of the Node IndexedDB installer shared by `cognia serve` and
 * the standalone CLI: installs the `node:sqlite`-backed W3C `IDBFactory` plus
 * a minimal `window` / Web Storage shim so the desktop `getDb()` works in Node
 * with real on-disk on-demand SQLite storage (or `:memory:` SQLite before a
 * disk store root is bound).
 *
 * Never imported by browser code paths; `lib/db/sqlite-indexeddb` loads lazily
 * so `node:sqlite` stays out of every web/mobile bundle.
 */
import Dexie from "dexie"
import type { InstallSqliteIndexedDbOptions, SqliteIDBFactory } from "@/lib/db/sqlite-indexeddb"

/** In-memory Web Storage — enough for lib modules that persist small UI/state
 * blobs via `window.localStorage` / `sessionStorage`. Non-durable by design:
 * the brain's durable state lives in SQLite-backed Dexie; storage-backed caches
 * just reset per process. */
function memoryStorage(): Storage {
  const map = new Map<string, string>()
  const storage = {
    get length() {
      return map.size
    },
    clear: () => map.clear(),
    getItem: (key: string) => (map.has(key) ? (map.get(key) as string) : null),
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    removeItem: (key: string) => {
      map.delete(key)
    },
    setItem: (key: string, value: string) => {
      map.set(key, String(value))
    },
  }
  return storage as Storage
}

function installMemoryStorage(
  g: Record<string, unknown>,
  key: "localStorage" | "sessionStorage"
): void {
  const descriptor = Object.getOwnPropertyDescriptor(g, key)
  if (descriptor && "value" in descriptor && descriptor.value) return

  // Node 26's built-in localStorage is a configurable accessor whose getter
  // emits an ExperimentalWarning unless --localstorage-file is configured.
  Object.defineProperty(g, key, {
    configurable: true,
    enumerable: true,
    writable: true,
    value: memoryStorage(),
  })
}

export function ensureNodeWindowShim(
  g: Record<string, unknown> = globalThis as unknown as Record<string, unknown>
): void {
  if (typeof g.window === "undefined") {
    g.window = g
    // Account boot reports diagnostics through the same event bus as the renderer.
    const events = new EventTarget()
    g.addEventListener ??= events.addEventListener.bind(events)
    g.removeEventListener ??= events.removeEventListener.bind(events)
    g.dispatchEvent ??= events.dispatchEvent.bind(events)
  }
  installMemoryStorage(g, "localStorage")
  installMemoryStorage(g, "sessionStorage")
}

/**
 * Install the `node:sqlite`-backed IndexedDB + a minimal `window` shim onto a
 * global. Idempotent and non-clobbering when `options` is omitted (matching
 * existing test and embedder expectations); pass disk options to bind (or
 * rebind) the global factory to on-disk SQLite storage.
 */
export async function installNodeIndexedDb(
  g: Record<string, unknown> = globalThis as unknown as Record<string, unknown>,
  options?: Omit<InstallSqliteIndexedDbOptions, "target">
): Promise<SqliteIDBFactory | null> {
  ensureNodeWindowShim(g)
  let factory: SqliteIDBFactory | null = null
  if (!g.indexedDB || options?.force) {
    const { installSqliteIndexedDb } = await import("@/lib/db/sqlite-indexeddb")
    factory = installSqliteIndexedDb({
      mode: "memory",
      rebindable: g === (globalThis as unknown as Record<string, unknown>),
      force: Boolean(options?.force),
      ...options,
      target: g,
    })
  }
  // Dexie 4 snapshots `globalThis.indexedDB` into `Dexie.dependencies` exactly
  // once at module evaluation time. Rebind unconditionally to the current
  // global factory so newly constructed databases attach to it.
  Dexie.dependencies.indexedDB = g.indexedDB as IDBFactory
  Dexie.dependencies.IDBKeyRange = g.IDBKeyRange as typeof IDBKeyRange
  return factory
}

/**
 * Backwards-compatible alias for {@link installNodeIndexedDb}. Installs the
 * `node:sqlite`-backed IndexedDB implementation (no `fake-indexeddb`).
 */
export async function installFakeIndexedDb(
  g: Record<string, unknown> = globalThis as unknown as Record<string, unknown>
): Promise<void> {
  await installNodeIndexedDb(g)
}
