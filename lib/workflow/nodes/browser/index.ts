/**
 * Agent-browser action nodes (ADR-0055 / 0072 / 0085): `action.browser.{open,
 * snapshot,readPage,act,fillForm,waitFor,screenshot,diagnostics,replayFlow}`.
 *
 * Until these existed the only web reach a graph had was `io.http` (no page,
 * no JS) and `io.webClone` (a snapshot on disk). The agent's browser tools
 * belong to the agent, so driving a page cost an LLM turn per action.
 *
 * The engine comes from `./engine`, which owns a run-scoped session rather
 * than borrowing whichever engine a React pane happened to bind. See that
 * module for why.
 *
 * Five ops with a real seam are deliberately absent:
 *
 *  - `evaluate`. Arbitrary JS against a `public` page, in a run with nobody
 *    watching, is the `computer-use` surface with its gate removed. The
 *    plugin's gate is a model plus a human reading the transcript, and a DAG
 *    has neither.
 *  - `createPage`, `drag`, `handleDialog`, `setFiles`, `downloads`. All five
 *    throw on the embedded engine (`EMBEDDED_UNSUPPORTED_FEATURES`), and the
 *    remote backend is off by default, so a node for them would work on one
 *    backend out of two. That is how dormant features ship.
 */

import type { BrowserEngine, BrowserMutationResult } from "@/lib/browser/agent-engine"
import { BrowserActionError, requireBrowserAction } from "@/lib/browser/action-outcome"
import { withRequestAbort } from "@/lib/network/request-abort"
import { base64ToBytes } from "@/lib/utils/base64"
import type { StepExecutionContext } from "@cognia/plugin-contract/types/workflow/visual"
import { requireStepKey } from "@/lib/workflow/credentials/step-key"
import { registerNodeExecutor } from "../registry"
import { nonRetryable } from "../shared/executor-support"
import { assertBrowserUrlAllowed, resolveRunBrowserEngine } from "./engine"

/** A page's accessibility tree is unbounded. A step output is not. */
const SNAPSHOT_DEFAULT_MAX_NODES = 200
const SNAPSHOT_CEILING_MAX_NODES = 2000
const DIAGNOSTIC_DEFAULT_LIMIT = 50

const ACT_ACTIONS = [
  "click",
  "double_click",
  "type",
  "fill",
  "select",
  "hover",
  "focus",
  "key",
  "scroll",
] as const
type ActAction = (typeof ACT_ACTIONS)[number]

function params(ctx: StepExecutionContext): Record<string, unknown> {
  return ctx.params as Record<string, unknown>
}

function str(p: Record<string, unknown>, key: string): string | undefined {
  const v = p[key]
  if (typeof v !== "string") return undefined
  const t = v.trim()
  return t.length > 0 ? t : undefined
}

function int(p: Record<string, unknown>, key: string): number | undefined {
  const v = p[key]
  return typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : undefined
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

/**
 * The engine for a step that operates on the page a previous step opened.
 *
 * It asks the engine where it is and re-checks the authorization, because a
 * page can navigate itself. Without this, one authorized `open` would license
 * every later action on whatever the page became.
 */
async function engineOnCurrentPage(
  ctx: StepExecutionContext,
  kind: string
): Promise<{ engine: BrowserEngine; url: string; title: string }> {
  const seed = str(params(ctx), "url")
  const resolved = await resolveRunBrowserEngine(ctx, seed ?? "http://localhost", kind)
  const page = await resolved.engine.getPage()
  assertBrowserUrlAllowed(page.url, kind, ctx.projectId)
  return { engine: resolved.engine, url: page.url, title: page.title }
}

/**
 * Give the page something to do, unless the step was stopped before.
 *
 * What the page did not take, or has yet to confirm, fails the step: the node's
 * onError and its error edge are where the author says how to go on.
 */
async function send<T extends BrowserMutationResult | void>(
  ctx: StepExecutionContext,
  what: string,
  operation: () => Promise<T>
): Promise<T> {
  ctx.signal.throwIfAborted()
  const result = await operation()
  requireBrowserAction(result, what)
  return result
}

registerNodeExecutor({
  kind: "action.browser.open",
  typeVersion: 1,
  execute: async (ctx: StepExecutionContext) => {
    const url = str(params(ctx), "url")
    if (!url) throw nonRetryable("action.browser.open requires 'url'")
    const { engine, backend, tier } = await resolveRunBrowserEngine(ctx, url, "action.browser.open")

    await send(ctx, "action.browser.open", () => engine.navigate(url))
    const timeoutMs = int(params(ctx), "timeoutMs")
    const loaded = await withRequestAbort(ctx.signal, () =>
      engine.waitForLoad(timeoutMs ? { timeoutMs } : undefined)
    )
    // Opening a page again does no harm, so this one may be retried.
    if (!loaded.ok)
      throw new Error(`action.browser.open: ${url} did not finish loading within the timeout`)

    // Re-checked on the LANDED url, not the requested one. A redirect off the
    // granted domain fails the step rather than licensing whatever it reached.
    const page = await engine.getPage()
    assertBrowserUrlAllowed(page.url, "action.browser.open", ctx.projectId)

    return {
      output: {
        url: page.url,
        title: page.title,
        requestedUrl: url,
        redirected: page.url !== url,
        backend,
        tier,
      },
    }
  },
})

registerNodeExecutor({
  kind: "action.browser.snapshot",
  typeVersion: 1,
  execute: async (ctx: StepExecutionContext) => {
    const p = params(ctx)
    const { engine, url, title } = await engineOnCurrentPage(ctx, "action.browser.snapshot")
    const maxNodes = clamp(
      int(p, "maxNodes") ?? SNAPSHOT_DEFAULT_MAX_NODES,
      1,
      SNAPSHOT_CEILING_MAX_NODES
    )
    const snapshot = await engine.snapshot({
      includeText: p.includeText === true,
    })
    const nodes = snapshot.nodes.slice(0, maxNodes)
    return {
      output: {
        url,
        title,
        generation: snapshot.generation,
        nodes,
        nodeCount: nodes.length,
        totalNodeCount: snapshot.nodes.length,
        truncated: snapshot.truncated === true || snapshot.nodes.length > nodes.length,
      },
    }
  },
})

registerNodeExecutor({
  kind: "action.browser.readPage",
  typeVersion: 1,
  execute: async (ctx: StepExecutionContext) => {
    const p = params(ctx)
    const { engine, url, title } = await engineOnCurrentPage(ctx, "action.browser.readPage")
    const maxNodes = clamp(
      int(p, "maxNodes") ?? SNAPSHOT_DEFAULT_MAX_NODES,
      1,
      SNAPSHOT_CEILING_MAX_NODES
    )
    const snapshot = await engine.snapshot({ includeText: true })
    const nodes = snapshot.nodes.slice(0, maxNodes)
    // A snapshot node has no `text` field. `includeText` surfaces salient
    // non-interactive content as extra nodes, whose readable content is their
    // accessible `name` plus a form control's `value`.
    const text = nodes
      .map((node) => [node.name, node.value].filter(Boolean).join(": "))
      .filter((line) => line.trim().length > 0)
      .join("\n")
    return {
      output: {
        url,
        title,
        text,
        byteLength: new TextEncoder().encode(text).length,
        nodeCount: nodes.length,
        truncated: snapshot.truncated === true || snapshot.nodes.length > nodes.length,
      },
    }
  },
})

registerNodeExecutor({
  kind: "action.browser.act",
  typeVersion: 1,
  // A retry re-clicks. Half of these actions are not idempotent on a real page.
  retryable: false,
  execute: async (ctx: StepExecutionContext) => {
    const p = params(ctx)
    const action = str(p, "action") as ActAction | undefined
    if (!action || !(ACT_ACTIONS as readonly string[]).includes(action)) {
      throw nonRetryable(`action.browser.act: 'action' must be one of ${ACT_ACTIONS.join(", ")}`)
    }
    const { engine, url } = await engineOnCurrentPage(ctx, "action.browser.act")
    const ref = str(p, "ref")
    const value = typeof p.value === "string" ? p.value : undefined

    const perform = (): Promise<BrowserMutationResult | void> => {
      if (action === "key") {
        const key = value ?? str(p, "key")
        if (!key) throw nonRetryable("action.browser.act: a key action requires 'value'")
        return engine.pressKey(key, ref)
      }
      if (action === "scroll") {
        return engine.scroll({
          reference: ref,
          direction: str(p, "direction") as "up" | "down" | "left" | "right" | "top" | "bottom",
          amount: int(p, "amount"),
        })
      }
      if (!ref) throw nonRetryable(`action.browser.act: '${action}' requires 'ref'`)
      const writes = action === "fill" || action === "type"
      // An engine takes a missing text for an empty one, and clears the field.
      if (value === undefined && (writes || action === "select"))
        throw nonRetryable(`action.browser.act: '${action}' requires 'value'`)
      // Both the overlay (`overlay.injected.js`) and the Chromium runtime read
      // `args.text` for `fill`/`type` and `args.value` for `select`.
      return engine.act(
        ref,
        action,
        value === undefined ? {} : writes ? { text: value } : { value }
      )
    }
    const result = await send(ctx, `action.browser.act: ${action}`, perform)

    return {
      output: { url, action, ref, ok: true, error: null, generation: result?.generation },
    }
  },
})

registerNodeExecutor({
  kind: "action.browser.fillForm",
  typeVersion: 1,
  retryable: false,
  execute: async (ctx: StepExecutionContext) => {
    const p = params(ctx)
    // Every field is read before the first is typed, so that a mistake in a
    // later one leaves the form as it was.
    const fields = (Array.isArray(p.fields) ? (p.fields as unknown[]) : []).map(formField)
    if (fields.length === 0) throw nonRetryable("action.browser.fillForm requires 'fields'")
    const { engine, url } = await engineOnCurrentPage(ctx, "action.browser.fillForm")

    const completed: string[] = []
    for (const [index, field] of fields.entries()) {
      const { ref } = field
      try {
        // The page may have moved since the last field, so the key is checked
        // against where it is now.
        const args =
          "slot" in field
            ? {
                text: await requireStepKey(ctx, field.slot, (await engine.getPage()).url),
                humanProvidedSecret: true,
              }
            : { text: field.text }
        await send(ctx, `action.browser.fillForm: field ${index + 1} (${ref})`, () =>
          engine.act(ref, "fill", args)
        )
      } catch (error) {
        // Fields are filled in order and stay filled: say how far it got.
        ctx.log("warn", `Filled ${completed.length} of ${fields.length} fields.`, {
          completed,
          failedIndex: index,
          failedRef: ref,
        })
        throw error
      }
      completed.push(ref)
    }

    return {
      output: { url, completed, completedCount: completed.length, failedIndex: null, ok: true },
    }
  },
})

type FormField = { ref: string } & ({ text: string } | { slot: string })

function formField(raw: unknown, index: number): FormField {
  const field = (raw ?? {}) as { ref?: unknown; value?: unknown; credentialRef?: unknown }
  const ref = typeof field.ref === "string" ? field.ref.trim() : ""
  if (!ref) throw nonRetryable(`action.browser.fillForm: field ${index + 1} has no 'ref'`)
  // `credentialRef` names a slot of this step.
  if (typeof field.credentialRef === "string" && field.credentialRef)
    return { ref, slot: field.credentialRef }
  // An expression may give a number.
  if (typeof field.value === "string" || typeof field.value === "number")
    return { ref, text: String(field.value) }
  throw nonRetryable(
    `action.browser.fillForm: field ${index + 1} (${ref}) has neither 'value' nor ` +
      `'credentialRef'. An empty 'value' clears a field.`
  )
}

registerNodeExecutor({
  kind: "action.browser.waitFor",
  typeVersion: 1,
  execute: async (ctx: StepExecutionContext) => {
    const p = params(ctx)
    const text = str(p, "text")
    const selector = str(p, "selector")
    const networkIdle = p.networkIdle === true
    const chosen = [text, selector, networkIdle ? "networkIdle" : undefined].filter(Boolean)
    if (chosen.length !== 1) {
      throw nonRetryable(
        "action.browser.waitFor takes exactly one of 'text', 'selector' or 'networkIdle'"
      )
    }

    const { engine, url } = await engineOnCurrentPage(ctx, "action.browser.waitFor")
    const timeoutMs = int(p, "timeoutMs")
    const mode: "appear" | "disappear" = p.mode === "disappear" ? "disappear" : "appear"
    const opts = timeoutMs ? { mode, timeoutMs } : { mode }

    const result = await withRequestAbort(ctx.signal, () =>
      text
        ? engine.waitForText(text, opts)
        : selector
          ? engine.waitForSelector(selector, opts)
          : engine.waitForNetworkIdle(timeoutMs ? { timeoutMs } : undefined)
    )

    const met = result.ok && !result.timedOut
    if (!met && p.failOnTimeout !== false) {
      throw nonRetryable(
        `action.browser.waitFor: the condition was not met within the timeout on ${url}`
      )
    }
    return { output: { url, met, waitedFor: text ?? selector ?? "networkIdle", mode } }
  },
})

registerNodeExecutor({
  kind: "action.browser.screenshot",
  typeVersion: 1,
  execute: async (ctx: StepExecutionContext) => {
    const p = params(ctx)
    const { engine, url, title } = await engineOnCurrentPage(ctx, "action.browser.screenshot")
    const scope =
      p.scope === "fullPage" ? "fullPage" : p.scope === "element" ? "element" : "viewport"
    const ref = str(p, "ref")
    if (scope === "element" && !ref) {
      throw nonRetryable("action.browser.screenshot: an element scope requires 'ref'")
    }
    const shot = await engine.screenshot(ref ? { scope, ref } : { scope })
    return {
      output: {
        url,
        title,
        scope,
        // A rendered page is a large payload and `appendEvent` writes a step
        // output verbatim, so the bytes ride only when the author asks. The
        // size and dimensions are always reported, so a flow can branch on
        // them without carrying the image.
        imageBase64: p.includeImage === true ? shot.bytes : undefined,
        mimeType: "image/png",
        byteLength: base64ToBytes(shot.bytes).length,
        width: shot.width,
        height: shot.height,
      },
    }
  },
})

registerNodeExecutor({
  kind: "action.browser.diagnostics",
  typeVersion: 1,
  execute: async (ctx: StepExecutionContext) => {
    const p = params(ctx)
    const { engine, url } = await engineOnCurrentPage(ctx, "action.browser.diagnostics")
    const limit = clamp(int(p, "limit") ?? DIAGNOSTIC_DEFAULT_LIMIT, 1, 500)
    const wantConsole = p.include !== "network"
    const wantNetwork = p.include !== "console"

    const [fromConsole, fromNetwork] = await Promise.all([
      readEntries(
        wantConsole,
        () => engine.readConsole(),
        limit,
        (entry) => (p.errorsOnly === true ? entry.level === "error" : true)
      ),
      readEntries(wantNetwork, () => engine.readNetwork(), limit),
    ])
    const failures = [fromConsole.error, fromNetwork.error].filter(Boolean)
    if (failures.length === Number(wantConsole) + Number(wantNetwork))
      throw new Error(`action.browser.diagnostics: nothing could be read. ${failures.join("; ")}`)

    return {
      output: {
        url,
        console: fromConsole.entries,
        consoleCount: fromConsole.entries?.length ?? null,
        consoleError: fromConsole.error,
        network: fromNetwork.entries,
        networkCount: fromNetwork.entries?.length ?? null,
        networkError: fromNetwork.error,
      },
    }
  },
})

/** `entries` is null for what was not read, and `error` says when that was not by choice. */
async function readEntries<T>(
  wanted: boolean,
  read: () => Promise<T[]>,
  limit: number,
  keep: (entry: T) => boolean = () => true
): Promise<{ entries: T[] | null; error: string | null }> {
  if (!wanted) return { entries: null, error: null }
  try {
    return { entries: (await read()).filter(keep).slice(-limit), error: null }
  } catch (error) {
    return { entries: null, error: error instanceof Error ? error.message : String(error) }
  }
}

registerNodeExecutor({
  kind: "action.browser.replayFlow",
  typeVersion: 1,
  retryable: false,
  execute: async (ctx: StepExecutionContext) => {
    const p = params(ctx)
    const recordingId = str(p, "recordingId")
    if (!recordingId) throw nonRetryable("action.browser.replayFlow requires 'recordingId'")

    const [{ getRecording }, { replayFlow }] = await Promise.all([
      import("@/lib/db/browser-recordings"),
      import("@/lib/browser/recording/replayer"),
    ])
    const recording = await getRecording(recordingId)
    if (!recording) {
      throw nonRetryable(`action.browser.replayFlow: no recording ${recordingId}`)
    }

    // The base origin AND every navigate step, not just the first. A recording
    // is a script someone saved earlier, and the grants may have narrowed since.
    assertBrowserUrlAllowed(recording.baseUrl, "action.browser.replayFlow", ctx.projectId)
    for (const step of recording.steps) {
      if (step.act === "navigate") {
        assertBrowserUrlAllowed(step.url, "action.browser.replayFlow", ctx.projectId)
      }
    }

    const { engine } = await resolveRunBrowserEngine(
      ctx,
      recording.baseUrl,
      "action.browser.replayFlow",
      { recordedTargets: recording.steps.some((step) => "target" in step && !!step.target) }
    )
    const result = await replayFlow(recording, engine, {
      secretFor: (key, pageUrl) => requireStepKey(ctx, key, pageUrl),
      signal: ctx.signal,
    })
    const last = result.steps.at(-1)
    if (!result.ok && last) {
      const { index, step, state, error } = last
      ctx.log("warn", `Replayed ${index} of ${recording.steps.length} steps.`, {
        failedStepIndex: index,
        act: step.act,
        state,
      })
      throw new BrowserActionError(
        state === "sent" || state === "waiting"
          ? "browser_action_unconfirmed"
          : "browser_action_failed",
        `action.browser.replayFlow: step ${index + 1} of ${recording.steps.length} (${step.act}): ${error}`
      )
    }
    return {
      output: {
        recordingId,
        ok: true,
        stepCount: result.steps.length,
        completedCount: result.steps.length,
        failedStepIndex: null,
        error: null,
      },
    }
  },
})
