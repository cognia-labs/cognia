"use client"

/**
 * The app-wide half of account sync (ADR-0215 phases 2 and 3a): the
 * foreground poller, the data engine, the notification action that opens an
 * approval, the approval dialog and the merge-or-replace dialog. Mounted once
 * at the app root.
 *
 * With the build flag off this renders null before loading the sync runtime
 * chunk (`account-sync-runtime.tsx`) or running any hook: no poller, no
 * engine, no session read, no request to the sync host
 * (`account-sync-host.test.tsx`).
 */

import dynamic from "next/dynamic"

import { accountSyncEnabled } from "@/lib/account-sync/feature-flag"

const AccountSyncRuntime = dynamic(
  () => import("./account-sync-runtime").then((m) => m.AccountSyncRuntime),
  { ssr: false }
)

export function AccountSyncHost() {
  if (!accountSyncEnabled()) return null
  return <AccountSyncRuntime />
}
