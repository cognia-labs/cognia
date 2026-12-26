import { createInterface } from "node:readline"
import { createHash } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { hasNoLeakingPiiDeep } from "@cognia/redact"
import type { WorkflowPort, WorkflowTarget } from "@/lib/task-workspace/workflow-channel"
import type { OutputSink } from "./output"

const id = z.string().regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/)
const text = z.string().trim().min(1).max(65536)
export const squadSpec = z
  .strictObject({
    name: text,
    objective: text,
    members: z
      .array(z.strictObject({ name: text, task: text, instructions: text }))
      .min(1)
      .max(16),
  })
  .refine((spec) => hasNoLeakingPiiDeep(spec), "Squad description cannot be sent")
export const desktopBinding = z.discriminatedUnion("squad", [
  z.strictObject({ kind: z.literal("bind"), sessionId: id, squad: z.literal(false) }),
  z.strictObject({
    kind: z.literal("bind"),
    sessionId: id,
    squad: z.literal(true),
    squadId: id,
    team: squadSpec,
  }),
])
const targetSchema = z.strictObject({ sessionId: id, squadId: id.optional() })

/** A paired renderer and its private Host have separate local databases. Only
 * translate the authorized target and native Squad card, never user content. */
export function mapDesktopFrame(frame: object, from: WorkflowTarget, to: WorkflowTarget) {
  const data = frame as Record<string, unknown>
  if (
    !from.sessionId ||
    data.sessionId !== from.sessionId ||
    data.squadId !== from.squadId ||
    !!from.squadId !== !!to.squadId
  )
    throw new Error("Unexpected workflow desktop target")
  const translated = { ...data, sessionId: to.sessionId, squadId: to.squadId }
  if (data.kind === "transcript" && from.squadId && Array.isArray(data.messages)) {
    return {
      ...translated,
      messages: data.messages.map((m) => ({
        ...m,
        parts: m.parts.map((part: Record<string, unknown>) => {
          if (part.type !== "squad-run") return part
          if (part.squadId !== from.squadId) throw new Error("Unbound Squad")
          return { ...part, squadId: to.squadId }
        }),
      })),
    }
  }
  return translated
}

export async function openDesktopPipe(home: string, plugin: string, out: OutputSink) {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const lines = input[Symbol.asyncIterator]()
  const first = await lines.next()
  if (first.done || first.value.length > 262144) throw new Error("Missing desktop binding")
  const binding = desktopBinding.parse(JSON.parse(first.value))
  const shell = {
    sessionId: binding.sessionId,
    squadId: binding.squad ? binding.squadId : undefined,
  }
  const digest = createHash("sha256")
    .update(JSON.stringify([plugin, shell]))
    .digest("hex")
  const directory = path.join(home, "workflow-chat", "desktop-" + digest)
  const file = path.join(directory, "binding.json")
  const prior = await readFile(file, "utf8").then(
    (v) => targetSchema.parse(JSON.parse(v)),
    (e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e
      return undefined
    }
  )
  let end!: (code: number) => void
  /** The exit code once the desktop has gone: 0 when it closed the pipe, 1 when it broke the protocol. */
  const done = new Promise<number>((resolve) => {
    end = resolve
  })
  return {
    directory,
    prior,
    spec: binding.squad ? binding.team : undefined,
    done,
    close() {
      input.close()
      end(0)
    },
    async connect(host: WorkflowTarget): Promise<WorkflowPort> {
      if (
        !!shell.squadId !== !!host.squadId ||
        (prior && (prior.sessionId !== host.sessionId || prior.squadId !== host.squadId))
      )
        throw new Error("Desktop session mismatch")
      if (!prior) await writeFile(file, JSON.stringify(host), { flag: "wx", mode: 0o600 })
      return {
        send(frame) {
          out.json(mapDesktopFrame(frame, host, shell))
        },
        listen(receive, disconnected) {
          let closed = false
          async function pump() {
            while (!closed) {
              const line = await lines.next()
              if (line.done || closed) return
              if (line.value.length > 400000) throw new Error("Oversize desktop frame")
              receive(mapDesktopFrame(JSON.parse(line.value), shell, host))
            }
          }
          void pump()
            .then(
              () => 0,
              () => {
                out.error("Rejected invalid desktop frame")
                return 1
              }
            )
            .then((code) => {
              // First: `disconnected` may detach, which ends the pipe as closed.
              end(code)
              if (!closed) disconnected()
            })
          return () => {
            closed = true
            input.close()
            end(0)
          }
        },
      }
    },
  }
}
