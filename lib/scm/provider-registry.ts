/**
 * The source control systems plugins have brought along, and the repository of
 * a conversation that works on an SSH host. The Git of this machine is not
 * among them: it is what Source Control is built on, and these are shown
 * beside it, read only.
 */

import type {
  PluginScmAction,
  PluginScmActionTarget,
  PluginScmChangeEvent,
  PluginScmDiff,
  PluginScmRepository,
  PluginScmSnapshot,
} from "@cognia/plugin-contract/lib/plugin/api/source-control-api"
import type { GitDiff } from "@cognia/plugin-contract/types/git/index"

/** A provider as the page uses it: what a plugin's answers has been checked. */
export interface ScmProvider {
  /** `<pluginId>:<id>` */
  id: string
  /** `null` for the one Cognia brings itself: the folder on an SSH host. */
  pluginId: string | null
  label: string
  actions: readonly PluginScmAction[]
  listRepositories(signal: AbortSignal): Promise<PluginScmRepository[]>
  readRepository(repositoryId: string, signal: AbortSignal): Promise<PluginScmSnapshot>
  /** Missing when the provider cannot show what changed inside a file. */
  readDiff?(
    target: { repositoryId: string; groupId: string; path: string },
    signal: AbortSignal
  ): Promise<PluginScmDiff | GitDiff>
  runAction(actionId: string, target: PluginScmActionTarget): Promise<void>
  /** Missing when the provider does not say that something changed. */
  onDidChange?(listener: (event: PluginScmChangeEvent) => void): () => void
  /** Look again this often, whatever `onDidChange` says. */
  pollMs?: number
}

let providers: readonly ScmProvider[] = []
const listeners = new Set<() => void>()

function publish(next: readonly ScmProvider[]): void {
  providers = next
  for (const listener of [...listeners]) listener()
}

/** Show a provider's repositories until the returned function is called. */
export function registerScmProvider(provider: ScmProvider): () => void {
  if (providers.some((existing) => existing.id === provider.id)) {
    throw new Error(`source control provider "${provider.id}" is already registered`)
  }
  publish([...providers, provider])
  return () => {
    if (providers.includes(provider)) publish(providers.filter((other) => other !== provider))
  }
}

/** The same array until a provider comes or goes. */
export function listScmProviders(): readonly ScmProvider[] {
  return providers
}

export function subscribeScmProviders(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
