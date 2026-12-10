"use client"

import { useCallback, useEffect } from "react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import {
  CheckIcon,
  FolderIcon,
  FolderKanbanIcon,
  FolderXIcon,
  MessageSquareDashedIcon,
  ServerOffIcon,
  UnplugIcon,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import {
  useSessionWorkspaceMoveMenu,
  type MovableSession,
} from "@/hooks/workspace/use-move-session-workspace"
import type {
  ContextPanelRecovery,
  ContextPanelUnavailability,
  ContextPanelUnavailableReason,
  DirectContextPanelRecovery,
} from "@/lib/context-workbench/panel-availability"
import { requestWorkspaceDialog } from "@/lib/workspace/workspace-dialog-request"
import { useSessionStore } from "@/stores/chat/session-store"
import { useUIStore } from "@/stores/ui/ui-store"
import {
  beginRightPanelRecovery,
  classifyRightPanelCategory,
  classifyRightPanelSurface,
  recordRightPanelEntryExposure,
  type RightPanelCategory,
  type RightPanelRecoveryKind,
  type RightPanelSurface,
} from "@/lib/telemetry/right-panel-telemetry"

/** The `contextWorkbench.availability.recovery.*` key naming a recovery step. */
export function contextPanelRecoveryLabelKey(
  recovery: ContextPanelRecovery
): "pair" | "reconnect" | "configureProject" | "linkProject" {
  switch (recovery.kind) {
    case "connect-host":
      return recovery.intent
    case "configure-project":
      return "configureProject"
    case "link-project":
      return "linkProject"
  }
}

function toTelemetryRecoveryKind(recovery: ContextPanelRecovery): RightPanelRecoveryKind {
  switch (recovery.kind) {
    case "connect-host":
      return recovery.intent
    case "configure-project":
      return "configure-project"
    case "link-project":
      return "link-project"
  }
}

export interface ContextPanelRecoveryTelemetryContext {
  scopeKey?: string
  panelId?: string
  surface?: RightPanelSurface
  resourceKind?: string
  workbenchInstanceId?: string
  unavailableReason?: ContextPanelUnavailableReason
}

/**
 * Run a one-step recovery. One runner for every surface that offers one — the
 * panel body, the workbench menus, Quick Switch — so "Connect a Host" goes to
 * the same place wherever it is clicked: the route every runtime notice uses,
 * or the desktop's connectivity settings as the status bar opens them.
 */
export function useContextPanelRecovery(
  telemetry?: ContextPanelRecoveryTelemetryContext
): (
  recovery: DirectContextPanelRecovery,
  callContext?: ContextPanelRecoveryTelemetryContext
) => void {
  const router = useRouter()
  const requestOpenSettings = useUIStore((state) => state.requestOpenSettings)
  const defaultScopeKey = telemetry?.scopeKey
  const defaultPanelId = telemetry?.panelId
  const defaultSurface = telemetry?.surface
  const defaultResourceKind = telemetry?.resourceKind
  const defaultWorkbenchInstanceId = telemetry?.workbenchInstanceId
  const defaultUnavailableReason = telemetry?.unavailableReason
  return useCallback(
    (recovery: DirectContextPanelRecovery, callContext?: ContextPanelRecoveryTelemetryContext) => {
      const scopeKey = callContext?.scopeKey ?? defaultScopeKey
      const panelId = callContext?.panelId ?? defaultPanelId
      const surface =
        callContext?.surface ??
        defaultSurface ??
        classifyRightPanelSurface(
          callContext?.resourceKind ?? defaultResourceKind,
          callContext?.workbenchInstanceId ?? defaultWorkbenchInstanceId
        )
      const unavailableReason = callContext?.unavailableReason ?? defaultUnavailableReason
      if (scopeKey && panelId) {
        beginRightPanelRecovery({
          scopeKey,
          surface,
          panelCategory: classifyRightPanelCategory(panelId),
          unavailableReason: unavailableReason ?? "other",
          recoveryKind: toTelemetryRecoveryKind(recovery),
        })
      }
      if (recovery.kind === "configure-project") {
        requestWorkspaceDialog("manage", { workspaceId: recovery.projectId })
        return
      }
      if (recovery.destination.kind === "route") router.push(recovery.destination.href)
      else requestOpenSettings("connectivity")
    },
    [
      defaultPanelId,
      defaultResourceKind,
      defaultScopeKey,
      defaultSurface,
      defaultUnavailableReason,
      defaultWorkbenchInstanceId,
      requestOpenSettings,
      router,
    ]
  )
}

const REASON_ICONS: Record<ContextPanelUnavailableReason, typeof UnplugIcon> = {
  "host-not-paired": UnplugIcon,
  "host-offline": ServerOffIcon,
  "no-session": MessageSquareDashedIcon,
  "no-project": FolderKanbanIcon,
  "no-project-root": FolderXIcon,
}

/**
 * What a workbench panel shows in place of its renderer while it declares
 * itself unavailable: why, and the step that clears it where one applies.
 */
export function ContextPanelUnavailable({
  unavailability,
  scopeKey,
  panelId,
  surface,
}: {
  unavailability: ContextPanelUnavailability
  scopeKey?: string
  panelId?: string
  surface?: RightPanelSurface
}) {
  const t = useTranslations("contextWorkbench.availability")
  const { reason, recovery } = unavailability
  const Icon = REASON_ICONS[reason]
  const panelCategory: RightPanelCategory = classifyRightPanelCategory(panelId)
  const resolvedSurface: RightPanelSurface = surface ?? "chat-dock"
  useEffect(() => {
    if (!recovery) return
    void recordRightPanelEntryExposure({
      surface: resolvedSurface,
      entry: "unavailable-recovery",
      panelCategory,
      dedupeKey: `unavailable:${scopeKey ?? "none"}:${panelCategory}:${reason}`,
    })
  }, [panelCategory, reason, recovery, resolvedSurface, scopeKey])
  return (
    <Empty
      className="h-full rounded-none border-0"
      data-testid="context-panel-unavailable"
      data-reason={reason}
    >
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Icon aria-hidden />
        </EmptyMedia>
        <EmptyTitle className="text-base">{t(`reasons.${reason}.title`)}</EmptyTitle>
        <EmptyDescription>{t(`reasons.${reason}.description`)}</EmptyDescription>
      </EmptyHeader>
      {recovery ? (
        <EmptyContent>
          <ContextPanelRecoveryAction
            recovery={recovery}
            scopeKey={scopeKey}
            panelId={panelId}
            surface={resolvedSurface}
            unavailableReason={reason}
          />
        </EmptyContent>
      ) : null}
    </Empty>
  )
}

function ContextPanelRecoveryAction({
  recovery,
  scopeKey,
  panelId,
  surface,
  unavailableReason,
}: {
  recovery: ContextPanelRecovery
  scopeKey?: string
  panelId?: string
  surface: RightPanelSurface
  unavailableReason: ContextPanelUnavailableReason
}) {
  const t = useTranslations("contextWorkbench.availability.recovery")
  const run = useContextPanelRecovery({
    scopeKey,
    panelId,
    surface,
    unavailableReason,
  })
  if (recovery.kind === "link-project")
    return (
      <LinkProjectRecovery
        sessionId={recovery.sessionId}
        scopeKey={scopeKey}
        panelId={panelId}
        surface={surface}
        unavailableReason={unavailableReason}
      />
    )
  return (
    <Button
      type="button"
      size="sm"
      data-testid="context-panel-recovery"
      onClick={() => run(recovery)}
    >
      {t(contextPanelRecoveryLabelKey(recovery))}
    </Button>
  )
}

function LinkProjectRecovery({
  sessionId,
  scopeKey,
  panelId,
  surface,
  unavailableReason,
}: {
  sessionId: string
  scopeKey?: string
  panelId?: string
  surface: RightPanelSurface
  unavailableReason: ContextPanelUnavailableReason
}) {
  const session = useSessionStore((state) => state.sessions.find((row) => row.id === sessionId))
  return session ? (
    <LinkProjectMenu
      session={session}
      scopeKey={scopeKey}
      panelId={panelId}
      surface={surface}
      unavailableReason={unavailableReason}
    />
  ) : null
}

/** The conversation list's own "Move to workspace" menu, offered where it is needed. */
function LinkProjectMenu({
  session,
  scopeKey,
  panelId,
  surface,
  unavailableReason,
}: {
  session: MovableSession
  scopeKey?: string
  panelId?: string
  surface: RightPanelSurface
  unavailableReason: ContextPanelUnavailableReason
}) {
  const t = useTranslations("contextWorkbench.availability.recovery")
  const { workspaceTargets, canMoveWorkspace, movingWorkspace, onMoveWorkspace } =
    useSessionWorkspaceMoveMenu(session)
  if (!canMoveWorkspace) return null
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          size="sm"
          disabled={movingWorkspace}
          data-testid="context-panel-recovery"
        >
          <FolderKanbanIcon className="size-4" />
          {t("linkProject")}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent className="max-h-72 overflow-y-auto">
        {workspaceTargets.map((workspace) => {
          const current = workspace.id === session.projectId
          return (
            <DropdownMenuItem
              key={workspace.id}
              disabled={current}
              aria-current={current ? "true" : undefined}
              data-testid={`context-panel-recovery-workspace-${workspace.id}`}
              onSelect={() => {
                if (scopeKey && panelId) {
                  beginRightPanelRecovery({
                    scopeKey,
                    surface,
                    panelCategory: classifyRightPanelCategory(panelId),
                    unavailableReason,
                    recoveryKind: "link-project",
                  })
                }
                onMoveWorkspace(workspace.id)
              }}
            >
              {current ? <CheckIcon className="size-4" /> : <FolderIcon className="size-4" />}
              <span className="truncate">{workspace.name}</span>
            </DropdownMenuItem>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
