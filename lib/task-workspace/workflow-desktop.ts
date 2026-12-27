import { isTauri } from "@/lib/platform/detect"
import type {
  AgentTeam,
  AgentTeammate,
  AgentTeamTask,
} from "@cognia/plugin-contract/types/agent/agent-team"
import { useChatStore } from "@/stores/chat"
import {
  attachWorkflowRenderer,
  workflowRenderer,
  type WorkflowPort,
  type WorkflowTarget,
} from "./workflow-channel"
import {
  confirmWorkflowSelection,
  markWorkflowSelectionRequired,
  type WorkflowChoice,
} from "./workflow-selection"

/** One private Tauri callback per Host. Never publish a frame on a shared event bus. */
export function desktopPort(
  open: (push: (frame: unknown) => void) => Promise<void>,
  post: (frame: object | null) => Promise<void>
): WorkflowPort {
  let ready = false,
    closed = false
  let queue: Promise<void> = Promise.resolve()
  let fail = () => {}
  return {
    listen(receive, disconnect) {
      const close = () => {
        if (closed) return
        closed = true
        void queue.then(() => post(null)).catch(() => {})
      }
      fail = () => {
        if (!closed) {
          close()
          disconnect()
        }
      }
      queue = open((frame) => {
        if (closed) return
        const kind = (frame as { kind?: string } | null)?.kind
        if (kind === "closed") {
          fail()
          return
        }
        if (kind === "hello") ready = true
        receive(frame)
      }).catch(fail)
      return close
    },
    send(frame) {
      // attachWorkflowRenderer repeats listen when it receives the Host greeting.
      if (!closed && ready) queue = queue.then(() => post(frame)).catch(fail)
    },
  }
}

type DesktopChoice = WorkflowChoice & { packageSha256?: string }

export async function desktopWorkflowChoices(): Promise<DesktopChoice[]> {
  if (!isTauri()) return []
  const { invoke } = await import("@tauri-apps/api/core")
  return invoke<DesktopChoice[]>("task_workspace_workflow_choices")
}

interface DesktopSquads {
  teams: Record<
    string,
    Pick<AgentTeam, "name" | "description" | "task" | "leadId" | "teammateIds" | "taskIds">
  >
  teammates: Record<
    string,
    Pick<AgentTeammate, "teamId" | "name" | "description"> & {
      config: Pick<AgentTeammate["config"], "systemPrompt">
    }
  >
  tasks: Record<string, Pick<AgentTeamTask, "assignedTo" | "description">>
}

export function desktopTeam(squadId: string, state: DesktopSquads) {
  const team = state.teams[squadId]
  if (!team) throw new Error("Unknown Squad")
  const members = team.teammateIds
    .filter((id) => id !== team.leadId)
    .map((id) => {
      const m = state.teammates[id]
      if (!m || m.teamId !== squadId) throw new Error("Invalid Squad binding")
      const task = team.taskIds.map((id) => state.tasks[id]).find((t) => t?.assignedTo === id)
      return {
        name: m.name,
        task: task?.description || m.description || team.task || m.name,
        instructions: m.config.systemPrompt || m.description || m.name,
      }
    })
  if (!members.length) throw new Error("Missing Squad members")
  return { name: team.name, objective: team.description || team.task || team.name, members }
}

export function selectDesktopWorkflow(
  target: WorkflowTarget,
  choice: DesktopChoice,
  readSquads: () => Promise<DesktopSquads>
) {
  const { sessionId, squadId } = target
  const current = workflowRenderer(sessionId)
  if (current && current.view.state !== "unavailable") throw new Error("Already paired")
  const key = crypto.randomUUID()
  const pin = JSON.stringify(["desktop", squadId ?? null, choice.providerId, choice.id])
  let pending = false
  let sent = false
  let invoke: typeof import("@tauri-apps/api/core").invoke
  const port = desktopPort(
    async (receive) => {
      const api = await import("@tauri-apps/api/core")
      invoke = api.invoke
      const binding = squadId
        ? {
            kind: "bind",
            squad: true,
            sessionId,
            squadId,
            team: desktopTeam(squadId, await readSquads()),
          }
        : { kind: "bind", squad: false, sessionId }
      const { getSession } = await import("@/lib/db/sessions")
      const session = await getSession(sessionId)
      if (
        !session ||
        (session.squadId ?? undefined) !== squadId ||
        (!("workflowSelectionRequired" in session) &&
          useChatStore.getState().sessions[sessionId]?.messages.length)
      )
        throw new Error("Workflow requires an empty local session")
      pending = (await markWorkflowSelectionRequired(sessionId, pin)) !== "resume"
      const frames = new api.Channel<unknown>()
      frames.onmessage = (frame) => {
        receive(frame)
        const client = workflowRenderer(sessionId)
        const v = client?.view
        if (!client || !v) return
        if (!sent && v.state === "available") {
          if (!v.choices.some((c) => c.providerId === choice.providerId && c.id === choice.id))
            return receive({ kind: "closed" })
          sent = true
          client.select(choice.id)
        }
        if (v.state === "ready" && pending) {
          pending = false
          void confirmWorkflowSelection(sessionId, pin).catch(() => receive({ kind: "closed" }))
        }
      }
      await invoke("task_workspace_workflow_open", {
        key,
        binding,
        frames,
        providerId: choice.providerId,
        packageSha256: choice.packageSha256,
      })
    },
    async (frame) => {
      if (invoke) await invoke("task_workspace_workflow_send", { key, frame })
    }
  )
  return attachWorkflowRenderer(port, target)
}
