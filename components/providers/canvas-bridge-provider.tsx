"use client"

/**
 * Mounts the two `useArtifactStore` ↔ Dexie bridges once on the client.
 *
 * Both halves of the store have a Dexie home: canvas documents
 * (`lib/canvas/dexie-bridge.ts`) and artifacts (`lib/artifacts/dexie-bridge.ts`).
 * Without the bridges the rows never reach the backup export pipeline, and — for
 * artifacts, which Dexie now owns outright — never survive a reload at all.
 *
 * Both bridges are keyed on `accountRevision` so unlocking, switching or
 * locking an account restarts them. A bridge started against one account's
 * database must not keep mirroring into another's, and only a restart re-runs
 * hydration against the database that is actually selected now.
 *
 * Monaco loader configuration stays inside `lib/canvas/monaco-loader.ts`
 * (invoked when an editor chunk loads) so `@monaco-editor/react` does not enter
 * `AppRuntime`'s eager startup graph.
 */

import { useEffect } from "react"
import { startCanvasDexieBridge } from "@/lib/canvas/dexie-bridge"
import { startArtifactDexieBridge } from "@/lib/artifacts/dexie-bridge"
import { useAccountStore } from "@/stores/account/account-store"

export function CanvasBridgeProvider({ children }: { children: React.ReactNode }) {
  const accountRevision = useAccountStore((state) => state.accountRevision)

  useEffect(() => {
    const disposeCanvas = startCanvasDexieBridge()
    const disposeArtifacts = startArtifactDexieBridge()
    return () => {
      disposeCanvas()
      disposeArtifacts()
    }
  }, [accountRevision])

  return <>{children}</>
}
