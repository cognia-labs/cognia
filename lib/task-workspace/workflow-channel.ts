import { z } from "zod"
import type { UIMessage } from "ai"
import { useChatStore } from "@/stores/chat"
import { isSquadRunPart } from "@/lib/chat/parts-extensions"

/** A private point-to-point capability supplied by the local shell. Never a broadcast or plugin bus. */
export interface WorkflowPort {
  send(frame: object): void
  listen(receive: (frame: unknown) => void, disconnect: () => void): () => void
}
export interface WorkflowTarget {
  sessionId: string
  squadId?: string
}
const text = z.string().min(1)
const target = { sessionId: text, squadId: text.optional() }
const stamp = { ...target, ticket: text }
const controlAction = z.enum(["pause", "resume", "stop"])
export type WorkflowControl = z.infer<typeof controlAction>
export const workflowCommand = z.discriminatedUnion("kind", [
  z.strictObject({ ...target, kind: z.literal("listen") }),
  z.strictObject({ ...stamp, kind: z.literal("select"), id: text }),
  z.strictObject({
    ...stamp,
    kind: z.literal("control"),
    runId: text,
    action: controlAction,
    requestId: text,
  }),
  z.strictObject({ ...stamp, kind: z.literal("stop-chat"), turnId: text, requestId: text }),
  z.strictObject({ ...stamp, kind: z.literal("turn"), text: text.max(65536), requestId: text }),
  z.strictObject({
    ...stamp,
    kind: z.literal("review"),
    action: z.enum(["apply", "rollback", "recover"]),
  }),
  z.strictObject({ ...stamp, kind: z.literal("decision"), reviewId: text, approved: z.boolean() }),
  z.strictObject({ ...stamp, kind: z.literal("permit"), id: text, approved: z.boolean() }),
])
const preview = z.strictObject({
  action: z.enum(["apply", "rollback"]),
  reviewId: text,
  proposalId: text,
  workflowId: text,
  path: text,
  headOid: text,
  spaceId: text,
  runId: text,
  before: text,
  after: text,
  beforeSha256: text,
  afterSha256: text,
})
const view = z.strictObject({
  ...stamp,
  kind: z.literal("state"),
  state: z.enum(["available", "connecting", "ready", "unavailable"]),
  choices: z
    .array(z.strictObject({ id: text, label: text, providerId: text, propose: z.boolean() }))
    .max(100),
  selected: text.optional(),
  review: preview.optional(),
  permission: z
    .strictObject({
      id: text,
      tool: z.enum(["wf_read_graph", "wf_propose_batch", "wf_apply_template"]),
      workflowId: text,
      child: z.boolean(),
      input: z.record(z.string(), z.unknown()),
    })
    .optional(),
  next: z.enum(["apply", "rollback", "recover"]).optional(),
  result: z
    .enum([
      "restored",
      "applied",
      "rolledBack",
      "denied",
      "failed",
      "unconfirmed",
      "conflict",
      "occupied",
      "invalid",
    ])
    .optional(),
})
const answer = z.strictObject({
  ...target,
  kind: z.literal("accepted"),
  requestId: text,
  accepted: z.boolean(),
  reason: z
    .string()
    .regex(/^[a-z_]{1,48}$/)
    .optional(),
})
// Ordered suffix replacements avoid copying a long transcript on every token.
// A fresh channel always begins with seq=1 and a complete authorized snapshot.
const transcript = z.strictObject({
  ...target,
  kind: z.literal("transcript"),
  seq: z.number().int().positive(),
  from: z.number().int().nonnegative(),
  status: z.enum(["idle", "streaming", "awaiting_approval", "error"]),
  errorMessage: z.string().nullable(),
  turnId: text.optional(),
  startedAt: z.number().optional(),
  messages: z.array(
    z.strictObject({
      id: text,
      role: z.enum(["user", "assistant", "system"]),
      parts: z.array(z.looseObject({ type: text })),
      metadata: z.record(z.string(), z.unknown()).optional(),
    })
  ),
})
const squad = z.strictObject({
  ...target,
  squadId: text,
  kind: z.literal("squad"),
  runId: text,
  report: text.optional(),
  status: z.enum([
    "queued",
    "running",
    "waiting",
    "paused",
    "recovery_required",
    "completed",
    "failed",
    "cancelled",
  ]),
  steps: z.array(
    z.strictObject({
      id: text,
      label: text,
      status: z.enum(["running", "completed", "failed", "skipped"]),
      startedAt: z.number(),
      endedAt: z.number().optional(),
    })
  ),
  allowedActions: z.array(controlAction),
})
export type WorkflowSquad = z.infer<typeof squad>
export type WorkflowTranscript = Omit<z.infer<typeof transcript>, "from" | "messages"> & {
  messages: UIMessage[]
}
const packetSchema = z.discriminatedUnion("kind", [view, answer, transcript, squad])

export type WorkflowView = z.infer<typeof view>
type Command = z.infer<typeof workflowCommand>
type Renderer = {
  view: WorkflowView
  transcript?: WorkflowTranscript
  squads: Record<string, WorkflowSquad>
  controlReason?: string
  control(runId: string, action: WorkflowControl): Promise<boolean>
  stopChat(): Promise<boolean>
  permit(id: string, approved: boolean): void
  select(id: string): void
  review(action: NonNullable<WorkflowView["next"]>): void
  decide(reviewId: string, approved: boolean): void
  turn(text: string): Promise<boolean>
}
const renderers = new Map<string, Renderer>()
const subscribers = new Set<() => void>()
let version = 0
function emit() {
  version++
  for (const f of subscribers) f()
}
export function workflowRenderer(sessionId: string) {
  return renderers.get(sessionId)
}
export function subscribeWorkflowRenderer(f: () => void) {
  subscribers.add(f)
  return () => {
    subscribers.delete(f)
  }
}
export function rendererRevision() {
  return version
}

export function attachWorkflowRenderer(port: WorkflowPort, { sessionId, squadId }: WorkflowTarget) {
  const old = renderers.get(sessionId)
  if (old && old.view.state !== "unavailable") throw new Error("Workspace already connected")
  const scope = { sessionId, squadId }
  let closed = false
  const pending = new Map<string, (accepted: boolean, reason?: string) => void>()
  let turning = false
  let controlling = false
  let off = () => {}
  function close() {
    if (closed) return
    closed = true
    off()
    for (const finish of pending.values()) finish(false)
    if (
      client.transcript &&
      ["streaming", "awaiting_approval"].includes(client.transcript.status)
    ) {
      useChatStore.getState().setSessionStatus(sessionId, "idle")
    }
    client.squads = Object.create(null)
    client.view = {
      kind: "state",
      ...scope,
      state: "unavailable",
      ticket: "",
      choices: [],
      result: client.view.result,
    }
    emit()
  }
  function send(frame: Command) {
    if (closed || renderers.get(sessionId) !== client) return
    try {
      port.send(frame)
    } catch {
      close()
    }
  }
  function request(make: (requestId: string) => Command) {
    return new Promise<boolean>((resolve) => {
      const requestId = crypto.randomUUID()
      const timeout = setTimeout(close, 120000)
      const command = make(requestId)
      pending.set(requestId, (accepted, reason) => {
        if (command.kind === "control" || command.kind === "stop-chat")
          client.controlReason = accepted ? undefined : (reason ?? "control_failed")
        clearTimeout(timeout)
        pending.delete(requestId)
        resolve(accepted)
      })
      send(command)
    })
  }
  const client: Renderer = {
    squads: Object.create(null),
    async control(runId, action) {
      client.controlReason = undefined
      if (
        closed ||
        controlling ||
        client.view.state !== "ready" ||
        !client.squads[runId]?.allowedActions.includes(action)
      )
        return false
      controlling = true
      try {
        return await request((requestId) => ({
          ...scope,
          kind: "control",
          requestId,
          runId,
          action,
          ticket: client.view.ticket,
        }))
      } finally {
        controlling = false
      }
    },
    async stopChat() {
      client.controlReason = undefined
      if (closed || controlling || client.view.state !== "ready") return false
      if (squadId) {
        const active = Object.values(client.squads).filter((row) =>
          row.allowedActions.includes("stop")
        )
        return active.length === 1 && client.control(active[0].runId, "stop")
      }
      const turnId = client.transcript?.turnId
      if (!turnId) return false
      controlling = true
      try {
        return await request((requestId) => ({
          ...scope,
          kind: "stop-chat",
          requestId,
          turnId,
          ticket: client.view.ticket,
        }))
      } finally {
        controlling = false
      }
    },
    view: { kind: "state", ...scope, state: "connecting", ticket: "", choices: [] },
    select(id) {
      if (client.view.state === "available") {
        client.view = { ...client.view, state: "connecting", selected: id }
        emit()
        send({ ...scope, kind: "select", ticket: client.view.ticket, id })
      }
    },
    review(action) {
      if (client.view.next === action)
        send({ ...scope, kind: "review", ticket: client.view.ticket, action })
    },
    permit(id, approved) {
      if (client.view.state === "ready" && client.view.permission?.id === id)
        send({ ...scope, kind: "permit", ticket: client.view.ticket, id, approved })
    },
    decide(reviewId, approved) {
      if (client.view.review?.reviewId === reviewId)
        send({ ...scope, kind: "decision", ticket: client.view.ticket, reviewId, approved })
    },
    async turn(content) {
      if (
        closed ||
        turning ||
        client.view.state !== "ready" ||
        client.view.review ||
        client.view.permission ||
        !content.trim() ||
        content.length > 65536
      )
        return false
      turning = true
      try {
        return await request((requestId) => ({
          ...scope,
          kind: "turn",
          ticket: client.view.ticket,
          requestId,
          text: content,
        }))
      } finally {
        turning = false
      }
    },
  }
  function hasCard(runId: string) {
    return client.transcript?.messages.some(
      (m) =>
        m.role === "assistant" &&
        m.parts.some(
          (part: unknown) =>
            isSquadRunPart(part) && part.squadId === squadId && part.runId === runId
        )
    )
  }
  renderers.set(sessionId, client)
  off = port.listen((raw) => {
    if (closed) return
    const greeting = z.strictObject({ ...target, kind: z.literal("hello") }).safeParse(raw)
    if (
      greeting.success &&
      greeting.data.sessionId === sessionId &&
      greeting.data.squadId === squadId
    ) {
      send({ ...scope, kind: "listen" })
      return
    }
    const packet = packetSchema.safeParse(raw)
    if (!packet.success) return
    const value = packet.data
    if (value.sessionId !== sessionId || value.squadId !== squadId) return
    if (value.kind === "accepted") {
      pending.get(value.requestId)?.(value.accepted, value.reason)
      return
    }
    if (value.kind === "transcript") {
      if (client.view.state !== "ready") return
      const previous = client.transcript
      if (value.seq <= (previous?.seq ?? 0)) return
      if (value.seq !== (previous?.seq ?? 0) + 1 || value.from > (previous?.messages.length ?? 0))
        return close()
      const { from, messages: delta, ...frame } = value
      const messages = [
        ...(previous?.messages.slice(0, from) ?? []),
        ...(delta as unknown as UIMessage[]),
      ]
      client.transcript = { ...frame, messages }
      const store = useChatStore.getState()
      if (delta.length || from !== previous?.messages.length) {
        store.setSessionMessages(sessionId, messages)
        store.syncToolTimestamps(sessionId, messages)
        for (const id of Object.keys(client.squads)) {
          if (!hasCard(id)) delete client.squads[id]
        }
      }
      if (value.errorMessage !== previous?.errorMessage)
        store.setSessionError(sessionId, value.errorMessage)
      if (value.status !== previous?.status || value.errorMessage !== previous?.errorMessage)
        store.setSessionStatus(sessionId, value.status, { startedAt: value.startedAt })
      emit()
      return
    }
    if (value.kind === "squad") {
      if (client.view.state !== "ready" || !hasCard(value.runId)) return
      client.squads[value.runId] = value
      emit()
      return
    }
    client.view = value
    emit()
    if (value.state === "unavailable") close()
  }, close)
  send({ ...scope, kind: "listen" })
  emit()
  return client
}

/** Adapt one inherited IPC pipe. A shared command socket is not a valid peer. */
export interface WorkflowIpcPeer {
  connected: boolean
  send?: (frame: object) => unknown
  on(event: "message" | "disconnect", handler: (frame: unknown) => void): unknown
  off(event: "message" | "disconnect", handler: (frame: unknown) => void): unknown
}
export function workflowIpcPort(peer: WorkflowIpcPeer): WorkflowPort {
  return {
    send(frame) {
      if (!peer.connected || !peer.send) throw new Error("Disconnected workspace port")
      peer.send(frame)
    },
    listen(receive, disconnect) {
      if (!peer.connected) throw new Error("Disconnected workspace port")
      peer.on("message", receive)
      peer.on("disconnect", disconnect)
      return () => {
        peer.off("message", receive)
        peer.off("disconnect", disconnect)
      }
    },
  }
}

/** Only Node renderer processes forked by the local shell opt into inherited IPC.
 * Plain web, paired Hosts and standalone desktop sessions have no such pipe. */
export function attachInheritedWorkflowRenderer(target: WorkflowTarget) {
  if (
    typeof process === "undefined" ||
    !process.send ||
    !process.connected ||
    process.env.COGNIA_WORKFLOW_SESSION !== target.sessionId ||
    (process.env.COGNIA_WORKFLOW_SQUAD || undefined) !== target.squadId ||
    workflowRenderer(target.sessionId)
  )
    return
  attachWorkflowRenderer(workflowIpcPort(process), target)
}
