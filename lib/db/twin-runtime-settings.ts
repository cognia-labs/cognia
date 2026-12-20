/**
 * Persisted twin runtime configuration: the distillation switch, the distill
 * LLM and the always-redacted name hints. Stored as a single row in the
 * `settings` Dexie table under the id `twin-runtime` so we don't fork the
 * existing settings infrastructure (single-row singleton + reactive
 * `useLiveQuery`). The embedding model and vector store are the retrieval
 * settings (`lib/retrieval/settings-store.ts`).
 *
 * The LLM key is resolved through the shared credential seam. The Dexie row
 * stores a stable reference only; a key found inline in the row is ignored.
 */

import { getDb } from "./schema"
import {
  DEFAULT_TWIN_RUNTIME_SETTINGS,
  type TwinRuntimeSettings,
} from "@cognia/plugin-contract/types/twin/index"
import { createKeyringStore } from "@/lib/credentials/keyring-store"

const TWIN_RUNTIME_ID = "twin-runtime"

type TwinRuntimeSecretSlot = "llm"

interface TwinRuntimeSettingsRow {
  id: string
  payload: TwinRuntimeSettings
  /** Keyed by slot; slots of fields the row no longer has are deleted on save. */
  secretRefs?: Record<string, string>
}

const secretStore = createKeyringStore("twin-runtime")
const SECRET_KEY_BY_SLOT: Record<TwinRuntimeSecretSlot, string> = {
  llm: "llm-api-key",
}

function isTwinRuntimeRow(row: unknown): row is TwinRuntimeSettingsRow {
  if (!row || typeof row !== "object") return false
  const candidate = row as { id?: unknown; payload?: unknown }
  if (candidate.id !== TWIN_RUNTIME_ID) return false
  return !!candidate.payload && typeof candidate.payload === "object"
}

// `settings.get` is typed against the singleton AppSettings shape (id =
// "singleton"). The twin runtime row breaks that constraint deliberately — we
// piggy-back on the same table to avoid a schema bump just for one config
// blob. Wrap every Dexie touch in a small adapter so the cast lives in one
// place rather than scattered across consumers.
function settingsTable() {
  return getDb().settings as unknown as {
    get(id: string): Promise<unknown>
    put(row: unknown): Promise<unknown>
  }
}

export async function getTwinRuntimeSettings(): Promise<TwinRuntimeSettings> {
  const row = await settingsTable().get(TWIN_RUNTIME_ID)
  if (!isTwinRuntimeRow(row)) return { ...DEFAULT_TWIN_RUNTIME_SETTINGS }
  // Only the fields the row still has: a stored row from an older release may
  // carry retired ones (the embedding and vector store moved to retrieval).
  const payload = row.payload as Partial<TwinRuntimeSettings>
  const settings: TwinRuntimeSettings = {
    workerEnabled: payload.workerEnabled ?? DEFAULT_TWIN_RUNTIME_SETTINGS.workerEnabled,
    llm: { ...DEFAULT_TWIN_RUNTIME_SETTINGS.llm, ...payload.llm, apiKey: "" },
    extraNameHints: payload.extraNameHints ?? DEFAULT_TWIN_RUNTIME_SETTINGS.extraNameHints,
  }
  const llmRef = row.secretRefs?.llm
  if (llmRef) {
    const value = await secretStore.load(llmRef)
    if (value) settings.llm.apiKey = value
  }
  return settings
}

export async function saveTwinRuntimeSettings(payload: TwinRuntimeSettings): Promise<void> {
  const existing = await settingsTable().get(TWIN_RUNTIME_ID)
  const previousRefs = isTwinRuntimeRow(existing) ? (existing.secretRefs ?? {}) : {}
  const secretRefs: Partial<Record<TwinRuntimeSecretSlot, string>> = {}
  const persistent = secretStore.isPersistent?.() ?? false

  const llmKey = payload.llm.apiKey.trim()
  if (llmKey) {
    await secretStore.save(SECRET_KEY_BY_SLOT.llm, llmKey)
    secretRefs.llm = SECRET_KEY_BY_SLOT.llm
  } else if (previousRefs.llm) {
    if (persistent) {
      await secretStore.delete(previousRefs.llm)
    } else {
      // The Web Vault may have been locked between read and save. Preserve
      // the durable reference rather than orphaning an encrypted secret that
      // cannot currently be inspected or deleted.
      secretRefs.llm = previousRefs.llm
    }
  }
  // A ref for a slot this row no longer has (the embedding and vector-store
  // keys moved to the retrieval settings) points at a key nothing reads.
  if (persistent) {
    for (const [slot, ref] of Object.entries(previousRefs)) {
      if (slot !== "llm") await secretStore.delete(ref)
    }
  }

  const row: TwinRuntimeSettingsRow = {
    id: TWIN_RUNTIME_ID,
    payload: { ...payload, llm: { ...payload.llm, apiKey: "" } },
    ...(Object.keys(secretRefs).length > 0 ? { secretRefs } : {}),
  }
  await settingsTable().put(row)
}

/**
 * `useLiveQuery`-friendly observer. Returns the live row (defaults applied).
 * Components subscribe via `useLiveQuery(observeTwinRuntimeSettings)`.
 */
export function observeTwinRuntimeSettings(): Promise<TwinRuntimeSettings> {
  return getTwinRuntimeSettings()
}
