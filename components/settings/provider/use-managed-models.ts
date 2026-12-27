"use client"

import { useMemo } from "react"

import { useProviderCatalogRevision } from "@/hooks/ai/use-provider-availability"

import {
  listEmbeddingModels,
  listManagedModels,
  modelListSource,
  type EmbeddingModel,
  type ManagedModel,
  type ModelListSource,
  type ProviderSettingsRow,
} from "./managed-models"

/** One provider's models and whose list they are, kept current with the catalogs. */
export function useManagedModels(
  providerId: string,
  settings: ProviderSettingsRow | undefined
): { models: readonly ManagedModel[]; source: ModelListSource } {
  const revision = useProviderCatalogRevision()
  return useMemo(
    () => ({
      models: listManagedModels(providerId, settings),
      source: modelListSource(providerId, settings),
    }),
    // The catalogs are read inside, outside React's view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [providerId, settings, revision]
  )
}

/** One provider's embedding models, kept current with the catalogs. */
export function useEmbeddingModels(
  providerId: string,
  settings: ProviderSettingsRow | undefined
): readonly EmbeddingModel[] {
  const revision = useProviderCatalogRevision()
  return useMemo(
    () => listEmbeddingModels(providerId, settings),
    // The catalogs are read inside, outside React's view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [providerId, settings, revision]
  )
}
