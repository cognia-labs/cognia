// The bundled registry must be readable offline, including without a Tauri host.
import type { RegistrySkillEntry } from "./host-client"
import type { MarketplaceItem } from "./marketplace-types"
import type { SkillCategory } from "@cognia/agent-config-types"
import staticLockfile from "@/skills-lock.json"

const VALID_CATEGORIES: SkillCategory[] = [
  "creative-design",
  "development",
  "enterprise",
  "productivity",
  "data-analysis",
  "communication",
  "meta",
  "custom",
]

function normaliseCategory(s?: string): SkillCategory | undefined {
  if (!s) return undefined
  const lower = s.toLowerCase()
  return (VALID_CATEGORIES as string[]).includes(lower) ? (lower as SkillCategory) : undefined
}

export function fromRegistryEntry(entry: RegistrySkillEntry): MarketplaceItem {
  return {
    id: `registry:${entry.id}`,
    source: "registry",
    sourceId: entry.id,
    name: entry.displayName ?? entry.id,
    description: entry.description,
    author: entry.author,
    category: normaliseCategory(entry.category) ?? "development",
    tags: entry.tags,
    repository: entry.source,
    iconUrl: entry.iconUrl,
    rawSkillUrl: entry.rawSkillUrl ?? buildRawUrl(entry.source, entry.sourceType, entry.skillPath),
  }
}

function buildRawUrl(source: string, sourceType: string, skillPath?: string): string | undefined {
  if (sourceType !== "github" || !skillPath) return undefined
  // skillPath is `skills/<id>/SKILL.md`; treat the source as `owner/repo` and
  // assume the default branch is `main`. Users can override via `rawSkillUrl`
  // when this is wrong.
  return `https://raw.githubusercontent.com/${source}/main/${skillPath}`
}

export function bundledRegistryItems(): MarketplaceItem[] {
  return Object.entries(staticLockfile.skills).map(([id, entry]) =>
    fromRegistryEntry({ ...entry, id })
  )
}
