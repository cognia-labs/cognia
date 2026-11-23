/**
 * A deterministic OpenAI-compatible model on loopback. Smokes point a real
 * agent at it so a run needs no provider account and every reply, tool call
 * and model choice is scripted and observable.
 *
 * With a `latencyProfile` it answers at a provider's pace, and with `faults`
 * it fails as one does, the same draws and faults as the gateway bench's
 * provider stub (ADR-0259 §10; `scripts/load/lib/profile.ts`). Without them it
 * answers at once, as it always has.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"

import {
  NO_FAULTS,
  cutAfter,
  planRequest,
  planTokens,
  type RequestPlan,
} from "../../load/lib/profile.ts"
import type { ProviderFaults, ProviderProfile } from "../../load/lib/scenario.ts"

export interface FixtureToolCall {
  id: string
  name: string
  /** JSON-encoded arguments, as the wire carries them. */
  arguments: string
}

export interface FixtureTurn {
  text?: string
  toolCalls?: FixtureToolCall[]
}

export interface FixtureRequest {
  path: string
  model: string
  /** Every message the agent sent, in order. */
  messages: Array<{ role: string; content: unknown }>
  /** Names of the tools the agent offered. */
  tools: string[]
  stream: boolean
  body: Record<string, unknown>
}

export interface FixtureModelOptions {
  /** Model ids served by GET /v1/models. */
  models?: string[]
  /** The scripted answer to one chat-completions request. */
  reply: (request: FixtureRequest) => FixtureTurn | Promise<FixtureTurn>
  /** Serve a path the fixture does not know; return true when handled. */
  route?: (request: IncomingMessage, response: ServerResponse) => boolean | Promise<boolean>
  /**
   * Time each chat-completions answer by a provider profile
   * (`protocol/load/provider-profiles/*.json`): the first delta after the
   * drawn first-token time, the scripted text split into the drawn number of
   * deltas (their concatenation is the scripted text), the drawn gap before
   * each further delta. A buffered answer comes after the whole time.
   */
  latencyProfile?: ProviderProfile
  /**
   * Answer a share of requests with a provider fault, as a load scenario's
   * `provider.faults`: 429 with `Retry-After`, 500, an answer cut half way
   * (the connection breaks) or one that stalls until `close()`. Rate-limited
   * and failed requests do not consume a scripted `reply`. Timing faults
   * need a `latencyProfile` to say where half way is; without one a cut
   * answer breaks after its first delta.
   */
  faults?: ProviderFaults
  /** Seeds the draws; the same seed draws the same plans again. */
  seed?: number
  /** Waits between deltas; tests pass a fake clock. */
  sleep?: (ms: number) => Promise<void>
}

export interface FixtureModel {
  /** Base URL ending in /v1. */
  baseUrl: string
  /** Every chat-completions request received, in order. */
  requests: FixtureRequest[]
  close(): Promise<void>
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.from(chunk))
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}
}

/** The chunks a streaming chat completion sends for `turn`. */
export function completionChunks(model: string, turn: FixtureTurn): Record<string, unknown>[] {
  const toolCalls = turn.toolCalls ?? []
  const delta = toolCalls.length
    ? {
        role: "assistant",
        tool_calls: toolCalls.map((call, index) => ({
          index,
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: call.arguments },
        })),
      }
    : { role: "assistant", content: turn.text ?? "" }
  const base = { id: "fixture-completion", object: "chat.completion.chunk", created: 1, model }
  return [
    { ...base, choices: [{ index: 0, delta, finish_reason: null }] },
    {
      ...base,
      choices: [{ index: 0, delta: {}, finish_reason: toolCalls.length ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    },
  ]
}

/** The non-streaming chat completion for `turn`. */
export function completionBody(model: string, turn: FixtureTurn): Record<string, unknown> {
  const toolCalls = turn.toolCalls ?? []
  return {
    id: "fixture-completion",
    object: "chat.completion",
    created: 1,
    model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: toolCalls.length ? null : (turn.text ?? ""),
          ...(toolCalls.length
            ? {
                tool_calls: toolCalls.map((call) => ({
                  id: call.id,
                  type: "function",
                  function: { name: call.name, arguments: call.arguments },
                })),
              }
            : {}),
        },
        finish_reason: toolCalls.length ? "tool_calls" : "stop",
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  }
}

/** Splits `text` into `parts` pieces (fewer when the text is shorter) whose
 * concatenation is `text`; empty text is one empty piece. */
export function splitText(text: string, parts: number): string[] {
  const characters = Array.from(text)
  const count = Math.max(1, Math.min(parts, characters.length))
  const pieces: string[] = []
  for (let index = 0; index < count; index += 1) {
    const start = Math.floor((index * characters.length) / count)
    const end = Math.floor(((index + 1) * characters.length) / count)
    pieces.push(characters.slice(start, end).join(""))
  }
  return pieces
}

/** The plan for one request: the profile's draws, or an instant answer. */
function planFor(options: FixtureModelOptions, request: number): RequestPlan {
  const faults = options.faults ?? NO_FAULTS
  if (options.latencyProfile) {
    return planRequest(options.latencyProfile, faults, options.seed ?? 0, request)
  }
  // No profile: answer at once. A fault still needs a draw to choose it.
  const instant: ProviderProfile = {
    name: "instant",
    source: { kind: "synthetic", note: "no latency profile" },
    firstTokenUs: { buckets: [{ lower: 0, upper: 1, count: 1 }] },
    interTokenUs: { buckets: [{ lower: 0, upper: 1, count: 1 }] },
    outputTokens: { buckets: [{ lower: 1, upper: 1.5, count: 1 }] },
  }
  const plan = planRequest(instant, faults, options.seed ?? 0, request)
  return { answer: plan.answer, firstTokenUs: 0, gapsUs: [] }
}

function errorBody(type: string, message: string): string {
  return JSON.stringify({ error: { message, type } })
}

export async function startFixtureModel(options: FixtureModelOptions): Promise<FixtureModel> {
  const requests: FixtureRequest[] = []
  let chatRequests = 0
  let releaseStalls: () => void = () => {}
  const closed = new Promise<void>((resolve) => {
    releaseStalls = resolve
  })
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  /** Waits `us`, unless the fixture closes first; false when it closed. */
  const wait = async (us: number) => {
    if (us <= 0) return true
    let stopped = false
    await Promise.race([sleep(us / 1000), closed.then(() => (stopped = true))])
    return !stopped
  }
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://127.0.0.1")
      if (request.method === "GET" && url.pathname.endsWith("/models")) {
        response.writeHead(200, { "Content-Type": "application/json" })
        response.end(
          JSON.stringify({
            object: "list",
            data: (options.models ?? ["fixture"]).map((id) => ({
              id,
              object: "model",
              owned_by: "fixture",
            })),
          })
        )
        return
      }
      if (request.method === "POST" && url.pathname.endsWith("/chat/completions")) {
        const body = await readJson(request)
        const fixtureRequest: FixtureRequest = {
          path: url.pathname,
          model: String(body.model ?? ""),
          messages: (body.messages as FixtureRequest["messages"]) ?? [],
          tools: ((body.tools as Array<{ function?: { name?: string } }>) ?? []).flatMap((tool) =>
            tool.function?.name ? [tool.function.name] : []
          ),
          stream: body.stream === true,
          body,
        }
        requests.push(fixtureRequest)
        const plan = planFor(options, chatRequests)
        chatRequests += 1
        if (plan.answer === "rate-limit") {
          response.writeHead(429, {
            "Content-Type": "application/json",
            "Retry-After": String((options.faults ?? NO_FAULTS).retryAfterSeconds),
          })
          response.end(errorBody("rate_limit_error", "fixture model is rate limited"))
          return
        }
        if (plan.answer === "server-error") {
          response.writeHead(500, { "Content-Type": "application/json" })
          response.end(errorBody("server_error", "fixture model failed"))
          return
        }
        const turn = await options.reply(fixtureRequest)
        if (!fixtureRequest.stream) {
          const totalUs = plan.firstTokenUs + plan.gapsUs.reduce((sum, gap) => sum + gap, 0)
          // A buffered body is cut half way through its time, or never
          // comes; either way the connection closes without an answer.
          if (plan.answer === "cut") {
            if (await wait(totalUs / 2)) response.destroy()
            return
          }
          if (plan.answer === "stall") {
            await closed
            response.destroy()
            return
          }
          if (!(await wait(totalUs))) return
          response.writeHead(200, { "Content-Type": "application/json" })
          response.end(JSON.stringify(completionBody(fixtureRequest.model, turn)))
          return
        }
        await streamTurn(response, fixtureRequest.model, turn, plan, wait, closed)
        return
      }
      if (await options.route?.(request, response)) return
      response.writeHead(404).end()
    } catch (error) {
      if (!response.headersSent) response.writeHead(500)
      response.end(error instanceof Error ? error.message : String(error))
    }
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: async () => {
      releaseStalls()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

/**
 * Streams `turn` on `plan`'s timing: the first delta after the first-token
 * wait, then each text piece after its gap. A cut answer breaks the
 * connection after half its deltas; a stalled one sends its first delta and
 * then nothing until the fixture closes.
 */
async function streamTurn(
  response: ServerResponse,
  model: string,
  turn: FixtureTurn,
  plan: RequestPlan,
  wait: (us: number) => Promise<boolean>,
  closed: Promise<void>
): Promise<void> {
  const [first, finish] = completionChunks(model, turn)
  const timed = plan.firstTokenUs > 0 || plan.gapsUs.length > 0
  // Tool calls arrive in one delta; text is split into the plan's deltas.
  const pieces =
    timed && !turn.toolCalls?.length ? splitText(turn.text ?? "", planTokens(plan)) : null
  const deltas: Record<string, unknown>[] = pieces
    ? pieces.map((content, index) => ({
        ...first,
        choices: [
          {
            index: 0,
            delta: index === 0 ? { role: "assistant", content } : { content },
            finish_reason: null,
          },
        ],
      }))
    : [first]
  const gaps = pieces ? plan.gapsUs.slice(0, pieces.length - 1) : []
  response.writeHead(200, { "Content-Type": "text/event-stream" })
  if (!(await wait(plan.firstTokenUs))) return
  const cutAt = pieces ? cutAfter({ ...plan, gapsUs: gaps }) : 1
  // The connection breaks only after the deltas sent before it were flushed:
  // `destroy()` drops what is still buffered.
  let flushed = Promise.resolve()
  const cut = async () => {
    await flushed
    response.destroy()
  }
  for (const [index, chunk] of deltas.entries()) {
    if (index > 0) {
      if (plan.answer === "cut" && index >= cutAt) return cut()
      if (!(await wait(gaps[index - 1]))) return
    }
    flushed = new Promise((resolve) =>
      response.write(`data: ${JSON.stringify(chunk)}\n\n`, () => resolve())
    )
    if (plan.answer === "stall") {
      await closed
      response.destroy()
      return
    }
  }
  if (plan.answer === "cut") return cut()
  response.write(`data: ${JSON.stringify(finish)}\n\n`)
  response.end("data: [DONE]\n\n")
}
