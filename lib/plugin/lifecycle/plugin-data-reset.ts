import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { captureDatabaseScope, getDb } from "@/lib/db/schema"
import {
  pluginSettingsStorageKey,
  PluginStorageAccountError,
  removeBrowserStorageEntry,
} from "../api/storage-api"
import { isValidPluginId } from "../core/basic-validation"
import { isMirroredPluginClient } from "../core/mirrored-client"
import { clearPluginTables } from "../dexie/bridge"
import { readPluginRecordFacts } from "../registries/plugin-liveness"
import {
  getPluginRuntimeAccountId,
  getPluginRuntimeAccountRevision,
} from "../security/account-runtime-gate"

export type PluginDataTarget =
  { kind: "registered" } | { kind: "preferences" } | { kind: "entry"; key: string }

export function capturePluginDataScope() {
  const db = captureDatabaseScope()
  const accountId = getActiveAccountId()
  const revision = getPluginRuntimeAccountRevision()
  return {
    accountId,
    identity: `${db.databaseEpoch}:${revision}`,
    isCurrent: () =>
      db.isActive() &&
      getPluginRuntimeAccountRevision() === revision &&
      getPluginRuntimeAccountId() === accountId,
  }
}

type PluginDataScope = ReturnType<typeof capturePluginDataScope>

export class PluginDataResetError extends Error {
  constructor(readonly code: "scopeChanged" | "mirroredBlocked" | "disableFirst") {
    super(code)
  }
}

export function pluginCanWriteBack(pluginId: string): boolean {
  const status = readPluginRecordFacts(pluginId)?.status
  return (
    status !== undefined &&
    ["enabled", "enabling", "disabling", "loading", "unloading", "updating"].includes(status)
  )
}

export async function resetPluginData(
  scope: PluginDataScope,
  pluginId: string,
  target: PluginDataTarget
): Promise<void> {
  if (!isValidPluginId(pluginId)) throw new TypeError("Invalid plugin ID")
  const check = () => {
    if (isMirroredPluginClient()) throw new PluginDataResetError("mirroredBlocked")
    if (!scope.isCurrent()) throw new PluginDataResetError("scopeChanged")
    if (target.kind !== "registered" && pluginCanWriteBack(pluginId))
      throw new PluginDataResetError("disableFirst")
  }
  check()
  switch (target.kind) {
    case "registered":
      await clearPluginTables(() => {
        check()
        return getDb()
      }, pluginId)
      break
    case "preferences":
      localStorage.removeItem(pluginSettingsStorageKey(scope.accountId, pluginId))
      break
    case "entry":
      try {
        await removeBrowserStorageEntry(pluginId, target.key, check)
      } catch (error) {
        if (error instanceof PluginStorageAccountError)
          throw new PluginDataResetError("scopeChanged")
        throw error
      }
      break
  }
}
