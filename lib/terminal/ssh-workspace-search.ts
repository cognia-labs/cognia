/**
 * Global search (⌘K) for lightweight SSH workspaces (ADR-0082 D1.2, amended by
 * ADR-0235): the remote folders opened before, one step back into each, and
 * "Open SSH workspace…" for every saved host this desktop can dial.
 *
 * Both rows only ask the dialog host to run the open flow
 * (`./ssh-workspace-open.ts`): the palette closes before its action runs and
 * cannot hold the picker or the trust prompt itself. A recent folder skips the
 * picker and still goes through the trust check, so a changed host key asks
 * again. Recents are read back from the conversations bound to a folder; there
 * is no list of them to keep in sync.
 *
 * Off the desktop there is no Tauri SSH or SFTP to open one with, and a desktop
 * driving another Host would run the conversation there, so every row is drawn
 * disabled with that reason rather than hidden: a person who opened one on
 * their desktop and looks for it on a phone learns why it is not here.
 */

import { FolderGit2Icon, ServerIcon } from "lucide-react"

import { matchTitles, toProviderResult } from "@/lib/global-search/providers/helpers"
import type {
  GlobalSearchContext,
  GlobalSearchItem,
  GlobalSearchProvider,
} from "@/lib/global-search/types"

import {
  canOpenWorkspaceOn,
  lightweightSshWorkspaceUnavailable,
  type LightweightSshWorkspaceUnavailable,
} from "./lightweight-ssh-workspace"
import { readSavedSshHosts } from "./saved-ssh-hosts"
import { sshWorkspaceKey, sshWorkspaceLabel } from "./ssh-workspace-binding"
import {
  recentSshWorkspaces,
  requestSshWorkspaceOpen,
  type RecentSshWorkspace,
  type SshWorkspaceOpenRequest,
} from "./ssh-workspace-open"
import type { SshHostProfile } from "./ssh-profiles"

export const SSH_WORKSPACE_RECENTS_PROVIDER_ID = "builtin.ssh-workspaces.recent"
export const SSH_WORKSPACE_OPEN_PROVIDER_ID = "builtin.ssh-workspaces.open"

/** How many recent folders the empty palette suggests. */
const SUGGESTED_RECENTS = 5

export interface SshWorkspaceSearchDeps {
  profiles: () => readonly SshHostProfile[]
  open: (request: SshWorkspaceOpenRequest) => void
  unavailable: () => LightweightSshWorkspaceUnavailable | null
}

const DEFAULT_DEPS: SshWorkspaceSearchDeps = {
  profiles: () => readSavedSshHosts(),
  open: (request) => requestSshWorkspaceOpen(request),
  unavailable: () => lightweightSshWorkspaceUnavailable(),
}

const UNAVAILABLE_KEY: Record<LightweightSshWorkspaceUnavailable, string> = {
  "not-desktop": "terminal.sshWorkspace.unavailable.notDesktop",
  "remote-host": "terminal.sshWorkspace.unavailable.remoteHost",
}

function disabledReason(
  deps: SshWorkspaceSearchDeps,
  ctx: GlobalSearchContext
): GlobalSearchItem["extra"] {
  const reason = deps.unavailable()
  return reason ? { disabledReason: ctx.t(UNAVAILABLE_KEY[reason]) } : undefined
}

export function createSshWorkspaceRecentsProvider(
  deps: SshWorkspaceSearchDeps = DEFAULT_DEPS
): GlobalSearchProvider {
  const rows = (ctx: GlobalSearchContext) => {
    const profiles = deps.profiles()
    return recentSshWorkspaces(ctx.sessions).map((recent) => ({
      recent,
      profile: profiles.find((candidate) => candidate.id === recent.binding.profileId) ?? null,
    }))
  }
  const item = (
    row: { recent: RecentSshWorkspace; profile: SshHostProfile | null },
    ctx: GlobalSearchContext,
    score: number,
    titlePositions?: readonly number[]
  ): GlobalSearchItem => {
    const { binding } = row.recent
    const extra =
      disabledReason(deps, ctx) ??
      (row.profile
        ? undefined
        : { disabledReason: ctx.t("terminal.sshWorkspace.palette.hostMissing") })
    return {
      id: `ssh-workspace:${sshWorkspaceKey(binding)}`,
      kind: "workspace",
      title: sshWorkspaceLabel(binding, row.profile),
      ...(titlePositions?.length ? { titlePositions } : {}),
      subtitle: ctx.t("terminal.sshWorkspace.palette.recentSubtitle"),
      meta: ctx.t("terminal.sshWorkspace.palette.meta"),
      icon: { lucide: FolderGit2Icon },
      score,
      timestamp: row.recent.lastUsedAt,
      ...(extra ? { extra } : {}),
      action: {
        type: "callback",
        run: () => deps.open({ profileId: binding.profileId, remoteRoot: binding.remoteRoot }),
      },
    }
  }
  return {
    id: SSH_WORKSPACE_RECENTS_PROVIDER_ID,
    kind: "workspace",
    suggest({ ctx, limit }) {
      return rows(ctx)
        .slice(0, Math.min(limit, SUGGESTED_RECENTS))
        .map((row, index) => item(row, ctx, 1 - index / 100))
    },
    search({ query, ctx, limit }) {
      const { hits, total, truncated } = matchTitles(rows(ctx), query.needle, {
        getTitle: (row) => sshWorkspaceLabel(row.recent.binding, row.profile),
        getSecondary: (row) => row.profile?.host,
        getKeywords: () => [
          ctx.t("terminal.sshWorkspace.palette.keyword"),
          "ssh",
          "sftp",
          "remote",
        ],
        getTimestamp: (row) => row.recent.lastUsedAt,
        now: ctx.now,
        limit,
      })
      return toProviderResult(
        hits.map(({ row, match }) =>
          item(row, ctx, match.score, match.field === "title" ? match.positions : undefined)
        ),
        total,
        truncated
      )
    },
  }
}

export function createSshWorkspaceOpenProvider(
  deps: SshWorkspaceSearchDeps = DEFAULT_DEPS
): GlobalSearchProvider {
  const item = (
    profile: SshHostProfile,
    ctx: GlobalSearchContext,
    score: number,
    titlePositions?: readonly number[]
  ): GlobalSearchItem => {
    const extra = disabledReason(deps, ctx)
    return {
      id: `ssh-workspace-open:${profile.id}`,
      kind: "action",
      title: ctx.t("terminal.sshWorkspace.palette.openOn", { name: profile.name.trim() }),
      ...(titlePositions?.length ? { titlePositions } : {}),
      subtitle: `${profile.username}@${profile.host}${profile.port === 22 ? "" : `:${profile.port}`}`,
      meta: ctx.t("terminal.sshWorkspace.palette.meta"),
      icon: { lucide: ServerIcon },
      score,
      ...(extra ? { extra } : {}),
      action: { type: "callback", run: () => deps.open({ profileId: profile.id }) },
    }
  }
  return {
    id: SSH_WORKSPACE_OPEN_PROVIDER_ID,
    kind: "action",
    search({ query, ctx, limit }) {
      const hosts = deps.profiles().filter(canOpenWorkspaceOn)
      const { hits, total, truncated } = matchTitles(hosts, query.needle, {
        getTitle: (profile) =>
          ctx.t("terminal.sshWorkspace.palette.openOn", { name: profile.name.trim() }),
        getSecondary: (profile) => profile.host,
        getKeywords: () => [
          ctx.t("terminal.sshWorkspace.palette.keyword"),
          "ssh",
          "sftp",
          "remote",
          "workspace",
        ],
        now: ctx.now,
        limit,
      })
      return toProviderResult(
        hits.map(({ row, match }) =>
          item(row, ctx, match.score, match.field === "title" ? match.positions : undefined)
        ),
        total,
        truncated
      )
    },
  }
}

export const sshWorkspaceRecentsProvider = createSshWorkspaceRecentsProvider()
export const sshWorkspaceOpenProvider = createSshWorkspaceOpenProvider()
