import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import { startFixtureModel } from "../../smoke/agents/fixture-model.ts"
import {
  CalibrationError,
  DEFAULT_PROMPTS,
  calibrate,
  measureTurn,
  quantile,
  seriesOf,
} from "./calibrate.ts"
import { NO_FAULTS, planRequest } from "./profile.ts"
import { PROTOCOL_LOAD_DIR, type ProviderProfile } from "./scenario.ts"

/** One SSE event per step, each arriving `afterMs` after the previous on a
 * fake clock the measurement reads. */
interface Step {
  afterMs: number
  data: unknown
}

const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({
  choices: [{ index: 0, delta, finish_reason: finish }],
})

function scriptedFetch(
  script: (call: number) => { status?: number; steps: Step[]; text?: string }
) {
  let clock = 0
  const calls: Array<{
    url: string
    headers: Record<string, string>
    body: Record<string, unknown>
  }> = []
  const fetcher = (async (url: string | URL, init?: RequestInit) => {
    calls.push({
      url: String(url),
      headers: init?.headers as Record<string, string>,
      body: JSON.parse(String(init?.body)),
    })
    const { status = 200, steps, text } = script(calls.length - 1)
    if (status !== 200) return new Response(text ?? "", { status })
    let next = 0
    const encoder = new TextEncoder()
    return new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            const step = steps[next]
            next += 1
            if (!step) return controller.close()
            clock += step.afterMs
            if (step.data instanceof Error) return controller.error(step.data)
            const payload = typeof step.data === "string" ? step.data : JSON.stringify(step.data)
            controller.enqueue(encoder.encode(`data: ${payload}\n\n`))
          },
        },
        { highWaterMark: 0 }
      ),
      { status }
    )
  }) as typeof fetch
  return { fetcher, now: () => clock, calls }
}

const wholeTurn: Step[] = [
  { afterMs: 30, data: chunk({ role: "assistant", reasoning_content: "thinking" }) },
  { afterMs: 50, data: chunk({ content: "Hel" }) },
  { afterMs: 10, data: chunk({ content: "lo" }) },
  { afterMs: 12.5, data: chunk({ content: "!" }) },
  { afterMs: 1, data: chunk({}, "stop") },
  { afterMs: 0, data: { choices: [], usage: { completion_tokens: 4 } } },
  { afterMs: 0, data: "[DONE]" },
]

test("a turn is timed from its request to each text delta; reasoning is not text", async () => {
  const { fetcher, now, calls } = scriptedFetch(() => ({ steps: wholeTurn }))
  const result = await measureTurn({
    baseUrl: "http://provider.test/v1/",
    model: "m",
    apiKey: "sk-test",
    prompt: "hi",
    maxTokens: 64,
    fetch: fetcher,
    now,
  })
  assert.deepEqual(result, {
    ok: true,
    sample: {
      firstTextUs: 80_000,
      gapsUs: [10_000, 12_500],
      textDeltas: 3,
      reasoningDeltas: 1,
      completionTokens: 4,
    },
  })
  assert.equal(calls[0].url, "http://provider.test/v1/chat/completions")
  assert.equal(calls[0].headers.authorization, "Bearer sk-test")
  assert.deepEqual(calls[0].body, {
    model: "m",
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: 64,
    messages: [{ role: "user", content: "hi" }],
  })
})

test("failed turns say why and give no sample", async () => {
  const cases: Array<[ReturnType<Parameters<typeof scriptedFetch>[0]>, RegExp]> = [
    [{ status: 503, steps: [], text: "overloaded" }, /^status 503: overloaded/],
    [{ steps: [{ afterMs: 5, data: { error: { message: "quota" } } }] }, /stream error: quota/],
    [
      { steps: [{ afterMs: 5, data: chunk({ content: "half" }) }] },
      /^stream closed without a finish reason or \[DONE\]$/,
    ],
    [
      {
        steps: [
          { afterMs: 5, data: chunk({ reasoning_content: "still thinking" }) },
          { afterMs: 5, data: "[DONE]" },
        ],
      },
      /at \[DONE\] without a finish reason after 0 text and 1 reasoning deltas.*raise --max-tokens/,
    ],
    [
      { steps: [{ afterMs: 5, data: chunk({ reasoning_content: "…" }, "length") }] },
      /no text \(1 reasoning deltas\)/,
    ],
    [{ steps: [{ afterMs: 5, data: "{not json" }] }, /malformed stream payload/],
    [{ steps: [{ afterMs: 5, data: new Error("reset") }] }, /stream broke: reset/],
  ]
  for (const [script, reason] of cases) {
    const { fetcher, now } = scriptedFetch(() => script)
    const result = await measureTurn({
      baseUrl: "http://p/v1",
      model: "m",
      prompt: "x",
      maxTokens: 8,
      fetch: fetcher,
      now,
    })
    assert.equal(result.ok, false)
    assert.match(result.ok ? "" : result.reason, reason)
  }
  const unreachable = (async () => {
    throw new Error("ECONNREFUSED")
  }) as typeof fetch
  const result = await measureTurn({
    baseUrl: "http://p/v1",
    model: "m",
    prompt: "x",
    maxTokens: 8,
    fetch: unreachable,
  })
  assert.deepEqual(result, { ok: false, reason: "request failed: ECONNREFUSED" })
})

test("calibration runs until enough turns succeed, cycling prompts", async () => {
  const { fetcher, now, calls } = scriptedFetch((call) =>
    call % 3 === 1 ? { status: 500, steps: [], text: "boom" } : { steps: wholeTurn }
  )
  const seen: number[] = []
  const calibration = await calibrate({
    baseUrl: "http://p/v1",
    model: "m",
    turns: 4,
    concurrency: 2,
    maxTokens: 32,
    maxFailures: 3,
    fetch: fetcher,
    now,
    onTurn: (_, index) => seen.push(index),
  })
  assert.equal(calibration.samples.length, 4)
  assert.equal(calibration.failures.length, calls.length - 4)
  assert.ok(calibration.failures.every((failure) => /status 500: boom/.test(failure)))
  assert.deepEqual(
    calls.map((call) => (call.body.messages as Array<{ content: string }>)[0].content),
    calls.map((_, index) => DEFAULT_PROMPTS[index % DEFAULT_PROMPTS.length])
  )
  assert.equal(seen.length, calls.length)
  assert.equal(calls[0].headers.authorization, undefined)
  const series = seriesOf(calibration.samples)
  assert.deepEqual(series.outputTokens, [3, 3, 3, 3])
  assert.equal(series.interTokenUs.length, 8)
})

test("calibration gives up after too many failures", async () => {
  const { fetcher, now } = scriptedFetch(() => ({ status: 429, steps: [], text: "slow down" }))
  await assert.rejects(
    calibrate({
      baseUrl: "http://p/v1",
      model: "m",
      turns: 2,
      concurrency: 1,
      maxTokens: 8,
      maxFailures: 2,
      fetch: fetcher,
      now,
    }),
    (error: unknown) =>
      error instanceof CalibrationError &&
      error.failures.length === 3 &&
      /3 turns failed \(more than 2 allowed\) with 0 of 2 measured/.test(error.message)
  )
})

test("quantiles are nearest-rank", () => {
  assert.equal(quantile([5, 1, 3, 2, 4], 0.5), 3)
  assert.equal(quantile([5, 1, 3, 2, 4], 0.95), 5)
  assert.equal(quantile([7], 0.01), 7)
})

test("calibrating the fixture model recovers the profile it was given", async () => {
  // Real time over loopback: the measured first-text and gap times are the
  // fixture's waits plus transport, never less. How much transport adds to one
  // turn is the machine's business (the first turn also opens the connection),
  // so only the quickest turn is held to a bound.
  const profile: ProviderProfile = JSON.parse(
    readFileSync(path.join(PROTOCOL_LOAD_DIR, "provider-profiles/synthetic-fast.json"), "utf8")
  )
  const fixture = await startFixtureModel({
    latencyProfile: profile,
    seed: 9,
    reply: () => ({ text: "a reply long enough to split into sixteen deltas or more" }),
  })
  try {
    const calibration = await calibrate({
      baseUrl: fixture.baseUrl,
      model: "fixture",
      turns: 12,
      concurrency: 1,
      maxTokens: 64,
      maxFailures: 0,
    })
    let leastOverUs = Infinity
    for (const [index, sample] of calibration.samples.entries()) {
      const plan = planRequest(profile, NO_FAULTS, 9, index)
      assert.equal(sample.textDeltas, plan.gapsUs.length + 1, `turn ${index}`)
      const overUs = sample.firstTextUs - plan.firstTokenUs
      assert.ok(overUs >= -1000, `turn ${index} first text came ${-overUs} µs early`)
      leastOverUs = Math.min(leastOverUs, overUs)
    }
    assert.ok(leastOverUs < 50_000, `every first text was at least ${leastOverUs} µs late`)
  } finally {
    await fixture.close()
  }
})
