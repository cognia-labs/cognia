/**
 * Updates for plugins installed from a GitHub marketplace repository.
 *
 * An install records the commit it came from, not the branch that led there, so
 * the repository alone cannot say which newer commit is a release. A catalog
 * can: a saved source lists its plugins' directories and versions at the
 * reference it follows. Only catalogs in the plugin's own repository are asked,
 * so an update never moves a plugin to another publisher's package.
 */

import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"
import type { ReproducibleInstallOrigin } from "@cognia/plugin-contract/types/plugin/plugin-cogset"
import { isTauri } from "@/lib/native/utils"
import { listMarketplaceSources } from "@/lib/db/plugin-marketplace-sources"
import type { PluginMarketplaceSourceRow } from "@/lib/db/plugin-types"
import { valid } from "semver"
import { validatePluginManifest } from "../core/validation"
import { githubInstallOrigin } from "../origin/install-origin"
import type { GithubMarketplaceEntry } from "./github-marketplace"
import {
  fetchGithubPluginPreview,
  githubRepoUrl,
  parseGithubPluginRef,
  type GithubPluginRef,
} from "./github-source"
import { getPluginMarketplace, type StagedPluginTransaction } from "./marketplace"

export type GithubInstallOrigin = Extract<ReproducibleInstallOrigin, { kind: "github" }>

/** A version one catalog lists, and where that catalog says it lives. */
export interface GithubRelease {
  version: string
  ref: GithubPluginRef
}

export interface GithubReleaseAnswer {
  /** One per catalog of the plugin's repository that lists it with a version. */
  releases: GithubRelease[]
  /** Why a catalog of that repository could not be read. */
  failures: string[]
}

export interface StagedGithubUpdate {
  staged: StagedPluginTransaction & { manifest: PluginManifest }
  origin: GithubInstallOrigin
  /** What the detail page shows about the source, for the plugin's row. */
  details: { readme?: string; licenseText?: string; sourceUrl: string }
}

const repositoryKey = (ref: { owner: string; repo: string }) =>
  `${ref.owner}/${ref.repo}`.toLowerCase()

function sourceRepository(row: PluginMarketplaceSourceRow): string | null {
  try {
    return repositoryKey(parseGithubPluginRef(row.repoRef))
  } catch {
    return null
  }
}

/** Whether a catalog entry of the plugin's own repository is that plugin. */
function isListingOf(
  entry: GithubMarketplaceEntry,
  pluginId: string,
  origin: GithubInstallOrigin
): boolean {
  if (entry.id === pluginId) return true
  // An entry that declares no id gets a synthetic one; its directory names it.
  const declaresId = entry.id !== `${entry.github.owner}/${entry.github.repo}:${entry.name}`
  return !declaresId && (entry.github.subdir ?? "") === (origin.subdir ?? "")
}

/** What the saved catalogs list for each plugin installed from GitHub. */
export async function lookupGithubReleases(
  plugins: ReadonlyArray<{ id: string; origin: GithubInstallOrigin }>
): Promise<Map<string, GithubReleaseAnswer>> {
  const answers = new Map<string, GithubReleaseAnswer>(
    plugins.map(({ id }) => [id, { releases: [], failures: [] }])
  )
  if (plugins.length === 0) return answers

  const installedFrom = new Set(plugins.map(({ origin }) => repositoryKey(origin)))
  const sources = (await listMarketplaceSources()).flatMap((row) => {
    const repository = sourceRepository(row)
    return repository && installedFrom.has(repository) ? [{ row, repository }] : []
  })
  if (sources.length === 0) return answers

  const { loadSourceCatalogs } = await import("@/stores/plugin-runtime/plugin-catalog-store")
  const results = await loadSourceCatalogs(sources.map(({ row }) => row))
  for (const { row, repository } of sources) {
    const result = results.find((candidate) => candidate.repoRef === row.repoRef)
    for (const { id, origin } of plugins) {
      if (repositoryKey(origin) !== repository) continue
      const answer = answers.get(id)!
      if (!result?.ok) {
        answer.failures.push(result?.message ?? `no answer from ${row.repoRef}`)
        continue
      }
      const entry = result.catalog.entries.find((candidate) => isListingOf(candidate, id, origin))
      const version = entry && valid(entry.version)
      if (version) answer.releases.push({ version, ref: entry.github })
    }
  }
  return answers
}

/**
 * Download `release` at one commit and stage it beside the installed package.
 * Nothing under the plugin changes until the transaction is committed.
 */
export async function stageGithubUpdate(
  pluginId: string,
  release: GithubRelease
): Promise<StagedGithubUpdate> {
  if (!isTauri()) throw new Error("Plugin update staging requires the Cognia desktop app")
  const preview = await fetchGithubPluginPreview(release.ref)
  const assertListed = (manifest: PluginManifest) => {
    if (manifest.id !== pluginId || manifest.version !== release.version) {
      throw new Error(
        `The marketplace lists ${pluginId}@${release.version}, but its repository holds ${manifest.id}@${manifest.version}`
      )
    }
  }
  assertListed(preview.manifest)

  const { invoke } = await import("@tauri-apps/api/core")
  const repo = `${preview.ref.owner}/${preview.ref.repo}`
  const result = await invoke<{
    transactionId?: string | null
    manifest: PluginManifest
    readme?: string | null
    licenseText?: string | null
    repo: string
    gitRef: string
  }>("plugin_install_from_github", {
    repo,
    gitRef: preview.ref.ref,
    subdir: preview.ref.subdir,
    generatedFiles: preview.generatedFiles,
    deferCommit: true,
  })
  if (!result.transactionId) {
    throw new Error("The host did not return a staged install transaction")
  }
  const staged = {
    transactionId: result.transactionId,
    pluginId: result.manifest.id,
    version: result.manifest.version,
    manifest: result.manifest,
  }
  try {
    assertListed(result.manifest)
    const validation = validatePluginManifest(result.manifest)
    if (!validation.valid) {
      throw new Error(`Invalid plugin manifest: ${validation.errors.join(", ")}`)
    }
    const origin = githubInstallOrigin({
      repo: result.repo,
      gitRef: result.gitRef,
      subdir: preview.ref.subdir,
    })
    if (!origin) throw new Error("The host did not report the commit it downloaded")
    return {
      staged,
      origin,
      details: {
        readme: result.readme ?? undefined,
        licenseText: result.licenseText ?? undefined,
        sourceUrl: githubRepoUrl({ owner: origin.owner, repo: origin.repo, ref: origin.commit }),
      },
    }
  } catch (error) {
    await getPluginMarketplace().discardStagedPluginUpdate(staged)
    throw error
  }
}
