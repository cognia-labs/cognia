"use client"

import { useSyncExternalStore } from "react"
import Link from "next/link"
import {
  AlertTriangleIcon,
  GitBranchIcon,
  LaptopIcon,
  MonitorIcon,
  ServerIcon,
  Settings2Icon,
  ShieldCheckIcon,
  TerminalIcon,
} from "lucide-react"
import { useTranslations } from "next-intl"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useHasHover } from "@/hooks/ui/use-pointer"
import { useSshWorkspaceTrust } from "@/hooks/terminal/use-ssh-workspace-trust"
import {
  SshWorkspaceTrustControlView,
  sshWorkspaceTrustDisplayState,
} from "@/components/terminal/ssh-workspace/ssh-workspace-trust-control"
import { sshWorkspaceBindingOfContext } from "@/lib/terminal/ssh-workspace-binding"
import {
  getSandboxRuntimeAvailability,
  subscribeSandboxRuntimeAvailability,
} from "@/lib/sandbox/runtime-availability"
import { cn } from "@/lib/utils"
import { getActiveRemoteEndpoint } from "@/lib/tauri/transport-routing"
import { useRemoteHostStore } from "@/stores/remote-host/remote-host-store"
import { useSettingsStore } from "@/stores/settings/settings-store"
import type {
  SessionExecutionContext,
  SessionWorkspaceBaseSpec,
} from "@cognia/plugin-contract/types/execution-context"
import { resolveSessionWorkspaceRoot } from "@/lib/task-workspace/session-execution-context"

/**
 * Where the conversation runs. `lightweight-ssh` is derived from the
 * conversation's own binding (`workspaceBinding.kind === "ssh"`, ADR-0082
 * D1.2), never passed in; `remote-host` from the remote Host this desktop is
 * driving.
 */
type SessionPlacementKind = "local" | "remote-host" | "lightweight-ssh"
type SessionIsolationTier = "os-sandbox" | "full-host" | "no-sandbox-ssh"

interface SessionEnvironmentChipProps {
  executionContext?: SessionExecutionContext
  sandboxEnabled?: boolean
  onManage: () => void
}

function leafName(path: string): string {
  const normalized = path.replace(/[\\/]+$/, "")
  return normalized.split(/[\\/]/).at(-1) || path
}

function baseLabel(
  t: ReturnType<typeof useTranslations>,
  base: SessionWorkspaceBaseSpec | undefined
): string {
  if (!base || base.kind === "workingState") return t("bases.workingState")
  if (base.kind === "localHead") return t("bases.localHead")
  if (base.kind === "remoteDefault") return t("bases.remoteDefault")
  if (base.kind === "gitRef") return t("bases.gitRef", { ref: base.gitRef })
  return t("bases.pullRequest", { provider: base.provider, number: base.number })
}

/**
 * Persistent, session-scoped summary of the physical execution environment,
 * active placement target, and isolation tier (D3.4).
 *
 * Opens on hover where hovering exists and on tap where it does not. The
 * trigger is a real button in both cases, so it is keyboard-reachable.
 */
export function SessionEnvironmentChip({
  executionContext,
  sandboxEnabled,
  onManage,
}: SessionEnvironmentChipProps) {
  const t = useTranslations("chat.header.environment")
  const hasHover = useHasHover()
  const activeHostId = useRemoteHostStore((s) => s.activeHostId)
  const hosts = useRemoteHostStore((s) => s.hosts)
  const sandboxDefaultEnabled = useSettingsStore((s) => s.settings?.sandboxDefaultEnabled ?? false)
  const activeHost = activeHostId ? hosts.find((h) => h.id === activeHostId) : undefined
  const activeRemoteEndpoint = getActiveRemoteEndpoint()
  const runtimeAvailability = useSyncExternalStore(
    subscribeSandboxRuntimeAvailability,
    getSandboxRuntimeAvailability,
    getSandboxRuntimeAvailability
  )
  // A lightweight SSH workspace: a folder on another machine, worked on from
  // this desktop. Its trust is shown on the trigger and changed in the card.
  const sshBinding = sshWorkspaceBindingOfContext(executionContext)
  const sshTrust = useSshWorkspaceTrust(sshBinding)
  const sshTrustState = sshBinding ? sshWorkspaceTrustDisplayState(sshTrust) : null

  const execution = executionContext?.execution
  const mode = sshBinding
    ? "ssh"
    : (execution?.mode ?? (executionContext?.location === "managedWorktree" ? "managed" : "local"))
  // One resolver for the displayed root, so the chip cannot name a directory
  // the send would not use. An SSH workspace's root is the remote folder.
  const path = sshBinding
    ? sshBinding.remoteRoot
    : executionContext
      ? (resolveSessionWorkspaceRoot(executionContext) ?? "")
      : ""
  const branch = executionContext?.branch
  const state = executionContext?.lifecycle?.state
  const conflict = state === "conflict"
  const modeLabel = t(`modes.${mode}`)

  const isRemoteHost = Boolean(activeHost || activeRemoteEndpoint)
  const resolvedKind: SessionPlacementKind = sshBinding
    ? "lightweight-ssh"
    : isRemoteHost
      ? "remote-host"
      : "local"
  const resolvedHostLabel = sshBinding
    ? (sshTrust.profile?.name.trim() ?? sshBinding.profileId)
    : (activeHost?.label ?? activeRemoteEndpoint?.baseUrl ?? "")
  const effectiveSandboxEnabled = sandboxEnabled ?? sandboxDefaultEnabled
  const resolvedTier: SessionIsolationTier =
    resolvedKind === "lightweight-ssh"
      ? "no-sandbox-ssh"
      : effectiveSandboxEnabled && runtimeAvailability.os.available
        ? "os-sandbox"
        : "full-host"

  const placementLabel =
    resolvedKind === "remote-host"
      ? t("placement.remoteHost", { label: resolvedHostLabel })
      : resolvedKind === "lightweight-ssh"
        ? t("placement.lightweightSsh", { label: resolvedHostLabel })
        : t("placement.local")

  const tierLabel =
    resolvedTier === "os-sandbox"
      ? t("tiers.osSandbox")
      : resolvedTier === "no-sandbox-ssh"
        ? t("tiers.noSandboxSsh")
        : t("tiers.fullHost")
  const restricted = sshTrustState !== null && sshTrustState !== "trusted"

  const chipIcon = conflict ? (
    <AlertTriangleIcon className="size-3.5 shrink-0" aria-hidden />
  ) : resolvedKind === "remote-host" ? (
    <ServerIcon className="size-3.5 shrink-0" aria-hidden />
  ) : resolvedKind === "lightweight-ssh" ? (
    <TerminalIcon className="size-3.5 shrink-0" aria-hidden />
  ) : mode === "local" ? (
    <LaptopIcon className="size-3.5 shrink-0" aria-hidden />
  ) : (
    <GitBranchIcon className="size-3.5 shrink-0" aria-hidden />
  )

  const trigger = (
    <button
      type="button"
      data-testid="session-environment-chip"
      data-placement={resolvedKind}
      data-isolation-tier={resolvedTier}
      data-trust-state={sshTrustState ?? undefined}
      className={cn(
        "inline-flex h-7 max-w-56 items-center gap-1.5 rounded-md border px-2 text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring",
        conflict && "border-destructive/50 text-destructive",
        !conflict &&
          resolvedTier === "no-sandbox-ssh" &&
          "border-amber-500/40 text-amber-700 dark:text-amber-400"
      )}
      aria-label={t("aria", { mode: modeLabel })}
    >
      {chipIcon}
      <span className="truncate">{path ? `${modeLabel} · ${leafName(path)}` : modeLabel}</span>
      {restricted ? (
        <span className="shrink-0 font-medium" data-testid="session-environment-restricted">
          · {t("restricted")}
        </span>
      ) : null}
    </button>
  )

  const details = (
    <>
      <div className="space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm font-medium">{modeLabel}</p>
          <Badge
            variant={resolvedTier === "os-sandbox" ? "secondary" : "outline"}
            className="gap-1 text-[10px]"
            data-testid="session-environment-isolation-badge"
          >
            <ShieldCheckIcon className="size-3" aria-hidden />
            {tierLabel}
          </Badge>
        </div>
        {path ? <p className="break-all text-xs text-muted-foreground">{path}</p> : null}
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
        <dt className="text-muted-foreground">{t("execution")}</dt>
        <dd className="truncate" data-testid="session-environment-placement">
          {placementLabel}
        </dd>
        <dt className="text-muted-foreground">{t("isolation")}</dt>
        <dd className="truncate">{tierLabel}</dd>
        {sshBinding ? null : (
          <>
            <dt className="text-muted-foreground">{t("base")}</dt>
            <dd>{baseLabel(t, execution?.base)}</dd>
          </>
        )}
        {branch ? (
          <>
            <dt className="text-muted-foreground">{t("branch")}</dt>
            <dd className="truncate">{branch}</dd>
          </>
        ) : null}
        {state ? (
          <>
            <dt className="text-muted-foreground">{t("state")}</dt>
            <dd className={cn(conflict && "font-medium text-destructive")}>{state}</dd>
          </>
        ) : null}
      </dl>
      {sshBinding ? <SshWorkspaceTrustControlView view={sshTrust} /> : null}
      <div className="flex items-center gap-2">
        {/* Worktrees, environments and bases are this device's; a remote folder has none. */}
        {sshBinding ? null : (
          <Button type="button" variant="outline" size="sm" className="flex-1" onClick={onManage}>
            <Settings2Icon className="size-3.5" aria-hidden />
            {t("manage")}
          </Button>
        )}
        <Button asChild variant="ghost" size="sm" data-testid="session-environment-devices-link">
          <Link href="/devices">
            <MonitorIcon className="size-3.5" aria-hidden />
            {t("manageDevices")}
          </Link>
        </Button>
      </div>
    </>
  )

  // Radix will not open a HoverCard from a tap, so a touch device gets the
  // Popover instead. Same trigger, same content, one definition of each.
  if (!hasHover) {
    return (
      <Popover>
        <PopoverTrigger asChild>{trigger}</PopoverTrigger>
        <PopoverContent align="start" className="w-80 space-y-3">
          {details}
        </PopoverContent>
      </Popover>
    )
  }

  return (
    <HoverCard openDelay={0} closeDelay={100}>
      <HoverCardTrigger asChild>{trigger}</HoverCardTrigger>
      <HoverCardContent align="start" className="w-80 space-y-3">
        {details}
      </HoverCardContent>
    </HoverCard>
  )
}
