/**
 * Renderer-side recording orchestrator. See ADR-0072.
 *
 * The page buffers element interactions; this owns everything the page cannot:
 *  - Merge the pane's navigation reports, including routes without actions,
 *    with route boundaries captured alongside the actions in the page.
 *  - Surviving a navigation. A real navigation destroys the page's JS context,
 *    so this polls the page's buffer on an interval and re-arms on
 *    `browser://loaded` (the page's sessionStorage mirror covers the
 *    same-origin case; this covers cross-origin, where it does not carry over).
 *  - Accumulating across documents, and across the pages shown, into one flow.
 */
import { browserClient } from "@/lib/browser/client"
import {
  appendStep,
  appendSteps,
  MAX_RECORD_STEPS,
  type RecordedFlow,
  type RecordedStep,
} from "@/lib/browser/recording/protocol"

export interface RecordingDriver {
  start(): Promise<unknown>
  resume(): Promise<unknown>
  stop(): Promise<unknown>
  drain(): Promise<RecordedStep[]>
}

const embeddedRecordingDriver: RecordingDriver = {
  start: () => browserClient.embedStartRecord(),
  resume: () => browserClient.embedResumeRecord(),
  stop: () => browserClient.embedStopRecord(),
  drain: () => browserClient.embedDrainRecord(),
}

export interface RecorderOptions {
  /**
   * Injected clock — `Date.now` is lint-banned in this repo, and injecting it
   * also makes the flow's timestamps assertable.
   */
  now: () => number
  /**
   * How often to drain the page's buffer. The page mirrors to sessionStorage on
   * every step, so this is a safety net rather than the primary path; a short
   * interval only narrows the cross-origin loss window.
   */
  pollMs?: number
  /** Fired whenever the accumulated step list changes, for a live step list. */
  onChange?: (steps: RecordedStep[]) => void
  /** Fired when the take cannot go on. {@link FlowRecorder.stop} then rejects with the same error. */
  onFailure?: (error: Error) => void
  /** Host adapter; defaults to the desktop embedded webview. */
  driver?: RecordingDriver
}

const DEFAULT_POLL_MS = 400

/**
 * Records one flow at a time. Not reentrant: `start` supersedes any in-flight
 * take.
 */
export class FlowRecorder {
  private steps: RecordedStep[] = []
  private timer: ReturnType<typeof setTimeout> | null = null
  private draining: Promise<void> | null = null
  private rearming: Promise<void> | null = null
  private stopping: Promise<RecordedFlow | null> | null = null
  private asserting: Promise<void> | null = null
  private moving: Promise<void> | null = null
  /** The page {@link follow} named last. */
  private shown: { driver: RecordingDriver; url: string | null } | null = null
  private disarming: Promise<void> | null = null
  private starting: Promise<unknown> | null = null
  // A URL notification may arrive before the last click has left the old document.
  private navigationIndex: number | null = null
  /** Journal routes for which the pane has not delivered its URL event yet. */
  private journalRoutes: string[] = []
  private flow: RecordedFlow | null = null
  private failure: Error | null = null
  /** Orders renderer-minted steps; the page's own `at` counter is per-document. */
  private seq = 0
  private driver: RecordingDriver

  constructor(private readonly opts: RecorderOptions) {
    this.driver = opts.driver ?? embeddedRecordingDriver
  }

  get recording(): boolean {
    return this.flow !== null
  }

  /** Begin recording at `baseUrl`, which becomes the flow's opening step. */
  async start(baseUrl: string): Promise<void> {
    if (this.stopping) await this.stopping
    else if (this.recording) await this.cancel()
    this.navigationIndex = null
    this.journalRoutes = []
    this.disarming = null
    this.asserting = null
    this.failure = null
    const at = this.opts.now()
    this.seq = 0
    this.flow = {
      id: `flow_${at}`,
      name: baseUrl,
      baseUrl,
      createdAt: at,
      updatedAt: at,
      steps: [],
    }
    this.steps = [{ act: "navigate", at: this.seq++, url: baseUrl }]
    this.emit()
    try {
      this.starting = this.driver.start()
      await this.starting
    } catch (error) {
      this.flow = null
      this.steps = []
      this.emit()
      throw error
    }
    this.schedule()
  }

  /**
   * Record the page that is shown: `driver` reaches it, `url` is its address.
   * A take goes on when another page comes to the front. The steps of the page
   * left behind are taken first, and it is told to stop.
   */
  follow(driver: RecordingDriver, url: string | null): void {
    this.shown = { driver, url }
    if (this.moving) return
    if (driver === this.driver) {
      if (!url) return
      this.noteNavigation(url)
      void this.noteLoaded()
    } else if (!this.flow || this.stopping || this.disarming) {
      this.driver = driver
    } else {
      this.moving = this.move(this.flow).finally(() => {
        this.moving = null
        this.schedule()
      })
    }
  }

  private async move(take: RecordedFlow): Promise<void> {
    this.unschedule()
    while (this.shown && this.shown.driver !== this.driver) {
      await this.catchUp()
      if (this.flow !== take || this.disarming || this.failure) break
      // A page that is already closed needs no stopping.
      await this.driver.stop().catch(() => undefined)
      const { driver, url } = this.shown
      const returned = driver === this.driver
      this.driver = driver
      this.navigationIndex = null
      this.journalRoutes = []
      if (url && !returned) this.append({ act: "navigate", at: this.seq++, url })
      if (this.disarming) break
      try {
        this.starting = driver.start()
        await this.starting
      } catch (error) {
        this.fail(error)
        break
      }
      // The page may have moved on while recording started.
      if (this.shown.driver === driver && this.shown.url && this.shown.url !== url)
        this.append({ act: "navigate", at: this.seq++, url: this.shown.url })
    }
    if (this.shown) this.driver = this.shown.driver
  }

  /** Everything the page has seen so far is in {@link steps} once this resolves. */
  private async catchUp(): Promise<void> {
    await this.starting?.catch(() => undefined)
    await this.rearming
    await this.draining
    await this.poll()
  }

  private append(step: RecordedStep): void {
    this.steps = appendStep(this.steps, step)
    this.emit()
  }

  private unschedule(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  private schedule() {
    if (!this.flow || this.failure || this.stopping || this.disarming || this.timer) return
    if (this.moving) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.poll().then(() => this.schedule())
    }, this.opts.pollMs ?? DEFAULT_POLL_MS)
  }

  /** Timer, load and stop share the same in-flight pull. */
  poll(): Promise<void> {
    if (!this.flow || this.failure || this.disarming) return Promise.resolve()
    if (!this.draining)
      this.draining = this.drain().finally(() => {
        this.draining = null
      })
    return this.draining
  }

  private async drain(): Promise<void> {
    const take = this.flow
    const startedAt = this.seq
    let drained: RecordedStep[]
    try {
      drained = await this.driver.drain()
    } catch (error) {
      // The pane can be mid-navigation with no live JS context; the embedded
      // buffer or Chromium host journal is drained by the next poll.
      this.rememberPermanentFailure(error)
      return
    }
    if (!take || take !== this.flow || this.disarming) return
    const boundary = this.navigationIndex ?? this.steps.length
    if (!drained.length && this.navigationIndex === null) return
    // A pane notification can precede or follow the corresponding action.
    // Insert each pending navigation at its journal marker, carrying along
    // intervening routes that had no interactions of their own.
    const pending = this.steps.slice(boundary)
    const batch: RecordedStep[] = []
    const prior = this.steps.slice(0, boundary)
    let currentUrl = prior.findLast((s) => s.act === "navigate")?.url
    for (const step of drained) {
      if (step.act === "navigate") {
        const match = pending.findIndex((s) => s.act === "navigate" && s.url === step.url)
        if (match >= 0) {
          batch.push(...pending.splice(0, match + 1))
          this.journalRoutes = []
        } else if (step.url !== currentUrl) {
          batch.push(step)
          if (this.journalRoutes.length < MAX_RECORD_STEPS) this.journalRoutes.push(step.url)
        }
        currentUrl = step.url
      } else batch.push(step)
    }
    // Reports received during this pull still need a post-navigation drain.
    const next = pending.find((s) => s.act === "navigate" && s.at >= startedAt)
    if (drained.length) {
      this.steps = appendSteps(prior, [...batch, ...pending])
      this.emit()
    }
    const index = next ? this.steps.indexOf(next) : -1
    this.navigationIndex = index >= 0 ? index : null
  }

  /**
   * A late URL report may refer to a route already recorded in the journal,
   * even when an interaction on that route has since been drained.
   */
  noteNavigation(url: string): void {
    if (!this.flow || this.stopping || this.disarming || this.moving) return
    const reported = this.journalRoutes.indexOf(url)
    if (reported >= 0) {
      this.journalRoutes.splice(0, reported + 1)
      return
    }
    this.journalRoutes = []
    const before = this.steps.length
    this.steps = appendStep(this.steps, { act: "navigate", at: this.seq++, url })
    if (this.steps.length > before) this.navigationIndex ??= before
    this.emit()
  }

  /**
   * Handle `browser://loaded`: drain what survived, then re-arm. Draining FIRST
   * matters — on a same-origin navigation the page restored its buffer from
   * sessionStorage, and those steps must be collected before anything else
   * touches the page's state.
   */
  async noteLoaded(): Promise<void> {
    if (!this.flow || this.stopping || this.disarming || this.moving) return
    if (this.rearming) return this.rearming
    this.rearming = this.resumeAfterDrain().finally(() => {
      this.rearming = null
    })
    return this.rearming
  }

  private async resumeAfterDrain(): Promise<void> {
    await this.poll()
    if (this.navigationIndex !== null) await this.poll()
    if (this.disarming || this.failure || this.stopping) return
    try {
      await this.driver.resume()
    } catch (error) {
      this.rememberPermanentFailure(error)
    }
  }

  /** Add a human-authored assertion, after everything the page has seen so far. */
  addAssertion(text: string): Promise<void> {
    if (!this.flow || this.stopping || this.disarming) return Promise.resolve()
    return (this.asserting = this.assertAfter(this.asserting, this.flow, text))
  }

  private async assertAfter(
    earlier: Promise<void> | null,
    take: RecordedFlow,
    text: string
  ): Promise<void> {
    await earlier
    await this.moving
    await this.catchUp()
    if (this.flow !== take || this.failure) return
    this.append({ act: "wait_for", at: this.seq++, text })
  }

  /** Drop a step the user does not want in the flow. */
  removeStep(index: number): void {
    if (!this.flow || this.stopping || this.disarming || index < 0 || index >= this.steps.length)
      return
    if (this.navigationIndex !== null && index < this.navigationIndex) this.navigationIndex--
    this.steps = this.steps.filter((_, i) => i !== index)
    this.emit()
  }

  /** Stop, take a final drain, and return the finished flow. */
  stop(): Promise<RecordedFlow | null> {
    if (this.stopping) return this.stopping
    if (!this.flow) return Promise.resolve(null)
    this.stopping = this.finish(this.flow).finally(() => {
      this.stopping = null
    })
    return this.stopping
  }

  private disarm(): Promise<void> {
    this.unschedule()
    return (this.disarming ??= this.driver.stop().then(
      () => undefined,
      (error) => this.rememberPermanentFailure(error)
    ))
  }

  private async finish(take: RecordedFlow): Promise<RecordedFlow | null> {
    this.unschedule()
    await this.moving
    await this.asserting
    await this.catchUp()
    await this.disarm()
    const flow: RecordedFlow = { ...take, steps: this.steps, updatedAt: this.opts.now() }
    this.flow = null
    if (this.failure) throw this.failure
    return flow
  }

  /** Abandon the take without producing a flow. */
  async cancel(): Promise<void> {
    try {
      await this.stop()
    } catch {
      // Cancel explicitly abandons the take, including its failure.
    } finally {
      this.steps = []
      this.failure = null
      this.emit()
    }
  }

  /** The steps captured so far, for a live step list. */
  current(): RecordedStep[] {
    return this.steps
  }

  private emit(): void {
    if (this.steps.length >= MAX_RECORD_STEPS) void this.disarm()
    this.opts.onChange?.(this.steps)
  }

  private rememberPermanentFailure(error: unknown): void {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined
    if (
      error instanceof SyntaxError ||
      (typeof code === "string" &&
        (code.startsWith("browser_recording_") ||
          code === "browser_human_input_required" ||
          code === "browser_feature_unsupported"))
    )
      this.fail(error)
  }

  private fail(error: unknown): void {
    this.unschedule()
    if (this.failure) return
    this.failure = error instanceof Error ? error : new Error(String(error))
    this.opts.onFailure?.(this.failure)
  }
}
