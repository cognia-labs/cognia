"use client"

import { useSyncExternalStore, type ReactNode } from "react"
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
import type { ChatSession } from "@cognia/agent-config-types"

import { SessionEnvironmentChoice } from "@/components/chat/session-environment-choice"
import {
  useRunHostName,
  useRunPlaceText,
  whereOf,
} from "@/components/project-environment/run-place-text"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useSessionRunPlace } from "@/hooks/chat/use-session-run-place"
import { useChatSandboxState } from "@/hooks/sandbox/use-chat-sandbox-state"
import { useSshWorkspaceTrust } from "@/hooks/terminal/use-ssh-workspace-trust"
import {
  SshWorkspaceTrustControlView,
  sshWorkspaceTrustDisplayState,
} from "@/components/terminal/ssh-workspace/ssh-workspace-trust-control"
import { useCharacter } from "@/lib/data-hooks/context"
import { sshWorkspaceBindingOf } from "@/lib/terminal/ssh-workspace-binding"
import {
  getSandboxRuntimeAvailability,
  subscribeSandboxRuntimeAvailability,
} from "@/lib/sandbox/runtime-availability"
import { cn } from "@/lib/utils"
import type { SessionWorkspaceBaseSpec } from "@cognia/plugin-contract/types/execution-context"
import { resolveSessionWorkspaceRoot } from "@/lib/task-workspace/session-execution-context"

type SessionPlacementKind = "local" | "remote-host" | "lightweight-ssh"

interface SessionEnvironmentChipProps {
  session: ChatSession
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
 * Which files a conversation works on and where its turns run: what its Host
 * expects of the next one, and what it reported about the last.
 */
export function SessionEnvironmentChip({ session, onManage }: SessionEnvironmentChipProps) {
  const t = useTranslations("chat.header.environment")
  const tCard = useTranslations("projectEnvironment.card")
  const { executionContext } = session
  // A lightweight SSH workspace: a folder on another machine, worked on from
  // this desktop. Its trust is shown on the trigger and changed in the card.
  const sshBinding = sshWorkspaceBindingOf(session)
  const sshTrust = useSshWorkspaceTrust(sshBinding)
  const sshTrustState = sshBinding ? sshWorkspaceTrustDisplayState(sshTrust) : null

  const run = useSessionRunPlace(session)
  const hostName = useRunHostName(run.origin)
  const text = useRunPlaceText(hostName)
  const tier = useIsolationLabel(session, run, text)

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
  const projectId = executionContext?.projectId || session.projectId

  const placement: SessionPlacementKind = sshBinding
    ? "lightweight-ssh"
    : hostName.here
      ? "local"
      : "remote-host"
  const blocked =
    !sshBinding && run.expected !== undefined && whereOf(run.expected).kind === "nowhere"
  const restricted = sshTrustState !== null && sshTrustState !== "trusted"

  const ChipIcon =
    conflict || blocked
      ? AlertTriangleIcon
      : placement === "remote-host"
        ? ServerIcon
        : placement === "lightweight-ssh"
          ? TerminalIcon
          : mode === "local"
            ? LaptopIcon
            : GitBranchIcon

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="session-environment-chip"
          data-placement={placement}
          data-isolation={tier?.kind}
          data-trust-state={sshTrustState ?? undefined}
          className={cn(
            "inline-flex h-7 max-w-56 items-center gap-1.5 rounded-md border px-2 text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring",
            (conflict || blocked) && "border-destructive/50 text-destructive",
            !conflict && sshBinding && "border-amber-500/40 text-amber-700 dark:text-amber-400"
          )}
          aria-label={t("aria", { mode: modeLabel })}
        >
          <ChipIcon className="size-3.5 shrink-0" aria-hidden />
          <span className="truncate">{path ? `${modeLabel} · ${leafName(path)}` : modeLabel}</span>
          {restricted ? (
            <span className="shrink-0 font-medium" data-testid="session-environment-restricted">
              · {t("restricted")}
            </span>
          ) : null}
          {blocked ? (
            <span className="shrink-0 font-medium" data-testid="session-environment-blocked">
              · {tCard("blocked")}
            </span>
          ) : null}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 space-y-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-medium">{modeLabel}</p>
            {tier ? (
              <Badge
                variant={tier.isolated ? "secondary" : "outline"}
                className="gap-1 text-[10px]"
                data-testid="session-environment-isolation-badge"
              >
                <ShieldCheckIcon className="size-3" aria-hidden />
                {tier.label}
              </Badge>
            ) : null}
          </div>
          {path ? <p className="break-all text-xs text-muted-foreground">{path}</p> : null}
        </div>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
          <dt className="text-muted-foreground">{t("execution")}</dt>
          {sshBinding ? (
            <dd className="truncate" data-testid="session-environment-placement">
              {t("placement.lightweightSsh", {
                label: sshTrust.profile?.name.trim() ?? sshBinding.profileId,
              })}
            </dd>
          ) : (
            <RunPlace run={run} hostName={hostName.name} text={text} />
          )}
          {sshBinding ? null : (
            <>
              <dt className="text-muted-foreground">{tCard("host")}</dt>
              <dd className="break-words">
                <HostKind run={run} name={hostName.name} />
              </dd>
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
        {!sshBinding && projectId ? (
          <SessionEnvironmentChoice
            session={session}
            projectId={projectId}
            disabled={run.reach !== "ok"}
          />
        ) : null}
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
      </PopoverContent>
    </Popover>
  )
}

type RunState = ReturnType<typeof useSessionRunPlace>
type RunText = ReturnType<typeof useRunPlaceText>

function HostKind({ run: { forecast }, name }: { run: RunState; name: string }) {
  const t = useTranslations("projectEnvironment.card")
  if (!forecast) return name
  const { alwaysOn, multiTenant } = forecast.host
  return t(`hostKind.${multiTenant ? "shared" : alwaysOn ? "always" : "desktop"}`, { name })
}

/** The place, whether it is a forecast or a report, and why the two differ. */
function RunPlace({ run, hostName, text }: { run: RunState; hostName: string; text: RunText }) {
  const t = useTranslations("projectEnvironment.card")
  const { expected, actual, reach } = run
  // The report names a provider by its id, and the forecast by its name.
  const target = expected?.kind === "placed" ? expected.target : undefined
  const last =
    actual?.kind === "sandbox" &&
    expected?.kind === "placed" &&
    target?.kind === "remote" &&
    actual.provider === target.providerId
      ? { ...actual, provider: expected.provider ?? actual.provider }
      : actual
  const blocked = expected !== undefined && whereOf(expected).kind === "nowhere"
  const shown = blocked ? expected : (last ?? expected)
  const place = shown && text.place(shown)

  const notes: { text: ReactNode; warn?: boolean }[] = []
  if (reach !== "ok") {
    notes.push({ text: t(reach, { host: hostName }), warn: true })
  } else if (run.error !== undefined) {
    notes.push({ text: t("noAnswer", { message: run.error }), warn: true })
  } else if (!shown) {
    notes.push({ text: t("asking") })
  } else if (!blocked) {
    const builtin = run.forecast?.host.alwaysOn ? "builtin.always" : "builtin.desktop"
    notes.push({ text: t(last ? "actual" : run.external ? "expected" : builtin) })
  }
  const why = shown && reach === "ok" && text.reason(shown)
  if (why) notes.push({ text: why, warn: true })
  if (!blocked && last && expected && text.place(last) !== text.place(expected)) {
    notes.push({ text: t("next", { next: text.sentence(expected) }) })
  }
  return (
    <dd className="min-w-0 space-y-0.5">
      <p
        className={cn("break-words", blocked && "font-medium text-destructive")}
        data-testid="session-environment-placement"
      >
        {place ? (reach === "ok" ? place : t("last", { place })) : t("unknown")}
      </p>
      {notes.map((note, index) => (
        <p
          key={index}
          className={cn(
            "break-words text-[11px]",
            note.warn ? "text-amber-700 dark:text-amber-400" : "text-muted-foreground"
          )}
        >
          {note.text}
        </p>
      ))}
    </dd>
  )
}

/** What separates the conversation's commands from the rest of the machine. */
function useIsolationLabel(
  session: ChatSession,
  run: RunState,
  text: RunText
): { kind: string; label: string; isolated: boolean } | undefined {
  const t = useTranslations("chat.header.environment.tiers")
  const tCard = useTranslations("projectEnvironment.card.tier")
  const character = useCharacter(session.characterId)
  const { state } = useChatSandboxState(session, character)
  const availability = useSyncExternalStore(
    subscribeSandboxRuntimeAvailability,
    getSandboxRuntimeAvailability,
    getSandboxRuntimeAvailability
  )
  if (state === "ssh") return { kind: "no-sandbox-ssh", label: t("noSandboxSsh"), isolated: false }

  const shown = run.actual ?? run.expected
  if (!shown) return undefined
  const { kind } = whereOf(shown)
  if (kind === "nowhere" || kind === "starting") return undefined
  if (kind !== "process") {
    const tier = shown.kind === "placed" || shown.kind === "sandbox" ? shown.tier : undefined
    const label = tCard("sandbox", { tier: text.tier(tier ?? "container") })
    return { kind: tier ?? "container", label, isolated: true }
  }
  if (run.external) return { kind: "host-process", label: tCard("hostProcess"), isolated: false }
  // The built-in agent on its own Host: the conversation's sandbox setting.
  if (state === "os" && availability.os.available)
    return { kind: "os-sandbox", label: t("osSandbox"), isolated: true }
  if (state === "container" || state === "microvm") {
    const label = tCard("sandbox", { tier: text.tier(state === "container" ? state : "vm") })
    return { kind: state, label, isolated: true }
  }
  return { kind: "full-host", label: t("fullHost"), isolated: false }
}
