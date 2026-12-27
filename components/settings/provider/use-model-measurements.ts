"use client"

import { useLiveQuery } from "dexie-react-hooks"
import { useNow } from "next-intl"

import { useHealthMetricsStore } from "@/stores/settings/health-metrics-store"

import { measureModels, type ModelMeasurements, type ModelRef } from "./model-measurements"

/**
 * Measurements by the caller's key for each model, kept current as chats and
 * speed tests finish. A model is missing until its records were read once.
 */
export function useModelMeasurements(
  models: readonly (ModelRef & { key: string })[]
): ReadonlyMap<string, ModelMeasurements> | undefined {
  // Records age out of their windows while the page stays open.
  const minute = Math.floor(useNow({ updateInterval: 60_000 }).getTime() / 60_000)
  const buckets = useHealthMetricsStore((state) => state.buckets)
  return useLiveQuery(async () => {
    const measured = await measureModels(models)
    return new Map(models.map(({ key }, index) => [key, measured[index]]))
  }, [models.map(({ key }) => key).join("\n"), minute, buckets])
}
