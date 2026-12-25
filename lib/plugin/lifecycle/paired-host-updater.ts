/**
 * Updating the plugins of the Host this client is paired to (ADR-0258 §4).
 *
 * The desktop's `PluginUpdater` reads install origins, a runtime and a package
 * on disk, none of which a phone or web page has. This one reads the Host's
 * mirrored rows, looks the newer version up in the GitHub catalogs saved on
 * this device, reviews it here, and has the Host install that commit. Plugins
 * from anywhere else are updated on the Host.
 */

import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"

import type { PluginRow } from "@/lib/db/plugin-types"
import { getPlugin, listPlugins } from "@/lib/db/plugins"
import { githubInstallOrigin } from "@/lib/plugin/origin/install-origin"
import { fetchGithubPluginPreview, parseGithubPluginRef } from "@/lib/plugin/package/github-source"
import {
  assertListedRelease,
  githubUpdateInfo,
  judgeGithubReleases,
  lookupGithubReleases,
  type GithubInstallOrigin,
  type GithubRelease,
} from "@/lib/plugin/package/github-updates"

import { PluginInstallCancelledError, throwIfInstallCancelled } from "./install-cancellation"
import { installGithubPluginOnHost } from "./paired-host-packages"
import type { UpdateInfo } from "./update-events"
import { PluginUpdateScopeReviewError, reviewUpdateManifest } from "./update-preflight"
import type { PluginUpdater, UpdateCheckReport, UpdateProgress, UpdateResult } from "./updater"

export type PluginUpdaterClient = Pick<
  PluginUpdater,
  "checkForUpdates" | "checkForUpdatesDetailed" | "installUpdate" | "cancelUpdate" | "onProgress"
>

/** Where the Host installed `row` from, when that was a commit of a GitHub repository. */
function githubOriginOf(row: PluginRow): GithubInstallOrigin | null {
  if (!row.sourceUrl) return null
  try {
    const { owner, repo, ref, subdir } = parseGithubPluginRef(row.sourceUrl)
    return githubInstallOrigin({ repo: `${owner}/${repo}`, gitRef: ref, subdir })
  } catch {
    return null
  }
}

export class PairedHostUpdater implements PluginUpdaterClient {
  private readonly found = new Map<string, GithubRelease>()
  private readonly active = new Map<string, AbortController>()
  private readonly handlers = new Set<(progress: UpdateProgress) => void>()

  async checkForUpdates(pluginIds?: string[]): Promise<UpdateInfo[]> {
    return (await this.checkForUpdatesDetailed(pluginIds)).updates
  }

  async checkForUpdatesDetailed(pluginIds?: string[]): Promise<UpdateCheckReport> {
    const wanted = pluginIds && new Set(pluginIds)
    const rows = (await listPlugins()).filter((row) => !wanted || wanted.has(row.id))
    const plugins = rows.flatMap((row) => {
      const origin = githubOriginOf(row)
      return origin ? [{ id: row.id, version: row.version, origin }] : []
    })
    const fromGithub = new Set(plugins.map(({ id }) => id))
    const uncheckableIds = new Set(rows.map(({ id }) => id).filter((id) => !fromGithub.has(id)))
    const report = {
      updates: [] as UpdateInfo[],
      checkedIds: new Set(uncheckableIds),
      failedIds: new Set((pluginIds ?? []).filter((id) => !rows.some((row) => row.id === id))),
      missingIds: new Set<string>(),
      uncheckableIds,
    }
    const answers = await lookupGithubReleases(plugins)
    for (const { id, version } of plugins) {
      const verdict = judgeGithubReleases(version, answers.get(id)!, false)
      if (verdict.kind === "failed") {
        report.failedIds.add(id)
        continue
      }
      report.checkedIds.add(id)
      if (verdict.kind === "update") {
        this.found.set(id, verdict.release)
        report.updates.push(githubUpdateInfo(id, version, verdict.release.version))
        continue
      }
      this.found.delete(id)
      if (verdict.kind === "unlisted") report.uncheckableIds.add(id)
    }
    return report
  }

  async installUpdate(
    pluginId: string,
    version?: string,
    options: Parameters<PluginUpdater["installUpdate"]>[2] = {}
  ): Promise<UpdateResult> {
    const startedAt = Date.now()
    const release = this.found.get(pluginId)
    const row = await getPlugin(pluginId)
    const answer = (result: Partial<UpdateResult> & { success: boolean }): UpdateResult => ({
      pluginId,
      previousVersion: row?.version ?? "",
      newVersion: version ?? release?.version ?? "",
      duration: Date.now() - startedAt,
      ...result,
    })
    if (this.active.has(pluginId)) {
      return answer({ success: false, error: `An update is already in progress for ${pluginId}` })
    }
    if (!row || !release || (version && release.version !== version)) {
      return answer({ success: false, error: "No pending update found" })
    }

    const controller = new AbortController()
    this.active.set(pluginId, controller)
    const { signal } = controller
    try {
      this.emit(pluginId, "downloading", 20)
      const preview = await fetchGithubPluginPreview(release.ref)
      throwIfInstallCancelled(signal)
      assertListedRelease(pluginId, release, preview.manifest)
      reviewUpdateManifest(
        row.manifest as unknown as PluginManifest,
        preview.manifest,
        options?.approvedScopeReview
      )
      this.emit(pluginId, "installing", 50)
      const installed = await installGithubPluginOnHost(preview, { signal })
      this.found.delete(pluginId)
      this.emit(pluginId, "complete", 100)
      return answer({ success: true, newVersion: installed.version })
    } catch (error) {
      if (error instanceof PluginUpdateScopeReviewError) {
        return answer({ success: false, error: error.message, reviewRequired: error.review })
      }
      const message = error instanceof Error ? error.message : String(error)
      if (error instanceof PluginInstallCancelledError) {
        return answer({ success: false, cancelled: true, error: message })
      }
      this.emit(pluginId, "error", 0, message)
      return answer({
        success: false,
        error: message,
        ...(message.startsWith("plugin_restart_required:") ? { requiresRestart: true } : {}),
      })
    } finally {
      this.active.delete(pluginId)
    }
  }

  cancelUpdate(pluginId: string): void {
    this.active.get(pluginId)?.abort()
  }

  onProgress(handler: (progress: UpdateProgress) => void): () => void {
    this.handlers.add(handler)
    return () => {
      this.handlers.delete(handler)
    }
  }

  private emit(
    pluginId: string,
    stage: UpdateProgress["stage"],
    progress: number,
    error?: string
  ): void {
    for (const handler of this.handlers) {
      handler({ pluginId, stage, progress, message: stage, ...(error ? { error } : {}) })
    }
  }
}
