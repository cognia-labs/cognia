"use client"

/**
 * A Squad conversation in a lightweight SSH workspace, at the end of its
 * transcript (ADR-0082, 2026-12-17 amendment). Renders nothing for any other
 * conversation.
 *
 *   - Before a run: what blocks the Squad in this folder, with the action
 *     that clears each blocker (the trust control, `git init` after a
 *     confirmation, check again). Nothing while the Squad is ready.
 *   - A run parked waiting for the SSH host: why, and "Retry now". The
 *     desktop's host watch (`lib/squads/runtime/ssh-host-watch.ts`) resumes
 *     it on its own once the host answers; the button runs the same resume at
 *     once, through the same control gate.
 *   - Always: the Squad's agent changes in the folder, reviewed and
 *     integrated on the host through the same view the desktop's own
 *     repositories use, backed by the host's Git.
 *
 * `chat.footer` passes the conversation as `context.sessionId`.
 */

import { useMemo, useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
import { GitCompareArrowsIcon, RefreshCwIcon, ServerOffIcon } from "lucide-react"

import { AgentChangesView } from "@/components/source-control/agent-changes/agent-changes-view"
import { SshWorkspaceTrustControl } from "@/components/terminal/ssh-workspace/ssh-workspace-trust-control"
import { Surface } from "@/components/surface/surface"
import { Button } from "@/components/ui/button"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet"
import { Spinner } from "@/components/ui/spinner"
import { useHostProfile } from "@/hooks/use-host-profile"
import { listAgentTeamRuns } from "@/lib/db/agent-team-runtime"
import { getDb } from "@/lib/db/schema"
import { getSession } from "@/lib/db/sessions"
import type { ModuleSlotProps } from "@/lib/modules/manifest-types"
import { createRemoteGitScmHost } from "@/lib/scm/remote/remote-git-host"
import { createRemoteSourceControlService } from "@/lib/scm/remote/remote-source-control"
import {
  readSshSquadRunState,
  resumeParkedSshSquadRun,
  type ParkedSshSquadRun,
  type SshSquadResumeOutcome,
} from "@/lib/squads/squad/ssh-squad-resume"
import { sshSquadOwnerId } from "@/lib/squads/workspace/ssh-workspace-controller"
import { isSensitiveResourcePath } from "@/lib/task-workspace/run-changes"
import { useSavedSshHosts } from "@/lib/terminal/saved-ssh-hosts"
import { createSshWorkspaceGit } from "@/lib/terminal/ssh-workspace-git"
import { remoteWorkspaceOf } from "@/lib/workspace/remote-workspace-inheritance"
import type { SessionSshWorkspaceBinding } from "@cognia/plugin-contract/types/execution-context"

import { SquadReadinessCard } from "./squad-readiness-card"

/** The surface "Retry now" answers the review as. */
export const SSH_SQUAD_FOOTER_SURFACE = "ssh-squad-footer"

/** The reasons a run parks on its SSH host, each with its own sentence. */
const WAIT_REASON_KEYS = new Set([
  "ssh_host_unreachable",
  "ssh_host_unverified",
  "ssh_workspace_untrusted",
])

export default function SshSquadFooter({ context }: ModuleSlotProps) {
  const sessionId = typeof context?.sessionId === "string" ? context.sessionId : null
  const session = useLiveQuery(() => (sessionId ? getSession(sessionId) : undefined), [sessionId])
  const found = remoteWorkspaceOf(session)
  const profileId = found?.profileId
  const remoteRoot = found?.remoteRoot
  // One object per folder, so a new message on the row does not re-read readiness.
  const binding = useMemo<SessionSshWorkspaceBinding | null>(
    () => (profileId && remoteRoot ? { kind: "ssh", profileId, remoteRoot } : null),
    [profileId, remoteRoot]
  )
  const squadId = session?.squadId
  if (!binding || !squadId) return null
  return (
    <SshSquadFooterBody
      key={`${squadId}:${profileId}:${remoteRoot}`}
      squadId={squadId}
      binding={binding}
    />
  )
}

function SshSquadFooterBody({
  squadId,
  binding,
}: {
  squadId: string
  binding: SessionSshWorkspaceBinding
}) {
  const t = useTranslations("squads.sshWorkspace")
  const hosts = useSavedSshHosts()
  const saved = hosts.find((candidate) => candidate.id === binding.profileId)
  const host = saved?.name.trim() || saved?.host.trim() || binding.profileId
  // Direct Dexie reads, so the live query observes both tables.
  const runState = useLiveQuery(
    () =>
      readSshSquadRunState(squadId, {
        listRuns: (teamId) => listAgentTeamRuns(teamId),
        listInterrupts: (executionRunId) =>
          getDb().executionRunInterrupts.where("runId").equals(executionRunId).toArray(),
      }),
    [squadId]
  )
  const [changesOpen, setChangesOpen] = useState(false)

  return (
    <Surface
      className="flex w-full flex-col gap-2 rounded-lg border bg-muted/30 px-3 py-2 text-xs"
      data-testid="ssh-squad-footer"
    >
      {runState?.parked ? (
        <ParkedRun parked={runState.parked} host={host} />
      ) : runState && !runState.active ? (
        <SquadReadinessCard squadId={squadId} remoteWorkspace={binding} quietWhenReady />
      ) : null}
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          size="sm"
          variant="ghost"
          className="h-7 gap-1.5 px-2 text-xs"
          onClick={() => setChangesOpen(true)}
          data-testid="ssh-squad-footer-changes"
        >
          <GitCompareArrowsIcon aria-hidden className="size-3.5" />
          {t("changes.open")}
        </Button>
      </div>
      <Sheet open={changesOpen} onOpenChange={setChangesOpen}>
        <SheetContent
          side="right"
          className="flex w-full flex-col gap-0 p-0 sm:max-w-2xl"
          data-testid="ssh-squad-footer-changes-sheet"
        >
          <SheetHeader className="border-b">
            <SheetTitle>{t("changes.title", { host })}</SheetTitle>
            <SheetDescription>
              {t("changes.description", { folder: binding.remoteRoot })}
            </SheetDescription>
          </SheetHeader>
          {changesOpen ? <RemoteAgentChanges binding={binding} /> : null}
        </SheetContent>
      </Sheet>
    </Surface>
  )
}

/** The folder's changesets, read and integrated through the host's Git. */
function RemoteAgentChanges({ binding }: { binding: SessionSshWorkspaceBinding }) {
  const remote = useMemo(() => {
    const channel = createSshWorkspaceGit(binding)
    // No member worktree is captured from here: the run captures its own.
    const host = createRemoteGitScmHost(channel, {
      workspace: () => null,
      isSensitivePath: isSensitiveResourcePath,
      ownerId: sshSquadOwnerId,
    })
    return { host, service: createRemoteSourceControlService(channel, host) }
  }, [binding])
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <AgentChangesView
        rootDir={binding.remoteRoot}
        projectId={null}
        host={remote.host}
        service={remote.service}
      />
    </div>
  )
}

function ParkedRun({ parked, host }: { parked: ParkedSshSquadRun; host: string }) {
  const t = useTranslations("squads.sshWorkspace.waiting")
  const hostProfile = useHostProfile()
  const [retrying, setRetrying] = useState(false)
  const [outcome, setOutcome] = useState<SshSquadResumeOutcome | null>(null)
  const retry = async () => {
    setRetrying(true)
    setOutcome(null)
    try {
      setOutcome(
        await resumeParkedSshSquadRun({
          parked,
          hostProfile,
          surface: SSH_SQUAD_FOOTER_SURFACE,
        })
      )
    } catch {
      setOutcome("not_resumable")
    } finally {
      setRetrying(false)
    }
  }
  const reasonKey = WAIT_REASON_KEYS.has(parked.reason) ? parked.reason : "ssh_host_unreachable"
  return (
    <div
      className="flex flex-col gap-1.5"
      data-testid="ssh-squad-footer-waiting"
      data-reason={parked.reason}
    >
      <div className="flex min-w-0 items-center gap-2">
        <ServerOffIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="font-medium">{t("title")}</span>
      </div>
      <p className="text-muted-foreground">
        {t(`reasons.${reasonKey}`, { host, folder: parked.binding.remoteRoot })}
      </p>
      {/* Trusting the folder again is the fix; the host watch re-checks on
          every trust change, so the run resumes without another press. */}
      {parked.reason === "ssh_workspace_untrusted" ? (
        <SshWorkspaceTrustControl binding={parked.binding} />
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={retrying}
          onClick={() => void retry()}
          data-testid="ssh-squad-footer-retry"
        >
          {retrying ? (
            <Spinner aria-hidden className="size-3" />
          ) : (
            <RefreshCwIcon aria-hidden className="size-3" />
          )}
          {t("retry")}
        </Button>
        {outcome ? (
          <span
            className="text-muted-foreground"
            role="status"
            data-testid="ssh-squad-footer-outcome"
            data-outcome={outcome}
          >
            {t(`outcomes.${outcome}`)}
          </span>
        ) : null}
      </div>
    </div>
  )
}
