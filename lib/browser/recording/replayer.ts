/**
 * Replay a {@link RecordedFlow} against the embedded preview. See ADR-0072.
 *
 * This adds no engine: it drives the existing `BrowserEngine` (ADR-0055) and
 * keeps its discipline — every step resolves its recorded selector to a live
 * snapshot `ref` and acts by ref, because refs are minted per snapshot
 * `generation` and cannot be recorded ahead of time.
 */
import { waitingForAnswer } from "@/lib/browser/action-outcome"
import type { BrowserEngine, BrowserMutationResult } from "@/lib/browser/agent-engine"
import { withRequestAbort } from "@/lib/network/request-abort"
import {
  resolveStepUrl,
  rowLabel,
  secretKey,
  type RecordedFlow,
  type RecordedStep,
  type RecordedTarget,
} from "@/lib/browser/recording/protocol"

/**
 * How far a step got. Only `done` counts as success. `sent` went to the page but
 * what came of it is not known, `waiting` left the page asking a question that
 * nobody has answered, and `stopped` never reached the page.
 */
export type ReplayStepState = "done" | "sent" | "waiting" | "failed" | "stopped"

export interface ReplayStepResult {
  index: number
  step: RecordedStep
  state: ReplayStepState
  ok: boolean
  /** Human-readable reason; null on success. */
  error: string | null
}

export interface ReplayResult {
  ok: boolean
  /** The steps that were reached. Only the last one can be anything but `done`. */
  steps: ReplayStepResult[]
}

export interface ReplayOptions {
  /**
   * Values for the flow's secret fields, keyed by {@link secretKey}. Recording
   * never captures a password, so replaying a login requires these; a missing
   * key fails the step loudly rather than silently typing an empty string into
   * a credential field.
   */
  secrets?: Record<string, string>
  /**
   * Reads a secret field's value just before it is typed, for the page that is
   * open at that moment. Used instead of {@link secrets} by a caller whose
   * secrets belong to one site; it throws to fail the step.
   */
  secretFor?: (key: string, pageUrl: string) => Promise<string>
  /** Progress callback, fired once per step as it settles. */
  onStep?: (result: ReplayStepResult) => void
  /** The pane's Stop button: nothing is sent to the page once it fires. */
  signal?: AbortSignal
  /** How long a `wait_for` assertion may block. */
  waitTimeoutMs?: number
}

/** Settle the document after an action that may or may not have navigated. */
const SETTLE_MS = 3000

class StepError extends Error {
  constructor(
    message: string,
    readonly state: Exclude<ReplayStepState, "done"> = "failed"
  ) {
    super(message)
  }
}

/** One step on its way through the engine. */
class StepRun {
  /** Whether the page has been given anything to do yet. */
  sent = false

  constructor(
    private readonly flow: RecordedFlow,
    private readonly engine: BrowserEngine,
    private readonly opts: ReplayOptions,
    private readonly previous?: RecordedStep
  ) {}

  /** Read from the page, or wait for it. Ends when the replay is stopped. */
  private look<T>(operation: () => Promise<T>): Promise<T> {
    return withRequestAbort(this.opts.signal, operation)
  }

  /** Give the page something to do, unless the replay was stopped before. */
  private async send(
    operation: () => Promise<BrowserMutationResult | void>,
    what: string
  ): Promise<void> {
    const result = await withRequestAbort(this.opts.signal, () => {
      this.sent = true
      return operation()
    })
    const waiting = waitingForAnswer(result)
    if (waiting) throw new StepError(waiting, "waiting")
    if (result && !result.ok) throw new StepError(result.error ?? `${what} failed`)
  }

  private async resolve(target: RecordedTarget): Promise<string> {
    if (!this.engine.resolveRecordedTarget) {
      throw new StepError("Recorded-target resolution is unavailable on this browser engine")
    }
    const ref = await this.look(() =>
      this.engine.resolveRecordedTarget!(target.selector, {
        role: target.role,
        name: target.name,
        row: target.row,
      })
    )
    if (!ref) {
      const called = target.name ? ` called "${target.name}"` : ""
      throw new StepError(
        target.row
          ? `no element${called} was found in the row ${rowLabel(target.row)}`
          : `no element${called} matches ${target.selector}. If several rows have one, record this step again.`
      )
    }
    return ref
  }

  private async act(
    target: RecordedTarget,
    action: string,
    args: Record<string, unknown> = {}
  ): Promise<void> {
    const ref = await this.resolve(target)
    await this.send(() => this.engine.act(ref, action, args), action)
  }

  private secretValue(target: RecordedTarget): Promise<string> {
    const { secrets, secretFor } = this.opts
    const key = secretKey(target)
    return this.look(async () => {
      if (secretFor) return secretFor(key, (await this.engine.getPage()).url)
      const value = secrets?.[key]
      if (value == null) {
        throw new StepError(`missing secret "${key}" — provide it before replaying this flow`)
      }
      return value
    })
  }

  /**
   * The action may have navigated: wait, so the next step resolves its element
   * against the document this one produced and not the old one.
   */
  private async settle(): Promise<void> {
    const result = await this.look(() => this.engine.waitForLoad({ timeoutMs: SETTLE_MS }))
    if (!result.ok)
      throw new StepError(
        "Action sent, but the page did not settle. Check the page before retrying.",
        "sent"
      )
  }

  async run(step: RecordedStep): Promise<void> {
    const { engine } = this
    switch (step.act) {
      case "navigate": {
        const url = resolveStepUrl(this.flow, step.url)
        // The action before often already took us there. Confirm it without
        // reloading the page and losing the result of that action.
        const afterAction = this.previous && ROUTING_ACTS.includes(this.previous.act)
        if (!afterAction || (await this.look(() => engine.getPage()))?.url !== url)
          await this.send(() => engine.navigate(url), "navigation")
        const arrived = await this.look(() => engine.waitForLoad({ targetUrl: url }))
        if (!arrived.ok) throw new StepError(`navigation did not reach ${url}`)
        return
      }
      case "click":
      case "double_click":
        await this.act(
          step.target,
          step.act,
          step.modifiers?.length ? { modifiers: step.modifiers } : {}
        )
        return this.settle()
      case "hover":
        return this.act(step.target, "hover")
      case "scroll": {
        const { direction, amount } = step
        if (step.target) return this.act(step.target, "scroll_by", { direction, amount })
        return this.send(() => engine.scroll({ direction, amount }), `scroll ${direction}`)
      }
      case "fill": {
        const value = step.secret ? await this.secretValue(step.target) : step.value
        // `fill` takes `text`, not `value`: that is what the overlay reads
        // (`performAct` in overlay.injected.js) and what the canonical tool
        // contract sends (`browser_fill_form` → `{ text }`). The overlay coerces a
        // missing `text` to "" and still returns ok, so getting this name wrong is
        // a silent no-op, not an error. The arg names are per action, not uniform.
        // A secret the human supplied for this replay is marked as such: the
        // engines refuse agent-typed values into secret fields (ADR-0201).
        return this.act(
          step.target,
          "fill",
          step.secret ? { text: value, humanProvidedSecret: true } : { text: value }
        )
      }
      case "select":
        // `select` genuinely reads `args.value` — see the note on `fill` above.
        return this.act(step.target, "select", { value: step.value })
      case "press_key": {
        const ref = step.target ? await this.resolve(step.target) : undefined
        await this.send(() => engine.pressKey(step.key, ref), `press ${step.key}`)
        return this.settle()
      }
      case "wait_for": {
        const res = await this.look(() =>
          engine.waitForText(step.text, { timeoutMs: this.opts.waitTimeoutMs ?? 5000 })
        )
        if (!res.ok) throw new StepError(`timed out waiting for "${step.text}"`)
      }
    }
  }

  /** What became of a step whose {@link run} ended with `error`. */
  outcome(error: unknown): Pick<ReplayStepResult, "state" | "error"> {
    if (error instanceof StepError) return { state: error.state, error: error.message }
    if (!this.opts.signal?.aborted)
      return { state: "failed", error: error instanceof Error ? error.message : String(error) }
    return this.sent
      ? {
          state: "sent",
          error: "Action sent, but the replay was stopped before its result was known.",
        }
      : { state: "stopped", error: "replay stopped" }
  }
}

/** Steps after which the page may already be where the next `navigate` leads. */
const ROUTING_ACTS: ReadonlyArray<RecordedStep["act"]> = [
  "click",
  "double_click",
  "fill",
  "press_key",
  "select",
]

/**
 * Run every step in order, stopping at the first one that is not done — a flow
 * is a sequence, so continuing past a broken step would report cascading
 * failures that all trace back to the first one.
 */
export async function replayFlow(
  flow: RecordedFlow,
  engine: BrowserEngine,
  opts: ReplayOptions = {}
): Promise<ReplayResult> {
  const steps: ReplayStepResult[] = []
  for (const [index, step] of flow.steps.entries()) {
    const run = new StepRun(flow, engine, opts, flow.steps[index - 1])
    let result: ReplayStepResult
    try {
      if (opts.signal?.aborted) throw opts.signal.reason
      await run.run(step)
      result = { index, step, state: "done", ok: true, error: null }
    } catch (error) {
      result = { index, step, ok: false, ...run.outcome(error) }
    }
    steps.push(result)
    opts.onStep?.(result)
    if (!result.ok) return { ok: false, steps }
  }
  return { ok: true, steps }
}
