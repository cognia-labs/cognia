/**
 * The retrieval settings row (ADR-0115 §12.2): one row of the `settings` Dexie
 * table under the id `retrieval-runtime`, beside the singleton app settings,
 * so it keeps the table's single-row + `useLiveQuery` infrastructure.
 *
 * Keys never stay in the row. Each one is written to the `retrieval-runtime`
 * keyring namespace and the row keeps only the reference; a key found inline
 * in a stored row is ignored.
 *
 * Saving does two more durable steps after the row lands: on desktop it
 * registers the cloud vector backend with the Rust credential registry and
 * points plugin `ctx.vector` at the same backend and embedding model, and when
 * what the corpora are indexed with changed (embedding model or vector
 * backend) it queues one rebuild per corpus (`./reindex.ts`).
 */

import { getDb } from "@/lib/db/schema"
import { isTauri } from "@/lib/tauri"
import { createKeyringStore } from "@/lib/credentials/keyring-store"
import { useVectorStore, type VectorSettings } from "@/stores/vector/vector-store"
import {
  DEFAULT_RETRIEVAL_SETTINGS,
  normalizeRetrievalBudget,
  type RetrievalModelChoice,
  type RetrievalSettings,
} from "@/types/retrieval/settings"
import { retrievalProfileFingerprint } from "./fingerprint"
import { enqueueRetrievalReindex } from "./reindex"
import { persistRetrievalVectorCredentials } from "./vector-credentials"

export const RETRIEVAL_SETTINGS_ROW_ID = "retrieval-runtime"

type RetrievalSecretSlot = "embedding" | "qdrant" | "pinecone" | "weaviate" | "milvus"

interface RetrievalSettingsRow {
  id: typeof RETRIEVAL_SETTINGS_ROW_ID
  payload: RetrievalSettings
  secretRefs?: Partial<Record<RetrievalSecretSlot, string>>
  /**
   * What the corpora were last queued to be indexed with
   * (`retrievalProfileFingerprint`). A save that changes it queues a rebuild.
   */
  indexFingerprint?: string
}

const secretStore = createKeyringStore(RETRIEVAL_SETTINGS_ROW_ID)
const SECRET_KEY_BY_SLOT: Record<RetrievalSecretSlot, string> = {
  embedding: "embedding-api-key",
  qdrant: "vector-qdrant-api-key",
  pinecone: "vector-pinecone-api-key",
  weaviate: "vector-weaviate-api-key",
  milvus: "vector-milvus-token",
}

function isRetrievalSettingsRow(row: unknown): row is RetrievalSettingsRow {
  if (!row || typeof row !== "object") return false
  const candidate = row as { id?: unknown; payload?: unknown }
  return (
    candidate.id === RETRIEVAL_SETTINGS_ROW_ID &&
    !!candidate.payload &&
    typeof candidate.payload === "object"
  )
}

// `settings` is typed against the singleton AppSettings row. This row shares
// the table on purpose (no schema bump for one config blob); the cast lives here.
function settingsTable() {
  return getDb().settings as unknown as {
    get(id: string): Promise<unknown>
    put(row: unknown): Promise<unknown>
  }
}

/**
 * The default vector backend, decided at call time: `isTauri()` is false in
 * the static-export build, so the shared default stays the web baseline and
 * only a desktop read flips to the local `native` store.
 */
function defaultVectorBackend(): RetrievalSettings["storage"]["vectorBackend"] {
  return isTauri() ? "native" : DEFAULT_RETRIEVAL_SETTINGS.storage.vectorBackend
}

function defaults(): RetrievalSettings {
  return {
    ...DEFAULT_RETRIEVAL_SETTINGS,
    storage: { ...DEFAULT_RETRIEVAL_SETTINGS.storage, vectorBackend: defaultVectorBackend() },
    embedding: { ...DEFAULT_RETRIEVAL_SETTINGS.embedding },
    reranker: { ...DEFAULT_RETRIEVAL_SETTINGS.reranker },
    queryExpansion: { ...DEFAULT_RETRIEVAL_SETTINGS.queryExpansion },
    budget: { ...DEFAULT_RETRIEVAL_SETTINGS.budget },
  }
}

/** Fill whatever a stored payload lacks from the defaults, field group by field group. */
function withDefaults(payload: Partial<RetrievalSettings>): RetrievalSettings {
  const base = defaults()
  return {
    storage: { ...base.storage, ...payload.storage },
    embedding: { ...base.embedding, ...payload.embedding },
    reranker: { ...base.reranker, ...payload.reranker },
    queryExpansion: { ...base.queryExpansion, ...payload.queryExpansion },
    budget: normalizeRetrievalBudget(payload.budget),
  }
}

export async function getRetrievalSettings(): Promise<RetrievalSettings> {
  const row = await settingsTable().get(RETRIEVAL_SETTINGS_ROW_ID)
  if (!isRetrievalSettingsRow(row)) return defaults()
  const merged = stripInlineSecrets(withDefaults(row.payload))
  if (row.secretRefs) await hydrateSecretReferences(merged, row.secretRefs)
  return merged
}

/** `useLiveQuery`-friendly observer: the live row with defaults and keys applied. */
export function observeRetrievalSettings(): Promise<RetrievalSettings> {
  return getRetrievalSettings()
}

export interface SaveRetrievalSettingsResult {
  /** True when the save changed what the corpora are indexed with and queued a rebuild. */
  reindexQueued: boolean
}

export async function saveRetrievalSettings(
  payload: RetrievalSettings
): Promise<SaveRetrievalSettingsResult> {
  const existing = await settingsTable().get(RETRIEVAL_SETTINGS_ROW_ID)
  const previous = isRetrievalSettingsRow(existing) ? existing : undefined
  const secretRefs: Partial<Record<RetrievalSecretSlot, string>> = {}

  for (const [slot, value] of Object.entries(secretValues(payload)) as [
    RetrievalSecretSlot,
    string,
  ][]) {
    const key = SECRET_KEY_BY_SLOT[slot]
    const previousRef = previous?.secretRefs?.[slot]
    if (value) {
      await secretStore.save(key, value)
      secretRefs[slot] = key
    } else if (previousRef) {
      if (secretStore.isPersistent?.()) {
        await secretStore.delete(previousRef)
      } else {
        // The Web Vault may have locked between read and save. Keep the
        // reference rather than orphan a secret that cannot be deleted now.
        secretRefs[slot] = previousRef
      }
    }
  }

  const fingerprint = retrievalProfileFingerprint(payload)
  const row: RetrievalSettingsRow = {
    id: RETRIEVAL_SETTINGS_ROW_ID,
    payload: stripInlineSecrets({ ...payload, budget: normalizeRetrievalBudget(payload.budget) }),
    ...(Object.keys(secretRefs).length > 0 ? { secretRefs } : {}),
    indexFingerprint: fingerprint,
  }
  await settingsTable().put(row)

  // A first save with no embedding indexes nothing differently from the
  // keyword-only default, so only a real change of profile queues a rebuild.
  const previousFingerprint = previous?.indexFingerprint ?? "keyword"
  const reindexQueued = previousFingerprint !== fingerprint
  if (reindexQueued) await enqueueRetrievalReindex({ profileFingerprint: fingerprint })

  if (isTauri()) {
    // The credential registry is a separate durable step that runs only once
    // the row has landed, so a locked keyring or a failed command still lets
    // the user save their way out of a broken configuration. The failure
    // propagates and the settings form reports it.
    try {
      syncPluginVectorSettings(payload, await persistRetrievalVectorCredentials(payload))
    } catch (cause) {
      syncPluginVectorSettings(payload, undefined)
      throw cause
    }
  }
  return { reindexQueued }
}

/**
 * Drop the picked reranker and expansion models that `lost` names, so each goes
 * back to its key-free path. Neither changes what the corpora are indexed with,
 * and the keys beside them are not read.
 */
export async function clearRetrievalModels(
  lost: (choice: { providerId?: string; model?: string }) => boolean
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.settings, async () => {
    const row = await settingsTable().get(RETRIEVAL_SETTINGS_ROW_ID)
    if (!isRetrievalSettingsRow(row)) return
    const without = <T extends { model?: RetrievalModelChoice }>(block: T): T =>
      block?.model && lost({ providerId: block.model.providerOverride, model: block.model.model })
        ? { ...block, model: undefined }
        : block
    const { reranker, queryExpansion } = row.payload
    const payload = {
      ...row.payload,
      reranker: without(reranker),
      queryExpansion: without(queryExpansion),
    }
    if (payload.reranker === reranker && payload.queryExpansion === queryExpansion) return
    await settingsTable().put({ ...row, payload })
  })
}

/** Point plugin `ctx.vector` (`stores/vector/vector-store.ts`) at the same backend and model. */
function syncPluginVectorSettings(
  payload: RetrievalSettings,
  vectorConfigId: string | undefined
): void {
  const backend = payload.storage.vectorBackend
  const patch: Partial<VectorSettings> = {
    provider: backend,
    embeddingProvider: payload.embedding.provider,
    embeddingModel: payload.embedding.model,
  }
  if (vectorConfigId) {
    const configKey = `${backend}ConfigId` as keyof Pick<
      VectorSettings,
      | "pineconeConfigId"
      | "qdrantConfigId"
      | "chromaConfigId"
      | "milvusConfigId"
      | "weaviateConfigId"
    >
    patch[configKey] = vectorConfigId
  }
  useVectorStore.getState().setSettings(patch)
}

function secretValues(payload: RetrievalSettings): Record<RetrievalSecretSlot, string> {
  return {
    embedding: payload.embedding.apiKey.trim(),
    qdrant: payload.storage.qdrant?.apiKey?.trim() ?? "",
    pinecone: payload.storage.pinecone?.apiKey.trim() ?? "",
    weaviate: payload.storage.weaviate?.apiKey?.trim() ?? "",
    milvus: payload.storage.milvus?.token?.trim() ?? "",
  }
}

function stripInlineSecrets(payload: RetrievalSettings): RetrievalSettings {
  const storage = payload.storage
  return {
    ...payload,
    embedding: { ...payload.embedding, apiKey: "" },
    storage: {
      ...storage,
      ...(storage.qdrant ? { qdrant: { ...storage.qdrant, apiKey: undefined } } : {}),
      ...(storage.pinecone ? { pinecone: { ...storage.pinecone, apiKey: "" } } : {}),
      ...(storage.weaviate ? { weaviate: { ...storage.weaviate, apiKey: undefined } } : {}),
      ...(storage.milvus ? { milvus: { ...storage.milvus, token: undefined } } : {}),
    },
  }
}

async function hydrateSecretReferences(
  payload: RetrievalSettings,
  refs: Partial<Record<RetrievalSecretSlot, string>>
): Promise<void> {
  const loaded = await Promise.all(
    (Object.entries(refs) as [RetrievalSecretSlot, string][]).map(
      async ([slot, key]) => [slot, await secretStore.load(key)] as const
    )
  )
  const storage = payload.storage
  for (const [slot, value] of loaded) {
    if (!value) continue
    if (slot === "embedding") payload.embedding.apiKey = value
    else if (slot === "qdrant" && storage.qdrant) storage.qdrant.apiKey = value
    else if (slot === "pinecone" && storage.pinecone) storage.pinecone.apiKey = value
    else if (slot === "weaviate" && storage.weaviate) storage.weaviate.apiKey = value
    else if (slot === "milvus" && storage.milvus) storage.milvus.token = value
  }
}
