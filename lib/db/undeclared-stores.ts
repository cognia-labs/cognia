/**
 * Keeps object stores a build does not declare through a Dexie upgrade.
 *
 * Dexie ends every upgrade by deleting each physical store missing from the
 * code's schema. `CogniaDB` declares only the core stores, while a database
 * from before plugins had databases of their own still holds plugin rows in
 * `<pluginId>:<table>` stores, waiting for that plugin's cutover
 * (`lib/plugin/dexie/legacy-cutover.ts`). A plugin that stays disabled can
 * leave them there across any number of schema versions.
 *
 * The deletion is refused inside the upgrade transaction itself, so every path
 * that opens the database is covered, not only boot. Declaring the stores to
 * Dexie instead would rebuild its Table objects in the middle of an open, and
 * a query that triggered the open would be left holding a dead one.
 */

/** `factory`, whose upgrades delete only the stores for which `mayDelete` is true. */
export function keepUndeclaredStores(
  factory: IDBFactory,
  mayDelete: (storeName: string) => boolean
): IDBFactory {
  return new Proxy(factory, {
    get(target, property) {
      const member: unknown = Reflect.get(target, property, target)
      if (typeof member !== "function") return member
      if (property !== "open") return member.bind(target)
      return (...args: Parameters<IDBFactory["open"]>) => {
        const request = target.open(...args)
        // Registered before Dexie sets its own handler, so it runs first.
        request.addEventListener("upgradeneeded", () => {
          const database = request.result
          const deleteStore = database.deleteObjectStore.bind(database)
          database.deleteObjectStore = (name) => {
            if (mayDelete(name)) deleteStore(name)
          }
        })
        return request
      }
    },
  })
}
