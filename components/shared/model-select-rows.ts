/**
 * What the model picker lists, as data: which rows, in which order, for a query
 * and a set of filters. `model-select-panel.tsx` draws them.
 *
 * The list is flat because it is windowed: a heading is a row like a model is.
 */

import type { ReactNode } from "react"

import type { ModelOption, ProviderAvailability } from "@/lib/ai/model-options"
import { modelChoiceKey } from "@/stores/shared/model-picker-preferences-store"

/** A model within a provider group: stable id + human-readable name + the
 * synchronously-known display metadata (context window + capability flags). */
export interface GroupedModel {
  id: string
  name: string
  contextLength?: number
  supportsTools?: boolean
  supportsVision?: boolean
  supportsReasoning?: boolean
  /**
   * Listed but not selectable, with `disabledReason` saying why on the row.
   * For a model a caller knows cannot serve the surface (an external agent's
   * Cognia model without tool calling), which hiding would leave unexplained.
   */
  disabled?: boolean
  disabledReason?: string
  /**
   * The id is not a model's, so it is not printed and cannot be a favorite: an
   * external agent's own default model, or a routing alias.
   */
  hideId?: boolean
}

/**
 * A run of groups introduced once, under one label: "Cognia models" over the
 * providers an external agent can reach through the gateway. `notice` is one
 * line under the label, for why the section is disabled or what a pick does.
 */
export interface ModelGroupSection {
  id: string
  label: string
  icon?: ReactNode
  notice?: ReactNode
}

export interface ModelProviderGroup {
  providerId: string
  providerName: string
  models: GroupedModel[]
  headingAction?: ReactNode
  /**
   * Availability & credential readiness for this provider group. Populated for
   * configured Cognia providers; omitted on caller-owned external/member groups.
   */
  availability?: ProviderAvailability
  /**
   * The section this group belongs to. Consecutive groups sharing a section id
   * are introduced by one header. A group with no models still draws its
   * section header, so a section can be shown disabled with its reason.
   */
  section?: ModelGroupSection
}

/**
 * Group flat options by provider id; preserves insertion order of providers
 * (built-ins lead, custom trail) and models within each group. Each model
 * carries both its id (the value persisted on the session) and its display
 * name (what the user reads).
 */
export function groupByProvider(
  options: readonly ModelOption[],
  disabledReason?: (option: ModelOption) => string | undefined
): ModelProviderGroup[] {
  const groups = new Map<string, ModelProviderGroup>()
  const seen = new Set<string>()
  for (const option of options) {
    const key = modelChoiceKey(option.providerId, option.modelId)
    if (seen.has(key)) continue
    seen.add(key)
    const model: GroupedModel = {
      id: option.modelId,
      name: option.modelName,
      contextLength: option.contextLength,
      supportsTools: option.supportsTools,
      supportsVision: option.supportsVision,
      supportsReasoning: option.supportsReasoning,
      disabled: option.disabled,
      disabledReason: option.disabled ? disabledReason?.(option) : undefined,
    }
    const group = groups.get(option.providerId)
    if (group) group.models.push(model)
    else {
      groups.set(option.providerId, {
        providerId: option.providerId,
        providerName: option.providerName,
        models: [model],
      })
    }
  }
  return [...groups.values()]
}

export const MODEL_FILTERS = ["favorites", "ready", "vision", "tools", "reasoning"] as const
export type ModelFilter = (typeof MODEL_FILTERS)[number]

export type ModelRow =
  | { kind: "auto" | "inherit"; key: string }
  | { kind: "notice"; key: string }
  | { kind: "section"; key: string; section: ModelGroupSection }
  /** `group` is set on a provider's own heading, for its badge and action. */
  | { kind: "heading"; key: string; label: string; divided: boolean; group?: ModelProviderGroup }
  | {
      kind: "model"
      key: string
      group: ModelProviderGroup
      model: GroupedModel
      selectable: boolean
      /** Listed away from its provider's heading, so the row names the provider. */
      promoted: boolean
    }

/** One model with everything a keystroke or filter compares against. */
interface ModelEntry {
  key: string
  model: GroupedModel
  selectable: boolean
  search: SearchText
}

export interface ModelListing {
  group: ModelProviderGroup
  entries: ModelEntry[]
}

interface SearchText {
  text: string
  /** Letters and digits only, so "gpt5" and "sonnet 4.5" find the ids. */
  compact: string
}

const compact = (text: string) => text.replace(/[^\p{L}\p{N}]+/gu, "")

function searchText(text: string): SearchText {
  const lower = text.toLowerCase()
  return { text: lower, compact: compact(lower) }
}

/** Every word of the query has to be found, in any order. */
function matches({ text, compact: squeezed }: SearchText, words: readonly SearchText[]): boolean {
  return words.every(
    (word) => text.includes(word.text) || (word.compact !== "" && squeezed.includes(word.compact))
  )
}

/** Whole name or id first, then a prefix of one, then anything else. */
function matchRank(model: GroupedModel, query: string): number {
  const names = [compact(model.name.toLowerCase()), compact(model.id.toLowerCase())]
  if (names.includes(query)) return 0
  return names.some((name) => name.startsWith(query)) ? 1 : 2
}

export interface CapabilityWords {
  tools: string
  vision: string
  reasoning: string
}

/** Prepare the groups for searching. Provider groups that need setup go last. */
export function listModels(
  groups: readonly ModelProviderGroup[],
  capabilities: CapabilityWords
): ModelListing[] {
  const listing = groups.map((group): ModelListing => {
    const ready = group.availability?.status !== "needs_setup"
    return {
      group,
      entries: group.models.map((model) => ({
        key: modelChoiceKey(group.providerId, model.id),
        model,
        selectable: ready && !model.disabled,
        search: searchText(
          [
            group.providerId,
            group.providerName,
            model.name,
            model.id,
            // Searching a capability ("vision", "推理") narrows the list to the
            // rows that wear its glyph.
            model.supportsTools ? capabilities.tools : "",
            model.supportsVision ? capabilities.vision : "",
            model.supportsReasoning ? capabilities.reasoning : "",
          ].join(" ")
        ),
      })),
    }
  })
  const needsSetup = ({ group }: ModelListing) => group.availability?.status === "needs_setup"
  return [...listing.filter((item) => !needsSetup(item)), ...listing.filter(needsSetup)]
}

function passes(entry: ModelEntry, filter: ModelFilter, favorites: ReadonlySet<string>): boolean {
  switch (filter) {
    case "favorites":
      return favorites.has(entry.key)
    case "ready":
      return entry.selectable
    case "vision":
      return Boolean(entry.model.supportsVision)
    case "tools":
      return Boolean(entry.model.supportsTools)
    case "reasoning":
      return Boolean(entry.model.supportsReasoning)
  }
}

/** The filters that would narrow this list. "Ready" helps once something is not. */
export function usefulFilters(
  listing: readonly ModelListing[],
  favorites: ReadonlySet<string>
): ModelFilter[] {
  const found = new Set<ModelFilter>()
  for (const { entries } of listing) {
    for (const entry of entries) {
      if (!entry.selectable) found.add("ready")
      for (const filter of MODEL_FILTERS) {
        if (filter !== "ready" && passes(entry, filter, favorites)) found.add(filter)
      }
    }
  }
  return MODEL_FILTERS.filter((filter) => found.has(filter))
}

const MAX_VISIBLE_RECENT = 5
/** With fewer models than this, a Recent section only repeats the list. */
const RECENT_MIN_MODELS = 4

export interface ModelRowsInput {
  listing: readonly ModelListing[]
  /** Rows above the models, with the text a query is matched against. */
  routing: readonly { kind: "auto" | "inherit"; text: string }[]
  hasNotice: boolean
  favorites: readonly string[]
  recents: readonly string[]
  /** Providers whose groups the caller put first. They keep their own place. */
  leadingProviderIds: ReadonlySet<string>
  query: string
  filters: ReadonlySet<ModelFilter>
  labels: { routing: string; favorites: string; recent: string }
}

export function buildModelRows(input: ModelRowsInput): { rows: ModelRow[]; modelCount: number } {
  const { listing, filters, labels } = input
  const favorites = new Set(input.favorites)
  const query = input.query.trim().toLowerCase()
  const words = query.split(/\s+/).filter(Boolean).map(searchText)
  const rows: ModelRow[] = []
  let modelCount = 0

  const addHeading = (key: string, label: string, group?: ModelProviderGroup) =>
    rows.push({
      kind: "heading",
      key: `heading:${key}`,
      label,
      group,
      divided: rows.length > 0 && rows[rows.length - 1].kind !== "section",
    })
  const addModel = (group: ModelProviderGroup, entry: ModelEntry, promoted: boolean) => {
    modelCount += 1
    const { key, model, selectable } = entry
    rows.push({ kind: "model", key, group, model, selectable, promoted })
  }

  const routing = input.routing.filter(({ text }) => matches(searchText(text), words))
  if (routing.length > 0) {
    addHeading("routing", labels.routing)
    for (const { kind } of routing) rows.push({ kind, key: kind })
  }
  if (input.hasNotice) rows.push({ kind: "notice", key: "notice" })

  const visible = listing.map(({ group, entries }) => ({
    group,
    empty: entries.length === 0,
    entries: entries.filter(
      (entry) =>
        matches(entry.search, words) &&
        [...filters].every((filter) => passes(entry, filter, favorites))
    ),
  }))

  function addGroup(
    group: ModelProviderGroup,
    entries: readonly ModelEntry[],
    previousSection: string | undefined
  ): string | undefined {
    if (group.section && group.section.id !== previousSection) {
      rows.push({ kind: "section", key: `section:${group.section.id}`, section: group.section })
    }
    if (entries.length > 0) {
      addHeading(group.providerId, group.providerName, group)
      for (const entry of entries) addModel(group, entry, false)
    }
    return group.section?.id
  }

  /** Best match first: within a provider, between providers, between sections. */
  function addRankedGroups() {
    const squeezed = compact(query)
    const blocks = new Map<string, { rank: number; groups: RankedGroup[] }>()
    for (const { group, entries } of visible) {
      if (entries.length === 0) continue
      const ranked = entries
        .map((entry) => ({
          entry,
          rank:
            (entry.selectable ? 0 : 10) +
            matchRank(entry.model, squeezed) +
            (favorites.has(entry.key) ? 0 : 0.5),
        }))
        .sort((a, b) => a.rank - b.rank)
      const id = group.section?.id ?? `provider:${group.providerId}`
      const block = blocks.get(id) ?? { rank: Infinity, groups: [] }
      block.rank = Math.min(block.rank, ranked[0].rank)
      block.groups.push({
        group,
        rank: ranked[0].rank,
        entries: ranked.map(({ entry }) => entry),
      })
      blocks.set(id, block)
    }
    let previous: string | undefined
    for (const block of [...blocks.values()].sort((a, b) => a.rank - b.rank)) {
      for (const { group, entries } of block.groups.sort((a, b) => a.rank - b.rank)) {
        previous = addGroup(group, entries, previous)
      }
    }
  }

  if (words.length > 0) {
    addRankedGroups()
    return { rows, modelCount }
  }

  // Only a model that can be picked is promoted. One that cannot keeps its
  // place under the heading that says why and offers the way to fix it.
  const byKey = new Map(
    visible.flatMap(({ group, entries }) =>
      entries.flatMap((entry) =>
        entry.selectable && !entry.model.hideId ? [[entry.key, { group, entry }] as const] : []
      )
    )
  )
  const promoted = new Set<string>()
  const promote = (heading: "favorites" | "recent", keys: readonly string[]) => {
    const found = keys.flatMap((key) => byKey.get(key) ?? [])
    if (found.length === 0) return
    addHeading(heading, labels[heading])
    for (const { group, entry } of found) {
      promoted.add(entry.key)
      addModel(group, entry, true)
    }
  }
  promote("favorites", input.favorites)
  const total = listing.reduce((sum, { entries }) => sum + entries.length, 0)
  if (!filters.has("favorites") && total >= RECENT_MIN_MODELS) {
    promote(
      "recent",
      input.recents
        .filter((key) => {
          const found = byKey.get(key)
          return (
            found && !promoted.has(key) && !input.leadingProviderIds.has(found.group.providerId)
          )
        })
        .slice(0, MAX_VISIBLE_RECENT)
    )
  }

  let section: string | undefined
  for (const { group, entries, empty } of visible) {
    const rest = entries.filter((entry) => !promoted.has(entry.key))
    // A section without models still says why it has none.
    const explains = empty && group.section && filters.size === 0
    if (rest.length === 0 && !explains) continue
    section = addGroup(group, rest, section)
  }
  return { rows, modelCount }
}

interface RankedGroup {
  group: ModelProviderGroup
  rank: number
  entries: ModelEntry[]
}
