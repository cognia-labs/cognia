"use client"

/**
 * The body of a `contextPanels` entry with `kind: "process"` (ADR-0277).
 *
 * It finds the instance that belongs to the conversation: the one it used last,
 * the only one of its workspace, or a list to choose from. Without one it shows
 * the start button, or why nothing can start here. Nothing in it is plugin
 * code, so it works for every plugin runtime.
 */

import { useCallback, useEffect, useMemo, useState, type ComponentType } from "react"
import { useTranslations } from "next-intl"
import { PlayIcon, ServerIcon } from "lucide-react"

import type { ContextPanelRenderProps, ContextResource } from "@cognia/plugin-contract/types/context-workbench"
import type { PluginProcessContextPanelDef } from "@cognia/plugin-contract/types/plugin/plugin-context-panel"
import { ContextPanelUnavailable } from "@/components/context-workbench/context-panel-unavailable"
import { PluginSurface } from "@/components/plugins/plugin-surface"
import { Button } from "@/components/ui/button"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Spinner } from "@/components/ui/spinner"
import { useWorkspacePanelAvailability } from "@/hooks/context-workbench/use-workspace-panel-availability"
import {
  usePersistentProcesses,
  useProcessLabel,
  useProcessReasonText,
} from "@/hooks/plugins/use-persistent-processes"
import { invokePluginTool } from "@/lib/plugin/core/invoke-plugin-tool"
import { resolveSessionRoot } from "@/lib/plugin/core/invocation-root"
import {
  PersistentProcessError,
  persistentProcessesSupported,
  processFailureReason,
  readPersistentProcessApproval,
  type PersistentProcessRecord,
} from "@/lib/plugin/persistent-processes/client"
import { mayRestartProcess, processPluginOf } from "@/lib/plugin/persistent-processes/controls"
import {
  markProcessSeen,
  usedProcess,
  useProcessUseStore,
} from "@/lib/plugin/persistent-processes/conversations"
import { sessionRunsHere } from "@/lib/plugin/persistent-processes/place"
import { startPersistentProcess } from "@/lib/plugin/persistent-processes/start"
import { useArtifactStore } from "@/stores/artifact/artifact-store"
import { useSessionStore } from "@/stores/chat/session-store"
import { usePluginStore } from "@/stores/plugin-runtime/plugin-store"

import { PersistentProcessView } from "./persistent-process-view"
import { ProcessStateBadge } from "./process-status"

/** The conversation a resource belongs to, if it belongs to one. */
export function conversationOfResource(resource: ContextResource): string | undefined {
  switch (resource.kind) {
    case "session":
      return resource.sessionId
    case "artifact":
      return useArtifactStore.getState().artifacts[resource.artifactId]?.sessionId
    case "canvas-document":
      return useArtifactStore.getState().canvasDocuments[resource.documentId]?.sessionId ?? undefined
    default:
      return undefined
  }
}

/** Where the process of this conversation runs, or why it cannot. */
type Place = { root: string } | { error: unknown } | undefined

function usePlace(pluginId: string, declarationId: string, sessionId: string | undefined): Place {
  // The declaration reaches the desktop Host while the plugin is turned on, and
  // the conversation can move to another workspace.
  const plugin = usePluginStore((state) => state.plugins[pluginId])
  const scope = plugin?.manifest.persistentProcesses?.find(({ id }) => id === declarationId)?.scope
  const enabled = plugin?.status === "enabled"
  const workspaceKey = useSessionStore((state) => {
    const session = state.sessions.find((row) => row.id === sessionId)
    return session && JSON.stringify([session.projectId, session.executionContext ?? null])
  })
  const key = JSON.stringify([pluginId, declarationId, sessionId, workspaceKey, enabled])
  const [found, setFound] = useState<{ key: string; place: Place }>()

  useEffect(() => {
    if (!enabled || !scope) return
    let over = false
    const find = async (): Promise<Place> => {
      if (!(await persistentProcessesSupported())) {
        throw new PersistentProcessError("not_supported", "")
      }
      if (scope === "app") {
        return { root: (await readPersistentProcessApproval(pluginId, declarationId, undefined)).root }
      }
      if (!sessionId || !(await sessionRunsHere(sessionId))) {
        throw new PersistentProcessError("sandboxed_session", "")
      }
      const root = await resolveSessionRoot(sessionId)
      if (!root) throw new PersistentProcessError("directory_outside_workspace", "")
      // The Host names a workspace by its real path.
      return { root: (await readPersistentProcessApproval(pluginId, declarationId, root)).root }
    }
    find()
      .catch((error: unknown) => ({ error }))
      .then((place) => {
        if (!over) setFound({ key, place })
      })
    return () => {
      over = true
    }
  }, [declarationId, enabled, key, pluginId, scope, sessionId])
  return found?.key === key ? found.place : undefined
}

/**
 * What the start button hands to the plugin's tool: the resource, if the tool
 * declares that parameter. A Python function fails on one it does not name.
 */
function startToolArguments(
  pluginId: string,
  toolName: string,
  resource: ContextResource
): Record<string, unknown> {
  const tool = usePluginStore
    .getState()
    .plugins[pluginId]?.tools?.find(({ definition }) => definition.name === toolName)
  const parameters = tool?.definition.parametersSchema?.properties
  const takesResource = !!parameters && typeof parameters === "object" && "resource" in parameters
  return takesResource ? { resource } : {}
}

interface ProcessPanelProps extends ContextPanelRenderProps {
  pluginId: string
  def: PluginProcessContextPanelDef
}

function ProcessPanel({ pluginId, def, resource, active }: ProcessPanelProps) {
  const sessionId = conversationOfResource(resource)
  const session = useSessionStore((state) => state.sessions.find((row) => row.id === sessionId))
  const { workspace } = useWorkspacePanelAvailability(sessionId ?? null, session)
  const scope = usePluginStore(
    (state) =>
      state.plugins[pluginId]?.manifest.persistentProcesses?.find(({ id }) => id === def.process)
        ?.scope
  )
  const place = usePlace(pluginId, def.process, sessionId)
  const records = usePersistentProcesses()
  const uses = useProcessUseStore((state) => state.uses)
  // A choice holds for one conversation.
  const [choice, setChoice] = useState<{ sessionId?: string; instanceId: string }>()

  const root = place && "root" in place ? place.root : undefined
  const instances = useMemo(
    () =>
      records.filter(
        (record) =>
          record.ownerId === pluginId &&
          record.declarationId === def.process &&
          record.root === root
      ),
    [def.process, pluginId, records, root]
  )
  const wanted =
    choice && choice.sessionId === sessionId
      ? choice.instanceId
      : sessionId && usedProcess(uses, sessionId, pluginId, def.process)
  const current =
    instances.find((record) => record.instanceId === wanted) ??
    (instances.length === 1 ? instances[0] : undefined)

  useEffect(() => {
    if (active && sessionId && current) markProcessSeen(sessionId, current)
  }, [active, current, sessionId])

  const start = useCallback(async () => {
    if (def.startTool) {
      const args = startToolArguments(pluginId, def.startTool, resource)
      await invokePluginTool(pluginId, def.startTool, args, { surfaceSessionId: sessionId })
      return
    }
    const plugin = processPluginOf(pluginId)
    if (!plugin) throw new PersistentProcessError("owner_removed", "")
    const options = sessionId ? { workspace: { sessionId } } : {}
    const record = await startPersistentProcess(plugin, def.process, options)
    setChoice({ sessionId, instanceId: record.instanceId })
  }, [def.process, def.startTool, pluginId, resource, sessionId])

  if (!place) return <div className="flex h-full items-center justify-center"><Spinner /></div>
  if ("error" in place) {
    // What the conversation is missing comes with the step that adds it. Asked
    // only now: a conversation can have a directory of its own in a project
    // without a folder.
    const confined =
      place.error instanceof PersistentProcessError && place.error.reason === "sandboxed_session"
    return scope === "workspace" && workspace && !confined ? (
      <ContextPanelUnavailable unavailability={workspace} />
    ) : (
      <Notice pluginId={pluginId} def={def} reason={place.error} />
    )
  }
  if (current) {
    return (
      <PersistentProcessView
        instanceId={current.instanceId}
        active={active}
        // The Host's own restart keeps the options. The plugin's start may not.
        onRestart={def.startTool && !mayRestartProcess(current) ? start : undefined}
      />
    )
  }
  if (instances.length > 1) {
    return (
      <Choice
        instances={instances}
        onChoose={(instanceId) => setChoice({ sessionId, instanceId })}
      />
    )
  }
  return <Notice pluginId={pluginId} def={def} onStart={start} />
}

function Notice({
  pluginId,
  def,
  reason,
  onStart,
}: {
  pluginId: string
  def: PluginProcessContextPanelDef
  /** Why nothing can start here. */
  reason?: unknown
  onStart?: () => Promise<void>
}) {
  const t = useTranslations("plugins.persistentProcesses")
  const describe = useProcessReasonText()
  const label = useProcessLabel(pluginId, def.process, def.process)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string>()
  const start = async () => {
    setBusy(true)
    setFailure(undefined)
    try {
      await onStart?.()
    } catch (error) {
      const declined =
        processFailureReason(error) === "approval_declined"
      if (!declined) {
        setFailure(t("errors.startFailed", { process: label, error: describe.error(error) }))
      }
    } finally {
      setBusy(false)
    }
  }
  return (
    <Empty className="h-full rounded-none border-0" data-testid="process-panel-notice">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <ServerIcon aria-hidden />
        </EmptyMedia>
        <EmptyTitle className="text-base break-words">{label}</EmptyTitle>
        <EmptyDescription>{reason === undefined ? t("panel.notRunning") : describe.error(reason)}</EmptyDescription>
      </EmptyHeader>
      {onStart ? (
        <EmptyContent>
          <Button type="button" size="sm" disabled={busy} onClick={() => void start()}>
            {busy ? <Spinner className="size-3.5" /> : <PlayIcon aria-hidden />}
            {t("actions.start")}
          </Button>
          {failure ? (
            <p role="alert" className="text-xs break-words text-destructive">
              {failure}
            </p>
          ) : null}
        </EmptyContent>
      ) : null}
    </Empty>
  )
}

function Choice({
  instances,
  onChoose,
}: {
  instances: readonly PersistentProcessRecord[]
  onChoose: (instanceId: string) => void
}) {
  const t = useTranslations("plugins.persistentProcesses.panel")
  return (
    <div className="space-y-2 p-3">
      <h3 className="text-sm font-medium">{t("choose")}</h3>
      <ul className="space-y-1">
        {instances.map((record) => (
          <li key={record.instanceId}>
            <Button
              type="button"
              variant="outline"
              className="h-auto w-full justify-between gap-2 py-2"
              onClick={() => onChoose(record.instanceId)}
            >
              <span className="min-w-0 truncate font-mono text-xs">
                {record.key || t("noKey")}
              </span>
              <ProcessStateBadge state={record.state} />
            </Button>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** Build the React renderer for a `kind: "process"` manifest entry. */
export function createProcessContextPanelRenderer(
  pluginId: string,
  def: PluginProcessContextPanelDef
): ComponentType<ContextPanelRenderProps> {
  function PluginProcessPanel(props: ContextPanelRenderProps) {
    return (
      <PluginSurface
        pluginId={pluginId}
        surfaceId={`context-panel-process:${pluginId}:${def.id}`}
        formFactor="panel"
        container={false}
      >
        <ProcessPanel {...props} pluginId={pluginId} def={def} />
      </PluginSurface>
    )
  }
  PluginProcessPanel.displayName = `PluginProcessContextPanel(${pluginId}:${def.id})`
  return PluginProcessPanel
}
