/**
 * Account sync on the brain (ADR-0215): once the host is enrolled
 * from its terminal (`cognia-agent account-sync …`), run the data engine on
 * the brain's own database. Inert unless the serve process passed
 * `ctx.accountSync` (account sync on, `cli/src/serve/serve-command.ts`).
 */

import { registerHeadlessRuntime } from "../registry"

registerHeadlessRuntime({
  name: "account-sync",
  criticality: "optional",
  hosts: ["brain"],
  start: async (ctx) => {
    const host = ctx.accountSync
    if (!host) return
    const [{ startHeadlessAccountSync }, { ownAccountDatabase }] = await Promise.all([
      import("@/lib/account-sync/data/headless-host"),
      import("@/lib/account-sync/data/own-database"),
    ])
    const sync = startHeadlessAccountSync({
      host,
      db: () => ownAccountDatabase(ctx.localAccountId),
      log: (level, message) => ctx.log(level, message),
    })
    return () => sync.stop()
  },
})
