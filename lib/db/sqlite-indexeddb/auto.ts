/**
 * Side-effect installer matching `fake-indexeddb/auto` semantics:
 * installs an in-memory `node:sqlite`-backed W3C IndexedDB implementation and
 * all `IDB*` constructors onto `globalThis`, and binds `Dexie.dependencies`.
 */
import { installSqliteIndexedDb } from "./index"

installSqliteIndexedDb({ mode: "memory", force: false })
