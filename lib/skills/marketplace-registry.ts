// Marketplace adapter for the project's `skills-lock.json` registry. Reads
// the lockfile via the Tauri command (desktop) and falls back to a static
// import in web mode so the Browse tab still has content. Skill content is
// fetched on demand via `skills_fetch_remote_md` (Rust) or `fetch` (web).

import { isTauri } from "@/lib/tauri"
import { skillsFetchRemoteMd, skillsLoadRegistry } from "@/lib/skills/host-client"
import type { FetchSkillContent, MarketplaceItem } from "./marketplace-types"
import { bundledRegistryItems, fromRegistryEntry } from "./registry-catalog"

export async function fetchRegistryItems(): Promise<MarketplaceItem[]> {
  if (isTauri()) {
    try {
      const entries = await skillsLoadRegistry()
      return entries.map(fromRegistryEntry)
    } catch (err) {
      console.warn("registry: tauri load failed, falling back to bundled", err)
    }
  }
  return bundledRegistryItems()
}

export async function fetchRegistrySkillContent(item: MarketplaceItem): Promise<FetchSkillContent> {
  if (!item.rawSkillUrl) {
    throw new Error(`Registry item "${item.name}" has no rawSkillUrl.`)
  }
  let content: string
  if (isTauri()) {
    content = await skillsFetchRemoteMd(item.rawSkillUrl)
  } else {
    const resp = await fetch(item.rawSkillUrl)
    if (!resp.ok) {
      throw new Error(`fetch ${item.rawSkillUrl}: ${resp.status}`)
    }
    content = await resp.text()
  }
  return {
    content,
    canonicalId: `${item.source}:${item.sourceId}`,
    marketplaceSkillId: item.sourceId,
    rawUrl: item.rawSkillUrl,
  }
}
