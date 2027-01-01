/**
 * The repository of a conversation that works in a folder on an SSH host, for
 * the list Source Control shows beside its own repositories. It is read over
 * the remote Git channel the agents' changesets use, so a folder nobody has
 * trusted is not read either.
 */

import type {
  PluginScmChange,
  PluginScmGroup,
} from "@cognia/plugin-contract/lib/plugin/api/source-control-api"
import type { GitFileChange } from "@cognia/plugin-contract/types/git/index"
import type { ScmProvider } from "../provider-registry"
import type { RemoteGitChannel } from "./remote-git-host"
import type { RemoteSourceControlService } from "./remote-source-control"

/** Each look is a few commands over the connection. */
export const SSH_REPOSITORY_POLL_MS = 30_000

const STAGED = "staged"

export interface SshRepositoryLabels {
  /** The system's name above the repository. */
  provider: string
  repository: string
  /** `name:/srv/app` */
  location: string
  detached: string
  conflicts: string
  staged: string
  changes: string
  untrusted: string
  notARepository: string
}

export interface SshRepositoryInput {
  id: string
  channel: RemoteGitChannel
  service: Pick<RemoteSourceControlService, "status" | "diffWorking">
  labels: SshRepositoryLabels
  /** The folder was trusted, or is not any more. */
  onTrustChange: (listener: () => void) => () => void
}

function codeOf(error: unknown): unknown {
  return (error as { code?: unknown } | null)?.code
}

export function createSshRepositoryProvider({
  id,
  channel,
  service,
  labels,
  onTrustChange,
}: SshRepositoryInput): ScmProvider {
  const root = channel.remoteRoot
  /** Where a renamed file came from, which its diff needs as well. */
  let origins = new Map<string, string>()

  const explained = (error: unknown): unknown => {
    if (codeOf(error) === "lightweight_ssh_workspace_untrusted") return new Error(labels.untrusted)
    const stderr = (error as { stderr?: unknown } | null)?.stderr
    if (typeof stderr === "string" && /not a git repository/i.test(stderr)) {
      return new Error(labels.notARepository)
    }
    return error
  }

  return {
    id,
    pluginId: null,
    label: labels.provider,
    actions: [],
    pollMs: SSH_REPOSITORY_POLL_MS,
    onDidChange: (listener) => onTrustChange(() => listener({})),
    listRepositories: async () => [
      { id: root, label: labels.repository, location: labels.location },
    ],
    async readRepository() {
      try {
        // Git names files from the top of the repository, and the folder may
        // lie below it: what is outside the folder is not this conversation's.
        const prefix = (await channel.git(["rev-parse", "--show-prefix"])).stdout.trim()
        const status = await service.status(root)
        const found = new Map<string, string>()
        const group = (groupId: string, label: string, files: GitFileChange[]): PluginScmGroup => ({
          id: groupId,
          label,
          changes: files
            .filter((file) => file.path.startsWith(prefix))
            .map((file): PluginScmChange => {
              const path = file.path.slice(prefix.length)
              const origin = file.origPath?.startsWith(prefix)
                ? file.origPath.slice(prefix.length)
                : null
              if (origin) found.set(`${groupId}\u0000${path}`, origin)
              return { path, origPath: origin, status: file.status }
            }),
        })
        const groups = [
          group("conflicts", labels.conflicts, status.merge),
          group(STAGED, labels.staged, status.staged),
          group("changes", labels.changes, status.changes),
        ]
        origins = found
        return {
          headline: status.branch ?? labels.detached,
          ahead: status.ahead,
          behind: status.behind,
          groups,
        }
      } catch (error) {
        throw explained(error)
      }
    },
    async readDiff({ groupId, path }) {
      try {
        return await service.diffWorking(
          root,
          path,
          groupId === STAGED,
          origins.get(`${groupId}\u0000${path}`)
        )
      } catch (error) {
        throw explained(error)
      }
    },
    async runAction(actionId) {
      throw new Error(`no action "${actionId}"`)
    },
  }
}
