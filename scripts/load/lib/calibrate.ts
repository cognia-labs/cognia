/**
 * Measures streaming turns against an OpenAI-compatible endpoint, for a
 * calibrated provider profile (ADR-0259 §10; the CLI is
 * `scripts/load/calibrate-provider.ts`).
 *
 * A turn is timed from the moment its request is sent: the first text delta
 * (a chunk with non-empty `delta.content`), each gap between consecutive text
 * deltas, and how many there were. These are what the provider stub replays,
 * one text delta per profile "token". Reasoning deltas (`reasoning_content`,
 * `reasoning`) are counted but are not text: a client sees the first text
 * after them, so their time is part of the first-text wait.
 *
 * A turn that fails (a non-2xx status, an error payload, a stream that ends
 * without a finish reason, an answer with no text) is reported and left out
 * of the samples: a profile describes answers, and faults are the scenario's.
 *
 * A reasoning model can spend the whole `max_tokens` budget before its first
 * text. Some providers then send `[DONE]` with no finish reason at all, not
 * `length` (seen 2026-11-24 on `ark-deepseek-v4.1-flash` through the aiden
 * proxy: a 250-word answer needed about 2,200 reasoning tokens). Such turns
 * are an artifact of the budget, not the provider's timing, so the default
 * budget is generous and the failure says to raise it.
 */

export interface TurnSample {
  /** Request sent → first text delta, µs. */
  firstTextUs: number
  /** Gaps between consecutive text deltas, µs. */
  gapsUs: number[]
  textDeltas: number
  reasoningDeltas: number
  /** The provider's own count, when its usage trailer gave one. */
  completionTokens?: number
}

export type TurnResult = { ok: true; sample: TurnSample } | { ok: false; reason: string }

export interface TurnRequest {
  baseUrl: string
  model: string
  apiKey?: string
  prompt: string
  maxTokens: number
  /** A clock in milliseconds with sub-millisecond precision. */
  now?: () => number
  fetch?: typeof fetch
  signal?: AbortSignal
}

/** Prompts of different expected lengths, cycled by turn, so the length
 * distribution is not one prompt's. */
export const DEFAULT_PROMPTS: readonly string[] = [
  "In one sentence, what is a hash map?",
  "List five uses of a message queue, one short line each.",
  "Explain in about 150 words why databases use write-ahead logs.",
  "Give a one-word answer: what color is a clear daytime sky?",
  "Write a short Python function that reverses a string, with a one-line docstring.",
  "Describe the difference between TCP and UDP in three or four sentences.",
  "Summarize, in roughly 250 words, how an HTTP request travels from a browser to a server and back.",
  "Name three sorting algorithms and their average time complexity.",
  "Write a haiku about latency.",
  "Explain what a race condition is and give a small example, in about 120 words.",
  "What does the acronym SLO stand for? Answer briefly.",
  "Draft a polite two-paragraph email asking a colleague to review a pull request.",
]

/** `data:` payloads from SSE text, keeping an incomplete last line. */
function takeDataLines(buffer: string): { payloads: string[]; rest: string } {
  const lines = buffer.split("\n")
  const rest = lines.pop() ?? ""
  const payloads: string[] = []
  for (const raw of lines) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw
    if (line.startsWith("data:")) payloads.push(line.slice(5).trim())
  }
  return { payloads, rest }
}

function errorMessage(value: unknown): string {
  if (typeof value === "string") return value
  if (value && typeof value === "object" && "message" in value) {
    return String((value as { message: unknown }).message)
  }
  return JSON.stringify(value)
}

/** Streams one turn and times it. */
export async function measureTurn(request: TurnRequest): Promise<TurnResult> {
  const now = request.now ?? (() => performance.now())
  const send = request.fetch ?? fetch
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (request.apiKey) headers.authorization = `Bearer ${request.apiKey}`
  const sent = now()
  let response: Response
  try {
    response = await send(`${request.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers,
      signal: request.signal,
      body: JSON.stringify({
        model: request.model,
        stream: true,
        stream_options: { include_usage: true },
        max_tokens: request.maxTokens,
        messages: [{ role: "user", content: request.prompt }],
      }),
    })
  } catch (error) {
    return { ok: false, reason: `request failed: ${errorMessage(error)}` }
  }
  if (!response.ok || !response.body) {
    const text = await response.text().catch(() => "")
    return { ok: false, reason: `status ${response.status}: ${text.slice(0, 200)}` }
  }
  const textTimes: number[] = []
  let reasoningDeltas = 0
  let finished = false
  let done = false
  let completionTokens: number | undefined
  const decoder = new TextDecoder()
  let buffer = ""
  try {
    for await (const bytes of response.body) {
      const arrived = now()
      buffer += decoder.decode(bytes, { stream: true })
      const taken = takeDataLines(buffer)
      buffer = taken.rest
      for (const payload of taken.payloads) {
        if (payload === "[DONE]") {
          done = true
          continue
        }
        let chunk: Record<string, unknown>
        try {
          chunk = JSON.parse(payload) as Record<string, unknown>
        } catch {
          return { ok: false, reason: `malformed stream payload: ${payload.slice(0, 120)}` }
        }
        if (chunk.error) return { ok: false, reason: `stream error: ${errorMessage(chunk.error)}` }
        const usage = chunk.usage as { completion_tokens?: unknown } | null | undefined
        if (typeof usage?.completion_tokens === "number") {
          completionTokens = usage.completion_tokens
        }
        const choice = (chunk.choices as Array<Record<string, unknown>> | undefined)?.[0]
        if (!choice) continue
        const delta = (choice.delta ?? {}) as Record<string, unknown>
        if (typeof delta.content === "string" && delta.content.length > 0) textTimes.push(arrived)
        const reasoning = delta.reasoning_content ?? delta.reasoning
        if (typeof reasoning === "string" && reasoning.length > 0) reasoningDeltas += 1
        if (typeof choice.finish_reason === "string") finished = true
      }
    }
  } catch (error) {
    return { ok: false, reason: `stream broke: ${errorMessage(error)}` }
  }
  if (!finished) {
    return {
      ok: false,
      reason: done
        ? `stream ended at [DONE] without a finish reason after ${textTimes.length} text and ${reasoningDeltas} reasoning deltas; the provider may have hit max tokens without saying so, raise --max-tokens`
        : "stream closed without a finish reason or [DONE]",
    }
  }
  if (textTimes.length === 0) {
    return {
      ok: false,
      reason: `answer had no text (${reasoningDeltas} reasoning deltas); raise max tokens`,
    }
  }
  const toUs = (ms: number) => Math.max(0, Math.round(ms * 1000))
  return {
    ok: true,
    sample: {
      firstTextUs: toUs(textTimes[0] - sent),
      gapsUs: textTimes.slice(1).map((time, index) => toUs(time - textTimes[index])),
      textDeltas: textTimes.length,
      reasoningDeltas,
      ...(completionTokens === undefined ? {} : { completionTokens }),
    },
  }
}

export interface CalibrationOptions {
  baseUrl: string
  model: string
  apiKey?: string
  /** Turns that must succeed. */
  turns: number
  /** Turns in flight at once; 1 keeps the provider's own timing, without
   * the measurement competing with itself. */
  concurrency: number
  maxTokens: number
  /** Failed turns tolerated before the run gives up. */
  maxFailures: number
  prompts?: readonly string[]
  now?: () => number
  fetch?: typeof fetch
  onTurn?: (result: TurnResult, index: number) => void
}

export interface Calibration {
  samples: TurnSample[]
  failures: string[]
}

export class CalibrationError extends Error {
  readonly failures: string[]

  constructor(message: string, failures: string[]) {
    super(message)
    this.name = "CalibrationError"
    this.failures = failures
  }
}

/** Runs turns until `turns` succeed, or throws once `maxFailures` failed. */
export async function calibrate(options: CalibrationOptions): Promise<Calibration> {
  if (!Number.isInteger(options.turns) || options.turns < 1) {
    throw new Error("turns must be a positive integer")
  }
  if (!Number.isInteger(options.concurrency) || options.concurrency < 1) {
    throw new Error("concurrency must be a positive integer")
  }
  const prompts = options.prompts ?? DEFAULT_PROMPTS
  if (prompts.length === 0) throw new Error("no prompts")
  const samples: TurnSample[] = []
  const failures: string[] = []
  let started = 0
  const worker = async () => {
    while (samples.length < options.turns && failures.length <= options.maxFailures) {
      // Only as many turns in flight as may still be needed.
      const inFlight = started - samples.length - failures.length
      if (samples.length + inFlight >= options.turns) return
      const index = started
      started += 1
      const result = await measureTurn({
        baseUrl: options.baseUrl,
        model: options.model,
        apiKey: options.apiKey,
        prompt: prompts[index % prompts.length],
        maxTokens: options.maxTokens,
        now: options.now,
        fetch: options.fetch,
      })
      if (result.ok) {
        if (samples.length < options.turns) samples.push(result.sample)
      } else {
        failures.push(`turn ${index + 1}: ${result.reason}`)
      }
      options.onTurn?.(result, index)
    }
  }
  await Promise.all(Array.from({ length: options.concurrency }, worker))
  if (samples.length < options.turns) {
    throw new CalibrationError(
      `${failures.length} turns failed (more than ${options.maxFailures} allowed) with ${samples.length} of ${options.turns} measured`,
      failures
    )
  }
  return { samples, failures }
}

/** The measured series a profile is built from. */
export function seriesOf(samples: TurnSample[]): {
  firstTokenUs: number[]
  interTokenUs: number[]
  outputTokens: number[]
} {
  return {
    firstTokenUs: samples.map((sample) => sample.firstTextUs),
    interTokenUs: samples.flatMap((sample) => sample.gapsUs),
    outputTokens: samples.map((sample) => sample.textDeltas),
  }
}

/** Nearest-rank quantile of raw values, for the run summary. */
export function quantile(values: number[], q: number): number {
  if (values.length === 0) throw new Error("no values")
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]
}
