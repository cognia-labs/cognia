/**
 * What a "clear data" run still owes after its database work, kept in this
 * device's localStorage so a reload, a crash or a locked keyring does not turn
 * into data nobody knows is left behind.
 *
 * One record per database. It holds names only (secret references, OAuth keys),
 * never a secret, and nothing acts on it by itself: it is shown to the user,
 * who retries or dismisses it.
 */

import type { McpStoredCredentials } from "@/lib/mcp/stored-credentials"

/** What a reset removes outside the database. */
export type ResetCleanupStep =
  | "providerSecrets"
  | "syncSecrets"
  | "mcpSecrets"
  | "workflowKeys"
  | "browserPreview"
  | "passwordVault"
  | "appData"

export interface ResetTarget {
  databaseName: string
  localAccountId: string
}

export interface ResetRecord extends ResetTarget {
  /**
   * The run stopped while it was still deleting databases, so some of the data
   * may be left. Only running the reset again finishes that.
   */
  interrupted: boolean
  steps: ResetCleanupStep[]
  /** Names of the MCP credentials to remove. `null`: they could not be listed. */
  mcp: McpStoredCredentials | null
  /** Ids of the workflow step keys to remove. `null`: they could not be listed. */
  workflowKeys: string[] | null
}

/** Account first, so deleting an account sweeps its records (`account-storage-registry`). */
const recordKey = ({ localAccountId, databaseName }: ResetTarget) =>
  `cognia-reset-pending:${localAccountId}:${databaseName}`
const STEPS: readonly ResetCleanupStep[] = [
  "providerSecrets",
  "syncSecrets",
  "mcpSecrets",
  "workflowKeys",
  "browserPreview",
  "passwordVault",
  "appData",
]

/** Used where localStorage is denied: the record then lasts as long as the page. */
const inMemory = new Map<string, ResetRecord>()

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string")

function parseRecord(raw: string, target: ResetTarget): ResetRecord | null {
  try {
    const value = JSON.parse(raw) as Partial<ResetRecord> | null
    if (!value || !isStringArray(value.steps)) return null
    return {
      databaseName: target.databaseName,
      localAccountId: target.localAccountId,
      interrupted: value.interrupted === true,
      steps: STEPS.filter((step) => value.steps!.includes(step)),
      mcp:
        value.mcp && isStringArray(value.mcp.secretRefs) && isStringArray(value.mcp.oauthKeys)
          ? { secretRefs: value.mcp.secretRefs, oauthKeys: value.mcp.oauthKeys }
          : null,
      workflowKeys: isStringArray(value.workflowKeys) ? value.workflowKeys : null,
    }
  } catch {
    return null
  }
}

export function readResetRecord(target: ResetTarget): ResetRecord | null {
  const key = recordKey(target)
  try {
    const raw = window.localStorage.getItem(key)
    if (raw !== null) return parseRecord(raw, target)
  } catch {
    // Fall through to the page's own copy.
  }
  return inMemory.get(key) ?? null
}

/** Store the record, or drop it once nothing is owed. */
export function writeResetRecord(record: ResetRecord): void {
  if (!record.interrupted && record.steps.length === 0) {
    dropResetRecord(record)
    return
  }
  const key = recordKey(record)
  try {
    window.localStorage.setItem(key, JSON.stringify(record))
    inMemory.delete(key)
  } catch {
    inMemory.set(key, record)
  }
}

export function dropResetRecord(target: ResetTarget): void {
  const key = recordKey(target)
  inMemory.delete(key)
  try {
    window.localStorage.removeItem(key)
  } catch {
    // Nothing could have been stored either.
  }
}
