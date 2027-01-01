import { createRemoteGitScmHost } from "@/lib/scm/remote/remote-git-host"
import { createRemoteSourceControlService } from "@/lib/scm/remote/remote-source-control"
import { isSensitiveResourcePath } from "@/lib/task-workspace/run-changes"
import type { SessionSshWorkspaceBinding } from "@/lib/terminal/ssh-workspace-binding"
import { createSshWorkspaceGit } from "@/lib/terminal/ssh-workspace-git"

/** Git in the folder of an SSH workspace, and the agent changes kept there. */
export function createSshScm(binding: SessionSshWorkspaceBinding) {
  const channel = createSshWorkspaceGit(binding)
  // No member worktree is captured from here: a run captures its own.
  const host = createRemoteGitScmHost(channel, {
    workspace: () => null,
    isSensitivePath: isSensitiveResourcePath,
    ownerId: async () => {
      const { getDeviceId } = await import("@/lib/device/device-identity")
      return getDeviceId()
    },
  })
  return { channel, host, service: createRemoteSourceControlService(channel, host) }
}

export type SshScm = ReturnType<typeof createSshScm>
