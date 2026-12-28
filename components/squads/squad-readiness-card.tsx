"use client"

/**
 * Whether a Squad can run, and the shortest path to making it so (ADR-0169).
 *
 * Reads the same `SquadReadiness` that `startSquadRun` refuses with, so what
 * this card says and what the Start button does can never disagree. Each
 * blocker is a stable code rendered through i18n, never runtime text, and each
 * one carries the action that clears it:
 *
 *   - a missing repository binds the active workspace's root in one click
 *   - a missing environment binds an existing one or creates a default
 *   - a missing teammate goes to the roster
 *   - a member whose model binding cannot run goes to the roster, the
 *     provider it names, or the routing aliases, whichever holds the fix
 *   - a host that cannot dispatch says which one can
 *   - in a lightweight SSH workspace (ADR-0082, 2026-12-17 amendment): a
 *     restricted folder offers the trust control, a folder that is not a
 *     repository yet offers `git init` after a confirmation naming the host
 *     and the folder (and only once the folder is trusted), and a host that
 *     did not answer offers to check again
 *
 * Mounted by the Squad overview on `/squads`, the Settings detail panel, and
 * the footer of a Squad conversation in a lightweight SSH workspace.
 * It is the only place a Squad's two bindings are edited: there was no editor
 * for them at all before this, only a "migrate to durable-v2" preview on a tab
 * of the retired workspace.
 *
 * It carries no frame and no title of its own. Both hosts already give it a
 * titled section ("Readiness"), so its own bordered box with its own
 * "Readiness" heading was a card inside a section saying the same word twice.
 * What is left is the verdict badge, then either what is bound or what to fix.
 */

import { Spinner } from "@/components/ui/spinner"
import { useCallback, useEffect, useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import Link from "next/link"
import { AlertTriangleIcon, CheckCircle2Icon, ExternalLinkIcon } from "lucide-react"
import { nanoid } from "nanoid"
import { toast } from "sonner"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { HostApprovalNotice } from "@/components/plugins/endpoints/host-approval-notice"
import { SshWorkspaceTrustControl } from "@/components/terminal/ssh-workspace/ssh-workspace-trust-control"
import { useSshWorkspaceTrust } from "@/hooks/terminal/use-ssh-workspace-trust"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { SQUAD_ROSTER_SETTING_ID, squadPanelId } from "@/components/settings/squads/nav-config"
import { useClientLiveQuery } from "@/hooks/data/use-client-live-query"
import { useHostApproval } from "@/hooks/plugins/use-host-approval"
import { useSquadReadiness, type SquadReadinessState } from "@/hooks/squads/use-squad-readiness"
import { projectRepositoryCandidate } from "@/lib/squads/binding-candidates"
import type { SquadReadinessBlocker } from "@/lib/squads/squad-readiness"
import {
  createProjectEnvironmentVersion,
  listProjectEnvironmentVersions,
  listProjectEnvironments,
  type ProjectEnvironmentDefinition,
  saveProjectEnvironment,
  versionMatchesEnvironment,
} from "@/lib/db/project-environments"
import { providerSettingsHref, settingsHref } from "@/lib/settings/deep-link"
import { isSensitiveResourcePath } from "@/lib/task-workspace/run-changes"
import { isRemoteHostActive } from "@/lib/tauri/transport-routing"
import { useSavedSshHosts } from "@/lib/terminal/saved-ssh-hosts"
import { saveEnvironment } from "@/lib/workspace/environment-writes"
import { onRemoteTrustChange } from "@/lib/workspace/remote-trust"
import { cn } from "@/lib/utils"
import { useAgentTeamStore } from "@/stores/squads/agent-team-store/store"
import { useProjectStore } from "@/stores/project/project-store"
import type { ProjectEnvironment } from "@cognia/plugin-contract/types/project-environment"
import type { SessionSshWorkspaceBinding } from "@cognia/plugin-contract/types/execution-context"

export interface SquadReadinessCardProps {
  squadId: string
  /**
   * Handles "Add a teammate" in place. Settings passes this, because the
   * roster is on the same pane and a link to Settings from Settings only
   * reloaded the page it was on. Without it the action links to the roster in
   * Settings, which is right from `/squads`.
   */
  onAddTeammate?: () => void
  /**
   * Readiness the host already holds. The Squad overview reads it to decide
   * its section order, and evaluating it a second time here ran the same live
   * query (and its environment lookups) twice for one answer.
   */
  readiness?: SquadReadinessState
  /**
   * The lightweight SSH workspace a run would work in: readiness is judged for
   * that folder, and its blockers get the trust and `git init` actions.
   */
  remoteWorkspace?: SessionSshWorkspaceBinding | null
  /**
   * Render nothing while readiness is being read or once it is ready. A
   * conversation's footer passes it: there the card only has something to say
   * when something blocks the Squad.
   */
  quietWhenReady?: boolean
  className?: string
}

/** Blocker detail flattened into the primitive values `t()` accepts. */
function blockerValues(blocker: SquadReadinessBlocker): Record<string, string> {
  const detail = blocker.detail ?? {}
  return {
    versionId: detail.versionId ?? "",
    environmentId: detail.environmentId ?? "",
    repositoryIds: (detail.repositoryIds ?? []).join(", "),
    missingCapabilities: (detail.missingCapabilities ?? []).join(", "),
    gitVersion: detail.gitVersion ?? "",
    topLevel: detail.topLevel ?? "",
    hasTopLevel: detail.topLevel ? "yes" : "no",
    dirtyFiles: String(detail.dirtyFiles ?? 0),
  }
}

/** Blockers about the SSH host itself, which a person clears there and then checks again. */
const REMOTE_RECHECK_CODES: ReadonlySet<string> = new Set([
  "remote_profile_unavailable",
  "remote_host_unreachable",
  "remote_host_unverified",
  "remote_git_missing",
  "remote_git_too_old",
  "remote_not_repository_root",
  "remote_linked_checkout",
  "remote_checkout_dirty",
  "remote_checkout_detached",
])

/**
 * `git init` and a first commit in the SSH folder, after a confirmation that
 * names the host and the folder. Disabled until the folder is trusted: the
 * command runs through the trust-gated agent channel, which refuses a
 * restricted folder anyway, and the button must not promise what it cannot do.
 */
function RemoteRepositoryInit({
  binding,
  onDone,
}: {
  binding: SessionSshWorkspaceBinding
  onDone: () => void
}) {
  const t = useTranslations("squads.readiness")
  const view = useSshWorkspaceTrust(binding)
  const hosts = useSavedSshHosts()
  const [open, setOpen] = useState(false)
  const [running, setRunning] = useState(false)
  const trusted = view.trust?.state === "trusted"
  const saved = view.profile ?? hosts.find((candidate) => candidate.id === binding.profileId)
  const host = saved?.name.trim() || saved?.host.trim() || binding.profileId
  const run = async () => {
    setRunning(true)
    try {
      const { createSshWorkspaceGit, initSshWorkspaceRepository } =
        await import("@/lib/terminal/ssh-workspace-git")
      await initSshWorkspaceRepository(createSshWorkspaceGit(binding), {
        exclude: isSensitiveResourcePath,
      })
      toast.success(t("initDialog.done", { folder: binding.remoteRoot }))
      setOpen(false)
    } catch (error) {
      toast.error(
        t("initDialog.failed", {
          reason: error instanceof Error ? error.message : String(error),
        })
      )
    } finally {
      setRunning(false)
      onDone()
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Button
        size="sm"
        variant="outline"
        disabled={!trusted || running}
        onClick={() => setOpen(true)}
        data-testid="squad-readiness-init-repository"
      >
        {t("actions.initRemoteRepository")}
      </Button>
      {!trusted ? (
        <span className="text-muted-foreground">{t("initDialog.trustFirst")}</span>
      ) : null}
      <AlertDialog open={open} onOpenChange={(next) => !running && setOpen(next)}>
        <AlertDialogContent data-testid="squad-readiness-init-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>{t("initDialog.title")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("initDialog.description", { folder: binding.remoteRoot, host })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={running}>{t("initDialog.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              disabled={running || !trusted}
              onClick={(event) => {
                event.preventDefault()
                void run()
              }}
              data-testid="squad-readiness-init-confirm"
            >
              {running ? <Spinner aria-hidden className="size-3" /> : null}
              {t("initDialog.confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

export function SquadReadinessCard({
  squadId,
  onAddTeammate,
  readiness: provided,
  remoteWorkspace = null,
  quietWhenReady = false,
  className,
}: SquadReadinessCardProps) {
  const t = useTranslations("squads.readiness")
  // The SSH folder changes without any table here changing: trusting it,
  // initializing it, or the host coming back is re-read on demand.
  const [refreshKey, setRefreshKey] = useState(0)
  const recheck = useCallback(() => setRefreshKey((key) => key + 1), [])
  useEffect(
    () => (remoteWorkspace ? onRemoteTrustChange(recheck) : undefined),
    [remoteWorkspace, recheck]
  )
  // Passing `undefined` skips the read: the hook answers "pending" for no id
  // without querying anything.
  const own = useSquadReadiness(provided ? undefined : squadId, { remoteWorkspace, refreshKey })
  const readiness = provided ?? own
  const team = useAgentTeamStore((s) => s.teams[squadId])
  const teammates = useAgentTeamStore((s) => s.teammates)
  const updateTeam = useAgentTeamStore((s) => s.updateTeam)
  const savedHosts = useSavedSshHosts()
  const remoteHost = remoteWorkspace
    ? savedHosts.find((candidate) => candidate.id === remoteWorkspace.profileId)
    : undefined
  const project = useProjectStore((state) =>
    state.projects.find((candidate) => candidate.id === (team?.projectId ?? state.activeProjectId))
  )
  const [binding, setBusy] = useState(false)
  const creation = useHostApproval()
  const busy = binding || creation.busy
  const [environmentId, setEnvironmentId] = useState<string>("")

  const projectId = team?.projectId ?? project?.id
  const environments = useClientLiveQuery(
    async () => {
      if (!projectId) return [] as ProjectEnvironment[]
      try {
        return (await listProjectEnvironments(projectId)).filter((env) => env.isEnabled)
      } catch {
        return [] as ProjectEnvironment[]
      }
    },
    [projectId],
    [] as ProjectEnvironment[]
  )
  const boundEnvironmentName = useClientLiveQuery(
    async () => {
      const ref = team?.config.environmentRef
      if (!ref) return null
      try {
        const [latest] = await listProjectEnvironmentVersions(ref.environmentId)
        return latest?.name ?? ref.environmentId
      } catch {
        return ref.environmentId
      }
    },
    [team?.config.environmentRef?.environmentId],
    null
  )

  const repositoryCandidate = useMemo(() => projectRepositoryCandidate(project), [project])
  const selectedEnvironmentId = environmentId || environments?.[0]?.id || ""

  /** The localized sentence, naming the member a binding blocker is about. */
  const blockerSentence = (blocker: SquadReadinessBlocker): string => {
    const binding = blocker.detail?.binding
    if (blocker.code !== "member_binding_invalid" || !binding)
      return t(`blockers.${blocker.code}`, blockerValues(blocker))
    const memberId = blocker.detail?.teammateIds?.[0]
    const member = (memberId ? teammates?.[memberId]?.name : undefined) ?? t("memberFallback")
    const reason = t(`bindingIssues.${binding.issue}`, {
      deploymentRef: binding.deploymentRef ?? "",
      providerId: binding.providerId ?? "",
      hasProvider: binding.providerId ? "yes" : "no",
      role: binding.role ?? "",
      model: binding.model ?? "",
    })
    return t("blockers.member_binding_invalid", { member, reason })
  }

  const bindRepository = useCallback(() => {
    if (!team) return
    if (!repositoryCandidate) {
      toast.error(t("errors.noWorkspaceRoot"))
      return
    }
    const others = (team.config.repositories ?? []).filter((r) => r.role !== "primary")
    updateTeam(team.id, {
      config: {
        ...team.config,
        repositories: [
          { id: "primary", role: "primary", path: repositoryCandidate, writable: true },
          ...others,
        ],
      },
    })
  }, [team, repositoryCandidate, updateTeam, t])

  const bindEnvironment = useCallback(
    async (environment: ProjectEnvironment) => {
      if (!team) return
      setBusy(true)
      try {
        const policy = environment.policy ?? { requiredRuntimeCapabilities: [] }
        const [latest] = await listProjectEnvironmentVersions(environment.id)
        // Reuse the latest snapshot only while it still matches the environment;
        // an edit made in settings since then (a new script, setup reuse turned
        // on) would otherwise never reach the team.
        const version =
          latest && versionMatchesEnvironment(latest, environment, policy)
            ? latest
            : await createProjectEnvironmentVersion(environment, policy)
        updateTeam(team.id, {
          config: {
            ...team.config,
            environmentRef: { environmentId: environment.id, versionId: version.id },
          },
        })
      } catch {
        toast.error(t("errors.bindFailed"))
      } finally {
        setBusy(false)
      }
    },
    [team, updateTeam, t]
  )

  const createDefaultEnvironment = () => {
    if (!team || !projectId) return
    const environment: ProjectEnvironmentDefinition = {
      id: `env_${nanoid(10)}`,
      projectId,
      name: t("defaultEnvironmentName"),
      isEnabled: true,
      setupScript: { default: "" },
      actions: [],
      variables: {},
      keyringReferences: [],
      policy: { requiredRuntimeCapabilities: [] },
    }
    void creation.run(
      async () => {
        // This card lists the environments of its own database. A desktop that
        // drives another Host still runs its Squads here.
        const save = isRemoteHostActive() ? saveProjectEnvironment : saveEnvironment
        const created = await save({ environment, baseRevision: null })
        if (!created.ok) throw new Error(created.reason)
        await bindEnvironment(created.environment!)
      },
      () => toast.error(t("errors.bindFailed"))
    )
  }

  if (!team) return null
  if (quietWhenReady && (readiness.loading || readiness.ready)) return null

  return (
    <div
      className={cn("space-y-2 text-xs", className)}
      data-testid="squad-readiness"
      data-ready={readiness.loading ? "loading" : readiness.ready ? "true" : "false"}
    >
      {/* Wraps: on a phone the blocked summary is wider than the pane. */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {readiness.loading ? (
          <Badge variant="outline" className="gap-1">
            <Spinner aria-hidden className="size-3 " />
            {t("loading")}
          </Badge>
        ) : readiness.ready ? (
          <Badge variant="secondary" className="gap-1" data-testid="squad-readiness-ready">
            <CheckCircle2Icon aria-hidden className="size-3" />
            {t("ready")}
          </Badge>
        ) : (
          <Badge
            variant="destructive"
            className="max-w-full gap-1 whitespace-normal"
            data-testid="squad-readiness-blocked"
          >
            <AlertTriangleIcon aria-hidden className="size-3" />
            {t("blockedSummary", { count: readiness.blockers.length })}
          </Badge>
        )}
      </div>

      {remoteWorkspace ? (
        <p className="text-muted-foreground" data-testid="squad-readiness-remote-folder">
          {t("remoteFolder", {
            folder: remoteWorkspace.remoteRoot,
            host: remoteHost?.name.trim() || remoteHost?.host.trim() || remoteWorkspace.profileId,
          })}
        </p>
      ) : null}

      {!readiness.loading && readiness.ready ? (
        <ul className="space-y-0.5 text-muted-foreground">
          {!remoteWorkspace && team.config.repositories?.find((r) => r.role === "primary") ? (
            <li>
              {t("bound.repository", {
                path: team.config.repositories.find((r) => r.role === "primary")!.path,
              })}
            </li>
          ) : null}
          {boundEnvironmentName ? (
            <li>{t("bound.environment", { name: boundEnvironmentName })}</li>
          ) : null}
        </ul>
      ) : null}

      {!readiness.loading && !readiness.ready ? (
        <ul className="space-y-2" data-testid="squad-readiness-blockers">
          {readiness.blockers.map((blocker, index) => (
            // One code repeats once per member whose binding cannot run.
            <li
              key={`${blocker.code}-${index}`}
              className="space-y-1.5"
              data-blocker={blocker.code}
            >
              <p className="text-muted-foreground">{blockerSentence(blocker)}</p>
              {blocker.action === "configure_repository" ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={bindRepository}
                  data-testid="squad-readiness-bind-repository"
                >
                  {t("actions.bindWorkspaceRepository")}
                </Button>
              ) : null}
              {blocker.action === "configure_environment" ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  {environments && environments.length > 0 ? (
                    <>
                      <NativeSelect
                        value={selectedEnvironmentId}
                        onChange={(event) => setEnvironmentId(event.target.value)}
                        wrapperClassName="w-auto"
                        className="h-8 text-xs"
                        aria-label={t("actions.bindEnvironment")}
                        data-testid="squad-readiness-environment"
                      >
                        {environments.map((env) => (
                          <NativeSelectOption key={env.id} value={env.id}>
                            {env.name}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy || !selectedEnvironmentId}
                        onClick={() => {
                          const env = environments.find((e) => e.id === selectedEnvironmentId)
                          if (env) void bindEnvironment(env)
                        }}
                        data-testid="squad-readiness-bind-environment"
                      >
                        {t("actions.bindEnvironment")}
                      </Button>
                    </>
                  ) : (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy || !projectId}
                      onClick={createDefaultEnvironment}
                      data-testid="squad-readiness-create-environment"
                    >
                      {t("actions.createDefaultEnvironment")}
                    </Button>
                  )}
                  <Link
                    href="/workspace?tab=environments"
                    className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground"
                    data-testid="squad-readiness-open-environments"
                  >
                    {t("actions.openEnvironments")}
                    <ExternalLinkIcon aria-hidden className="size-3" />
                  </Link>
                  <HostApprovalNotice approval={creation} />
                </div>
              ) : null}
              {blocker.action === "trust_remote_folder" && remoteWorkspace ? (
                <SshWorkspaceTrustControl binding={remoteWorkspace} />
              ) : null}
              {blocker.action === "init_remote_repository" && remoteWorkspace ? (
                <RemoteRepositoryInit binding={remoteWorkspace} onDone={recheck} />
              ) : null}
              {REMOTE_RECHECK_CODES.has(blocker.code) ? (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={recheck}
                  data-testid="squad-readiness-check-again"
                >
                  {t("actions.checkAgain")}
                </Button>
              ) : null}
              {blocker.action === "configure_teammates" ||
              blocker.action === "configure_delivery" ? (
                <Link
                  href={settingsHref("squads", {
                    ...(blocker.action === "configure_teammates"
                      ? { focus: SQUAD_ROSTER_SETTING_ID }
                      : {}),
                    params: { squadTab: squadPanelId(team.id) },
                  })}
                  className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground"
                  data-testid={`squad-readiness-${blocker.action}`}
                >
                  {blocker.action === "configure_teammates"
                    ? t("actions.configureTeammates")
                    : t("actions.configureDelivery")}
                  <ExternalLinkIcon aria-hidden className="size-3" />
                </Link>
              ) : null}
              {blocker.action === "configure_provider" || blocker.action === "configure_routing" ? (
                <Link
                  href={
                    blocker.action === "configure_routing"
                      ? providerSettingsHref({ workspace: "routing" })
                      : providerSettingsHref({ provider: blocker.detail?.binding?.providerId })
                  }
                  className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground"
                  data-testid={`squad-readiness-${blocker.action}`}
                >
                  {blocker.action === "configure_routing"
                    ? t("actions.configureRouting")
                    : t("actions.configureProvider")}
                  <ExternalLinkIcon aria-hidden className="size-3" />
                </Link>
              ) : null}
              {blocker.action === "add_teammate" && onAddTeammate ? (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={onAddTeammate}
                  data-testid="squad-readiness-add-teammate"
                >
                  {t("actions.addTeammate")}
                </Button>
              ) : blocker.action === "add_teammate" ? (
                <Link
                  href={settingsHref("squads", {
                    focus: SQUAD_ROSTER_SETTING_ID,
                    params: { squadTab: squadPanelId(team.id) },
                  })}
                  className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground"
                  data-testid="squad-readiness-add-teammate"
                >
                  {t("actions.addTeammate")}
                  <ExternalLinkIcon aria-hidden className="size-3" />
                </Link>
              ) : null}
              {/* `open_on_host` gets no control on purpose. Nothing on this
                  device can open the desktop app, and the muted "Open on the
                  desktop" line that stood here looked like a button that did
                  nothing. The blocker sentence itself says where to go. */}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

export default SquadReadinessCard
