import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, lstat, realpath, rm } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { hasNoLeakingPii } from "@cognia/redact"
import { bindPreviewTools } from "@/lib/terminal/preview-tools"
import type { PermissionResponder } from "../../agent/permission-gate"
import type { ResolvedConfig } from "../../config/schema"
import { createCliTranslator } from "../i18n"
import { supportsPreviewAutomation } from "./terminal-browser-compat"
import { probeCompanionBinary } from "./companion-tools"
import {
  openPreview,
  preparePreview,
  runPreviewBrowser,
  validatePreviewBinding,
  previewSetupReady,
  type PreviewResult,
} from "./preview-controller"

interface Host {
  sessionId: string
  config: ResolvedConfig
  result: PreviewResult
  approve: PermissionResponder
  invalidate: () => void
}

interface Deps {
  id?: string
  ready?: () => Promise<boolean>
  validate?: typeof validatePreviewBinding
  run?: typeof runPreviewBrowser
  open?: typeof openPreview
}

// terminal-browser 0.19 reconnects agent-browser on each action. The @eN
// handles inside that process do not survive the next CLI invocation.
const snapshotResult = z.object({
  success: z.literal(true),
  data: z.object({
    snapshot: z.string().max(32000),
    refs: z
      .record(z.string(), z.object({ role: z.string(), name: z.string().optional() }))
      .nullish(),
  }),
})
type ElementTarget = { role: string; name: string }

function readSnapshot(raw: string) {
  const { data } = snapshotResult.parse(JSON.parse(raw))
  const refs = new Map<string, ElementTarget>()
  const unique = new Map<string, string | null>()
  for (const [id, { role, name }] of Object.entries(data.refs ?? {})) {
    if (
      !name ||
      name.length > 512 ||
      /^-|[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name) ||
      !name.trim() ||
      !/^[a-z][a-z0-9-]*$/i.test(role)
    )
      continue
    const key = role.toLowerCase() + ":" + name.trim().replace(/\s+/g, " ")
    const previous = unique.get(key)
    if (previous !== undefined) {
      if (previous) refs.delete(previous)
      unique.set(key, null)
    } else {
      const ref = "@" + id
      unique.set(key, ref)
      if (/^e[1-9]\d{0,8}$/.test(id)) refs.set(ref, { role, name })
    }
  }
  return { text: data.snapshot, refs }
}

async function automationReady() {
  const binary = await probeCompanionBinary("terminal-browser")
  return !!(
    binary?.path &&
    supportsPreviewAutomation(binary.version) &&
    (await previewSetupReady(binary.path))
  )
}

async function screenshotDir(cwd: string) {
  const cache = path.join(cwd, ".cache")
  await mkdir(cache, { recursive: true, mode: 0o700 })
  if ((await realpath(cache)) !== cache) throw new Error("Invalid preview cache")
  const dir = await mkdtemp(path.join(cache, "preview-"))
  if ((await realpath(dir)) !== dir) throw new Error("Invalid preview directory")
  return dir
}

/** One opt-in preview in a local TUI session. The terminal module dispatches
 * both built-in and broker calls here with the host's foreground turn signal. */
export function registerAgentPreview(
  { sessionId, config, result, approve, invalidate }: Host,
  deps: Deps = {}
) {
  const {
    id = randomUUID(),
    ready = automationReady,
    validate = validatePreviewBinding,
    run = runPreviewBrowser,
    open = openPreview,
  } = deps
  const t = createCliTranslator(config.locale, "cliUiExtensions")
  const lifetime = new AbortController()
  let busy = false
  let current = result
  let refs = new Map<string, ElementTarget>()
  const refused = { ok: false, reason: "Preview request unavailable or denied" }
  const close = () => {
    lifetime.abort()
    refs.clear()
    unbind()
  }
  const revoke = () => {
    if (!lifetime.signal.aborted) {
      close()
      invalidate()
    }
    return refused
  }
  const unbind = bindPreviewTools(sessionId, id, async (request, call) => {
    if (
      busy ||
      lifetime.signal.aborted ||
      !current.binding ||
      process.env.COGNIA_DISABLE_PREVIEW_AGENT === "1" ||
      process.env.COGNIA_DISABLE_PREVIEW === "1"
    )
      return refused
    busy = true
    const signal = AbortSignal.any([lifetime.signal, call.signal])
    const { binding, cwd } = current
    const prefix = ["action", "--target", binding.targetId]
    const confirm = async (effect: string, input: Record<string, unknown>) => {
      signal.throwIfAborted()
      const decision = await approve(
        {
          type: "permission_request",
          sessionId,
          requestId: randomUUID(),
          toolUseID: call.toolUseId,
          toolName: request.kind === "open" ? "terminal_browser_open" : "terminal_browser_action",
          input: { effect, ...input },
          description: effect,
          requiresHumanApproval: true,
          requiresPerCallApproval: true,
          suppressAlwaysAllowRule: true,
          defaultToNo: true,
        },
        signal
      )
      signal.throwIfAborted()
      return decision.decision === "allow"
    }
    let dir: string | undefined
    let touched = false
    try {
      const { sandboxSessionRuntime: runtime } = await import("@/lib/sandbox/session-runtime")
      const placement = call.sandboxRuntimeRef ?? runtime.activeRefForSession(sessionId)
      const allowed = async (url: string) => {
        const active = runtime.activeRefForSession(sessionId)
        if (!placement) return !active && !config.sandbox?.enabled
        if (active !== placement) return false
        const root = runtime.localPreviewRoot(
          sessionId,
          placement,
          new URL(url).hostname || undefined
        )
        return !!root && (await realpath(root)) === cwd
      }
      const live = async () =>
        !signal.aborted &&
        (await realpath(config.cwd)) === cwd &&
        (await ready()) &&
        (await validate(binding, signal)) &&
        (await allowed(binding.url)) &&
        !signal.aborted
      if (!(await allowed(binding.url)) || !(await live())) return revoke()
      if (request.kind === "open") {
        const plan = await preparePreview(request.target, config)
        if (
          plan.cwd !== cwd ||
          !(await allowed(plan.url)) ||
          !(await confirm(t("openTarget"), { destination: plan.target }))
        )
          return refused
        if (!(await live()) || !(await allowed(plan.url))) return revoke()
        refs.clear()
        current = await open(plan, signal, { bind: true })
        if (
          !current.binding ||
          current.binding.url !== plan.url ||
          !(await validate(current.binding, signal))
        )
          return revoke()
        return { ok: true, previewId: id }
      }
      const { action, ref, value } = request
      const element = ref ? refs.get(ref) : undefined
      if (ref && !element) return refused
      if (
        !(await confirm(
          t(action, {
            element: JSON.stringify(element?.name ?? ""),
            value: JSON.stringify(value ?? ""),
          }),
          {
            page: current.target,
            action,
            ...(ref ? { ref, ...element } : {}),
            ...(value ? { value } : {}),
          }
        ))
      )
        return refused
      if (!(await live())) return revoke()
      const args: string[] = [action]
      if (action === "snapshot") args.push("--json")
      if (action !== "screenshot") refs.clear()
      if (ref && element) {
        // Recheck locally after consent. Only the reviewed, unambiguous
        // accessible target may be used. Never retry with an active tab or CSS.
        touched = true
        const latest = readSnapshot(await run([...prefix, "--", "snapshot", "--json"], signal))
        if (!(await live())) return revoke()
        const found = latest.refs.get(ref)
        if (found?.role !== element.role || found.name !== element.name) return refused
        args.unshift("find", "role", element.role)
        if (value) args.push(value)
        args.push("--name", element.name, "--exact")
      }
      if (action === "screenshot") {
        if (placement) runtime.assertWritablePath(placement, path.join(cwd, ".cache"))
        dir = await screenshotDir(cwd)
        args.push(path.join(dir, "preview.png"))
      }
      signal.throwIfAborted()
      touched = true
      const output = await run([...prefix, "--", ...args], signal)
      if (!(await live())) return revoke()
      if (action === "snapshot") {
        const snapshot = readSnapshot(output)
        const { text } = snapshot
        if (!text.trim() || !hasNoLeakingPii(text)) return refused
        if (
          !(await confirm(t("share", { length: text.length }), {
            page: current.target,
            action: "shareSnapshot",
          }))
        )
          return refused
        if (!(await live())) return revoke()
        refs = snapshot.refs
        return { ok: true, text }
      }
      if (dir) {
        const file = path.join(dir, "preview.png")
        if ((await realpath(file)) !== file || !(await lstat(file)).isFile() || signal.aborted)
          return refused
        dir = undefined
        return { ok: true, file: path.relative(cwd, file) }
      }
      return { ok: true }
    } catch {
      return signal.aborted || touched ? revoke() : refused
    } finally {
      if (dir && (await realpath(dir).catch(() => null)) === dir)
        await rm(dir, { recursive: true, force: true }).catch(() => undefined)
      // Release only our own target, even if the foreground call was cancelled.
      if (touched && (await ready().catch(() => false)))
        await run([...prefix, "done"]).catch(() => undefined)
      if (signal.aborted) revoke()
      busy = false
    }
  })
  return close
}
