/**
 * What a Host writes down once a GitHub install committed: the page the plugin
 * shows about its source, and the origin its updates and cogpack exports read.
 *
 * Shared by the desktop's own install (`PluginManager.installPluginFromGithub`)
 * and the one a paired device asks for (`host-package-change.ts`), so a plugin
 * installed from a phone can be updated like any other.
 */

import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"
import type { CogpackProvenance } from "@cognia/plugin-contract/types/plugin/plugin-cogset"
import { loggers } from "@cognia/logging"

import { updatePlugin } from "@/lib/db/plugins"

import { githubRepoUrl } from "@/lib/plugin/package/github-source"

import { githubInstallOrigin, recordInstallOrigin } from "./install-origin"

/** The installer's answer, as far as the record needs it. */
export interface GithubInstallAnswer {
  manifest: Pick<PluginManifest, "id" | "version">
  readme?: string | null
  licenseText?: string | null
  repo: string
  /** The ref the Host downloaded. Only a full commit makes the origin reproducible. */
  gitRef?: string | null
}

/** Never throws: the package is installed whether or not this could be written. */
export async function recordGithubInstall(
  answer: GithubInstallAnswer,
  options: { subdir?: string | null; viaCogpack?: CogpackProvenance } = {}
): Promise<void> {
  const { id, version } = answer.manifest
  const origin = githubInstallOrigin({
    repo: answer.repo,
    gitRef: answer.gitRef,
    subdir: options.subdir,
  })
  await recordInstallOrigin({
    pluginId: id,
    version,
    // A branch or tag may move, so what it named is not a pin.
    origin: origin ?? { kind: "local", via: "directory" },
    viaCogpack: options.viaCogpack,
  })
  // After the origin: recording one that is not GitHub's clears these.
  const [owner, repo] = answer.repo.split("/")
  try {
    await updatePlugin(id, {
      readme: answer.readme ?? undefined,
      licenseText: answer.licenseText ?? undefined,
      // A paired client reads its updates' origin back from this: the row
      // travels to it, the origin record does not.
      sourceUrl: githubRepoUrl({
        owner,
        repo,
        ref: answer.gitRef ?? undefined,
        subdir: options.subdir ?? undefined,
      }),
    })
  } catch (error) {
    loggers.plugin.warn(`[plugin:${id}] failed to persist GitHub source metadata`, {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}
