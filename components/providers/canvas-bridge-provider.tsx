"use client"

/**
 * Mounts the two `useArtifactStore` ↔ Dexie bridges once on the client.
 *
 * Both halves of the store have a Dexie home: canvas documents
 * (`lib/canvas/dexie-bridge.ts`) and artifacts (`lib/artifacts/dexie-bridge.ts`).
 * Without the bridges the rows never reach the backup export pipeline, and — for
 * artifacts, which Dexie now owns outright — never survive a reload at all.
 *
 * Account storage can change without a new database, and pairing can change
 * the database without a new account. Detach both writers before resetting
 * the working copy so the reset cannot be mirrored as a deletion.
 *
 * Monaco loader configuration stays inside `lib/canvas/monaco-loader.ts`
 * (invoked when an editor chunk loads) so `@monaco-editor/react` does not enter
 * `AppRuntime`'s eager startup graph.
 */

import { useEffect } from "react"
import { startCanvasDexieBridge } from "@/lib/canvas/dexie-bridge"
import { startArtifactDexieBridge } from "@/lib/artifacts/dexie-bridge"
import {
  activeDatabaseSignal,
  LEGACY_COGNIA_DB_NAME,
  onActiveDatabaseChange,
} from "@/lib/db/schema"
import { useAccountStore } from "@/stores/account/account-store"

function bindBridges() {
  // The database signal aborts before the stores receive the change.
  const lifetime = activeDatabaseSignal()
  const stopCanvas = startCanvasDexieBridge()
  const stopArtifacts = startArtifactDexieBridge()
  const stop = () => {
    stopCanvas()
    stopArtifacts()
  }
  lifetime.addEventListener("abort", stop, { once: true })
  return () => {
    lifetime.removeEventListener("abort", stop)
    if (!lifetime.aborted) stop()
  }
}

export function CanvasBridgeProvider({ children }: { children: React.ReactNode }) {
  const accountRevision = useAccountStore((state) => state.accountRevision)
  const locked = useAccountStore((state) => state.locked)

  useEffect(() => {
    if (locked) return
    let stop: (() => void) | undefined = bindBridges()
    const unsubscribe = onActiveDatabaseChange((next) => {
      stop = next === LEGACY_COGNIA_DB_NAME ? undefined : bindBridges()
    })
    return () => {
      unsubscribe()
      stop?.()
    }
  }, [accountRevision, locked])

  return <>{children}</>
}
