"use client"

/**
 * Vector backend settings store.
 *
 * Per-provider credentials (API keys, URLs, tokens) moved to the OS
 * keyring via the Rust side after ADR-0022 — this store now only holds
 * the provider selection, embedding config, and per-provider `configId`
 * pointers. The actual secrets are addressed by `configId` and resolved
 * server-side.
 */

import { create } from "zustand"
import { persist } from "zustand/middleware"
import { keepSavedState, persistLocalStorage, restoreFields } from "@/stores/persist-storage"
import type { VectorStoreProvider } from "@cognia/vector"
import {
  isRagEmbeddingProvider,
  type RagEmbeddingProvider,
} from "@cognia/provider-embedding/embedding-catalog"

export interface VectorSettings {
  provider: VectorStoreProvider
  embeddingProvider: RagEmbeddingProvider
  embeddingModel?: string

  // ADR-0022: per-provider config_id pointers into the OS keyring.
  // The actual secrets (api_key, url, token, …) are NOT persisted here.
  pineconeConfigId?: string
  qdrantConfigId?: string
  chromaConfigId?: string
  milvusConfigId?: string
  weaviateConfigId?: string
}

export interface VectorStoreState {
  settings: VectorSettings
  setSettings: (patch: Partial<VectorSettings>) => void
  reset: () => void
}

const PROVIDERS: readonly VectorStoreProvider[] = [
  "native",
  "chroma",
  "pinecone",
  "qdrant",
  "milvus",
  "weaviate",
]

const DEFAULTS: VectorSettings = {
  provider: "native",
  embeddingProvider: "openai",
}

export const useVectorStore = create<VectorStoreState>()(
  persist(
    (set) => ({
      settings: { ...DEFAULTS },
      setSettings: (patch) => set((state) => ({ settings: { ...state.settings, ...patch } })),
      reset: () => set({ settings: { ...DEFAULTS } }),
    }),
    {
      name: "cognia-vector-settings",
      storage: persistLocalStorage({ skipShallowEqual: true }),
      version: 2,
      // Version 1 held credentials in clear text (ADR-0022).
      migrate: keepSavedState({ startOverBefore: 2 }),
      merge: restoreFields(
        { settings: DEFAULTS },
        {
          settings: (saved) => ({
            ...saved,
            provider: PROVIDERS.includes(saved.provider) ? saved.provider : DEFAULTS.provider,
            embeddingProvider: isRagEmbeddingProvider(saved.embeddingProvider)
              ? saved.embeddingProvider
              : DEFAULTS.embeddingProvider,
          }),
        }
      ),
      partialize: (state) => ({ settings: state.settings }),
    }
  )
)
