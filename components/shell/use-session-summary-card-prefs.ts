"use client"

/**
 * Read + change which rows the session summary card / docked sidebar shows.
 *
 * The six contract rows live on `settings.sessionSummaryCard`, written through
 * `useSettingsStore.save()` — preserving `@cognia/plugin-contract` compatibility
 * without bumping the plugin authoring kit pin. The three O4 inspection rows
 * (`context`, `subagents`, `environment`) persist via `persistLocalStorage()`
 * (Node ≥ 26 / SSR / blocked-storage safe) with strict visibility validation.
 */

import { useCallback, useMemo } from "react"
import { create } from "zustand"
import { persist } from "zustand/middleware"

import { persistLocalStorage } from "@/stores/persist-storage"
import { useSettingsStore } from "@/stores/settings/settings-store"
import {
  DEFAULT_SUMMARY_CARD_ROWS,
  SUMMARY_CARD_ROW_IDS,
  resolveSummaryCardRows,
  type SummaryCardRowId,
  type SummaryCardRowVisibility,
} from "@cognia/plugin-contract/types/shell/session-summary-card"

export type ExtraSummaryCardRowId = "context" | "subagents" | "environment"

export type ExtendedSummaryCardRowId = SummaryCardRowId | ExtraSummaryCardRowId

export const EXTENDED_SUMMARY_CARD_ROW_IDS: readonly ExtendedSummaryCardRowId[] = [
  "context",
  "progress",
  "needsYou",
  "changes",
  "subagents",
  "artifacts",
  "sources",
  "environment",
  "sharing",
] as const

export const DEFAULT_EXTRA_SUMMARY_CARD_ROWS: Readonly<
  Record<ExtraSummaryCardRowId, SummaryCardRowVisibility>
> = {
  context: "always",
  subagents: "auto",
  environment: "always",
}

const CONTRACT_ROW_ID_SET = new Set<string>(SUMMARY_CARD_ROW_IDS)

function isContractRowId(id: ExtendedSummaryCardRowId): id is SummaryCardRowId {
  return CONTRACT_ROW_ID_SET.has(id)
}

function isVisibility(value: unknown): value is SummaryCardRowVisibility {
  return value === "always" || value === "auto" || value === "never"
}

function resolveExtraRow(
  stored: Partial<Record<ExtraSummaryCardRowId, unknown>> | undefined,
  id: ExtraSummaryCardRowId
): SummaryCardRowVisibility {
  const candidate = stored?.[id]
  return isVisibility(candidate) ? candidate : DEFAULT_EXTRA_SUMMARY_CARD_ROWS[id]
}

interface ExtraSummaryRowsStore {
  extraRows: Partial<Record<ExtraSummaryCardRowId, SummaryCardRowVisibility>>
  setExtraRow: (id: ExtraSummaryCardRowId, visibility: SummaryCardRowVisibility) => void
  resetExtraRows: () => void
}

export const useExtraSummaryRowsStore = create<ExtraSummaryRowsStore>()(
  persist(
    (set) => ({
      extraRows: {},
      setExtraRow: (id, visibility) =>
        set((state) => ({ extraRows: { ...state.extraRows, [id]: visibility } })),
      resetExtraRows: () => set({ extraRows: {} }),
    }),
    {
      name: "cognia-summary-extra-rows-v1",
      storage: persistLocalStorage(),
    }
  )
)

export interface UseSessionSummaryCardPrefs {
  rows: Record<ExtendedSummaryCardRowId, SummaryCardRowVisibility>
  /** True when every row is at its shipped visibility. */
  isDefault: boolean
  setRow: (id: ExtendedSummaryCardRowId, visibility: SummaryCardRowVisibility) => Promise<void>
  reset: () => Promise<void>
}

export function useSessionSummaryCardPrefs(): UseSessionSummaryCardPrefs {
  const save = useSettingsStore((s) => s.save)
  // The single field, not the whole settings object: every write swaps in a
  // fresh `settings` reference and this hook sits in the chat header.
  const stored = useSettingsStore((s) => s.settings?.sessionSummaryCard)
  const extraStored = useExtraSummaryRowsStore((s) => s.extraRows)
  const setExtraRow = useExtraSummaryRowsStore((s) => s.setExtraRow)
  const resetExtraRows = useExtraSummaryRowsStore((s) => s.resetExtraRows)

  const rows = useMemo<Record<ExtendedSummaryCardRowId, SummaryCardRowVisibility>>(
    () => ({
      ...resolveSummaryCardRows(stored),
      context: resolveExtraRow(extraStored, "context"),
      subagents: resolveExtraRow(extraStored, "subagents"),
      environment: resolveExtraRow(extraStored, "environment"),
    }),
    [extraStored, stored]
  )

  const isDefault = useMemo(() => {
    const contractDefault = (Object.keys(DEFAULT_SUMMARY_CARD_ROWS) as SummaryCardRowId[]).every(
      (id) => rows[id] === DEFAULT_SUMMARY_CARD_ROWS[id]
    )
    const extraDefault = (
      Object.keys(DEFAULT_EXTRA_SUMMARY_CARD_ROWS) as ExtraSummaryCardRowId[]
    ).every((id) => rows[id] === DEFAULT_EXTRA_SUMMARY_CARD_ROWS[id])
    return contractDefault && extraDefault
  }, [rows])

  const setRow = useCallback(
    async (id: ExtendedSummaryCardRowId, visibility: SummaryCardRowVisibility) => {
      if (isContractRowId(id)) {
        await save({ sessionSummaryCard: { rows: { ...(stored?.rows ?? {}), [id]: visibility } } })
      } else {
        setExtraRow(id, visibility)
      }
    },
    [save, setExtraRow, stored]
  )

  const reset = useCallback(async () => {
    resetExtraRows()
    await save({ sessionSummaryCard: { rows: {} } })
  }, [resetExtraRows, save])

  return { rows, isDefault, setRow, reset }
}
