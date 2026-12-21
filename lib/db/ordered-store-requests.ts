/**
 * DBCore middleware that serializes mutations and subsequent reads within the
 * same IndexedDB transaction for tables whose middleware awaits async work
 * (encryption, sync-revision allocation, capture) before issuing native IDB
 * requests (DB41).
 *
 * Extracted into its own `foundation` module so `CogniaDB`, `PluginDexieDB`,
 * and `target-database-migration.ts` share one canonical ordering layer with
 * zero duplication and zero upward module-gate violations.
 */

import Dexie, { type DBCore, type DBCoreTransaction, type Middleware } from "dexie"

export function createOrderedStoreRequestsMiddleware(
  shouldOrderTable: (tableName: string) => boolean
): Middleware<DBCore> {
  return {
    stack: "dbcore",
    name: "OrderedStoreRequests",
    level: 5, // Outside the projection, capture, encryption and revision layers.
    create(down) {
      // A Dexie hook runs inside its parent mutation. Its reads must see
      // the pre-write snapshot, while independent callers await the write.
      const zones = Dexie.Promise as unknown as {
        readonly PSD: { orderedMutation?: DBCoreTransaction }
        newPSD<T>(run: () => T, scope: { orderedMutation: DBCoreTransaction }): T
      }
      const pending = new WeakMap<DBCoreTransaction, Promise<unknown>>()
      function afterWrite<T>(trans: DBCoreTransaction, run: () => Promise<T>) {
        if (zones.PSD.orderedMutation === trans) return run()
        const prior = pending.get(trans)
        return prior ? Dexie.Promise.resolve(prior).then(run) : run()
      }
      return {
        ...down,
        table(name) {
          const table = down.table(name)
          if (!shouldOrderTable(name)) return table
          return {
            ...table,
            mutate(req) {
              const work = afterWrite(req.trans, () =>
                zones.newPSD(() => table.mutate(req), { orderedMutation: req.trans })
              )
              pending.set(req.trans, work)
              const release = () => {
                if (pending.get(req.trans) === work) pending.delete(req.trans)
              }
              work.then(release, release)
              return work
            },
            get: (req) => afterWrite(req.trans, () => table.get(req)),
            getMany: (req) => afterWrite(req.trans, () => table.getMany(req)),
            count: (req) => afterWrite(req.trans, () => table.count(req)),
            query: (req) => afterWrite(req.trans, () => table.query(req)),
            openCursor: (req) => afterWrite(req.trans, () => table.openCursor(req)),
          }
        },
      }
    },
  }
}
