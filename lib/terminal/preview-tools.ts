import { z } from "zod"
import type { ModuleToolEntry, ToolCallContext } from "@/lib/modules/manifest-types"

const open = z.strictObject({
  path: z.string().min(1).max(4096).optional(),
  url: z
    .string()
    .regex(/^https?:\/\//i)
    .max(4096)
    .optional(),
})
const action = z.strictObject({
  previewId: z.string().min(1),
  action: z.enum(["snapshot", "screenshot", "click", "fill"]),
  ref: z
    .string()
    .regex(/^@e[1-9]\d{0,8}$/)
    .optional(),
  value: z.string().min(1).max(2000).optional(),
})

export type PreviewRequest =
  { kind: "open"; target: string } | ({ kind: "action" } & z.infer<typeof action>)
type Execute = (
  request: PreviewRequest,
  call: ToolCallContext & { signal: AbortSignal }
) => Promise<unknown>
const sessions = new Map<string, { id: string; execute: Execute }>()

/** Only an interactive host with a positively identified preview can offer these tools. */
export function bindPreviewTools(sessionId: string, id: string, execute: Execute) {
  const binding = { id, execute }
  sessions.set(sessionId, binding)
  return () => {
    if (sessions.get(sessionId) === binding) sessions.delete(sessionId)
  }
}

export function previewToolEntries(sessionId: string): ModuleToolEntry[] {
  const binding = sessions.get(sessionId)
  if (!binding) return []
  return [
    {
      name: "terminal_browser_open",
      description:
        "Request a new visible preview. Provide exactly one workspace path or HTTP(S) URL. Requires human confirmation and replaces the active preview.",
      jsonSchema: z.toJSONSchema(open),
      timeoutMs: 0,
    },
    {
      name: "terminal_browser_action",
      description: `Request one confirmed operation on previewId ${binding.id}. Snapshot text needs separate consent. Screenshots stay local. Use ref from the latest snapshot for click or fill, and value only for fill.`,
      jsonSchema: z.toJSONSchema(action),
      timeoutMs: 0,
    },
  ]
}

export function isPreviewTool(name: string) {
  return name === "terminal_browser_open" || name === "terminal_browser_action"
}

export async function runPreviewTool(
  name: string,
  args: Record<string, unknown>,
  call: ToolCallContext
) {
  const binding = sessions.get(call.sessionId)
  if (!binding || !call.turnId || !call.signal || call.signal.aborted)
    return { ok: false, reason: "No interactive preview for this turn" }
  const invalid = { ok: false, reason: "Invalid or stale preview request" }
  const live = { ...call, signal: call.signal }
  const execute = async (request: PreviewRequest) => {
    const result = await binding.execute(request, live)
    return call.signal?.aborted || sessions.get(call.sessionId) !== binding ? invalid : result
  }
  if (name === "terminal_browser_open") {
    const parsed = open.safeParse(args)
    if (!parsed.success) return invalid
    const { path, url } = parsed.data
    if (!!path === !!url || (path && /^[a-z][a-z0-9+.-]*:/i.test(path))) return invalid
    return execute({ kind: "open", target: (path ?? url)! })
  }
  if (name !== "terminal_browser_action") return invalid
  const parsed = action.safeParse(args)
  if (!parsed.success) return invalid
  const data = parsed.data
  if (
    data.previewId !== binding.id ||
    (data.action === "click" || data.action === "fill") !== !!data.ref ||
    (data.action === "fill") !== !!data.value ||
    (data.value && (/^-/u.test(data.value) || /[\p{Cc}\p{Cf}]/u.test(data.value)))
  )
    return invalid
  return execute({ kind: "action", ...data })
}
