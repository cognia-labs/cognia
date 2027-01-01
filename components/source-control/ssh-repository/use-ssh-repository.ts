"use client"

/**
 * The repository of a conversation that works in a folder on an SSH host: it
 * is among the repositories of Source Control for as long as this is mounted.
 */

import { useEffect, useMemo } from "react"
import { useTranslations } from "next-intl"
import { repoFolderName } from "@/lib/git/repo-label"
import { registerScmProvider } from "@/lib/scm/provider-registry"
import { createSshRepositoryProvider } from "@/lib/scm/remote/ssh-repository-provider"
import { lightweightSshWorkspaceUnavailable } from "@/lib/terminal/lightweight-ssh-workspace"
import { useSavedSshHosts } from "@/lib/terminal/saved-ssh-hosts"
import {
  sshWorkspaceKey,
  sshWorkspaceLabel,
  type SessionSshWorkspaceBinding,
} from "@/lib/terminal/ssh-workspace-binding"
import { onRemoteTrustChange } from "@/lib/workspace/remote-trust"
import { createSshScm, type SshScm } from "./ssh-scm"

export interface SshRepository {
  binding: SessionSshWorkspaceBinding
  /** `name:/srv/app` */
  label: string
  scm: SshScm
}

/** `null` for a conversation of this machine, and where no SSH host is reached from. */
export function useSshRepository(given: SessionSshWorkspaceBinding | null): SshRepository | null {
  const t = useTranslations("sourceControl.ssh")
  const tGroups = useTranslations("sourceControl.groups")
  const hosts = useSavedSshHosts()
  const reached = given !== null && lightweightSshWorkspaceUnavailable() === null
  const profileId = reached ? given.profileId : null
  const remoteRoot = reached ? given.remoteRoot : null
  const profile = hosts.find((host) => host.id === profileId)
  const label = remoteRoot ? sshWorkspaceLabel({ remoteRoot }, profile) : ""

  const repository = useMemo<SshRepository | null>(() => {
    if (!profileId || !remoteRoot) return null
    const binding: SessionSshWorkspaceBinding = { kind: "ssh", profileId, remoteRoot }
    return { binding, label, scm: createSshScm(binding) }
  }, [label, profileId, remoteRoot])

  const provider = useMemo(
    () =>
      repository &&
      createSshRepositoryProvider({
        id: sshWorkspaceKey(repository.binding),
        ...repository.scm,
        onTrustChange: onRemoteTrustChange,
        labels: {
          provider: t("provider"),
          repository: repoFolderName(repository.binding.remoteRoot),
          location: repository.label,
          detached: t("detached"),
          conflicts: tGroups("merge"),
          staged: tGroups("staged"),
          changes: tGroups("changes"),
          untrusted: t("untrusted"),
          notARepository: t("notARepository"),
        },
      }),
    [repository, t, tGroups]
  )
  useEffect(() => (provider ? registerScmProvider(provider) : undefined), [provider])
  return repository
}
