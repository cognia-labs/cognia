/** @jest-environment node */
import { readFileSync } from "node:fs"
import path from "node:path"

import { NO_FAULTS, cutAfter, planRequest, planTokens } from "../../load/lib/profile.ts"
import type { ProviderFaults, ProviderProfile } from "../../load/lib/scenario.ts"
import {
  anthropicMessageBody,
  completionBody,
  completionChunks,
  splitText,
  startFixtureModel,
} from "./fixture-model"

const profileNamed = (name: string): ProviderProfile =>
  JSON.parse(
    readFileSync(
      path.resolve(__dirname, `../../../protocol/load/provider-profiles/${name}.json`),
      "utf8"
    )
  )

const faultsWith = (share: Partial<ProviderFaults>): ProviderFaults => ({
  ...NO_FAULTS,
  retryAfterSeconds: 3,
  ...share,
})

/** The `data:` payloads of an SSE body read so far. */
function payloadsOf(text: string): string[] {
  return text
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => line.slice(6))
}

const contentOf = (payloads: string[]) =>
  payloads
    .filter((payload) => payload !== "[DONE]")
    .map((payload) => JSON.parse(payload).choices[0]?.delta?.content)
    .filter((content): content is string => typeof content === "string")

/** Reads a stream until it ends or breaks; `broke` says which. */
async function readUntilBroken(response: Response): Promise<{ text: string; broke: boolean }> {
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let text = ""
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return { text, broke: false }
      text += decoder.decode(value, { stream: true })
    }
  } catch {
    return { text, broke: true }
  }
}

const post = (baseUrl: string, body: Record<string, unknown>) =>
  fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "fixture", messages: [], ...body }),
  })

const postAnthropic = (baseUrl: string, body: Record<string, unknown>) =>
  fetch(`${baseUrl}/messages`, {
    method: "POST",
    headers: { "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: "load-stub", max_tokens: 64, messages: [], ...body }),
  })

/** What these tests read off an Anthropic stream event's data. */
interface AnthropicEventData {
  type?: string
  delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: string }
  content_block?: Record<string, unknown>
}
type AnthropicEvent = [string, AnthropicEventData]

/** The `event:`/`data:` pairs of an Anthropic SSE body read so far. */
function eventsOf(text: string): AnthropicEvent[] {
  return text
    .split("\n\n")
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const name = /^event: (.+)$/m.exec(block)?.[1] ?? ""
      const data = /^data: (.+)$/m.exec(block)?.[1] ?? "{}"
      return [name, JSON.parse(data)] as AnthropicEvent
    })
}

const textDeltas = (events: AnthropicEvent[]) =>
  events
    .filter(([name, data]) => name === "content_block_delta" && data.delta?.type === "text_delta")
    .map(([, data]) => data.delta?.text ?? "")

describe("fixture model", () => {
  it("renders text and tool-call turns in both wire shapes", () => {
    expect(completionChunks("m", { text: "hi" })[0]).toMatchObject({
      model: "m",
      choices: [{ delta: { role: "assistant", content: "hi" }, finish_reason: null }],
    })
    const tool = { id: "t1", name: "write", arguments: '{"path":"a"}' }
    expect(completionChunks("m", { toolCalls: [tool] })[1]).toMatchObject({
      choices: [{ finish_reason: "tool_calls" }],
    })
    expect(completionBody("m", { toolCalls: [tool] })).toMatchObject({
      choices: [
        {
          message: {
            content: null,
            tool_calls: [{ id: "t1", function: { name: "write", arguments: '{"path":"a"}' } }],
          },
          finish_reason: "tool_calls",
        },
      ],
    })
  })

  it("serves models, records requests and streams the scripted reply", async () => {
    const model = await startFixtureModel({
      models: ["fixture-a"],
      reply: (request) => ({ text: `echo:${request.model}:${request.tools.join(",")}` }),
      route: (request, response) => {
        if (request.url !== "/custom") return false
        response.writeHead(204).end()
        return true
      },
    })
    try {
      const models = await (await fetch(`${model.baseUrl}/models`)).json()
      expect(models.data.map((entry: { id: string }) => entry.id)).toEqual(["fixture-a"])

      const plain = await fetch(`${model.baseUrl}/chat/completions`, {
        method: "POST",
        body: JSON.stringify({
          model: "fixture-a",
          messages: [{ role: "user", content: "x" }],
          tools: [{ function: { name: "read" } }],
        }),
      })
      expect((await plain.json()).choices[0].message.content).toBe("echo:fixture-a:read")

      const streamed = await fetch(`${model.baseUrl}/chat/completions`, {
        method: "POST",
        body: JSON.stringify({ model: "fixture-a", messages: [], stream: true }),
      })
      expect(streamed.headers.get("content-type")).toBe("text/event-stream")
      const text = await streamed.text()
      expect(text).toContain('"content":"echo:fixture-a:"')
      expect(text.trim().endsWith("data: [DONE]")).toBe(true)

      expect(model.requests.map((request) => request.stream)).toEqual([false, true])
      expect(model.requests[0].messages).toEqual([{ role: "user", content: "x" }])
      expect((await fetch(model.baseUrl.replace("/v1", "/custom"))).status).toBe(204)
      expect((await fetch(`${model.baseUrl}/unknown`)).status).toBe(404)
    } finally {
      await model.close()
    }
  })

  it("answers 500 when the script throws", async () => {
    const model = await startFixtureModel({
      reply: () => {
        throw new Error("scripted failure")
      },
    })
    try {
      const response = await fetch(`${model.baseUrl}/chat/completions`, {
        method: "POST",
        body: "{}",
      })
      expect(response.status).toBe(500)
      expect(await response.text()).toBe("scripted failure")
    } finally {
      await model.close()
    }
  })

  it("splits text into pieces that concatenate back to it", () => {
    expect(splitText("hello", 2)).toEqual(["he", "llo"])
    expect(splitText("hi", 5)).toEqual(["h", "i"])
    expect(splitText("", 4)).toEqual([""])
    expect(splitText("日本語です", 3).join("")).toBe("日本語です")
  })

  it("answers at once without a profile", async () => {
    const sleeps: number[] = []
    const model = await startFixtureModel({
      reply: () => ({ text: "instant" }),
      sleep: async (ms) => {
        sleeps.push(ms)
      },
    })
    try {
      const payloads = payloadsOf(await (await post(model.baseUrl, { stream: true })).text())
      expect(contentOf(payloads)).toEqual(["instant"])
      expect(payloads[payloads.length - 1]).toBe("[DONE]")
      expect(sleeps).toEqual([])
    } finally {
      await model.close()
    }
  })

  it("streams and buffers at the profile's pace", async () => {
    const profile = profileNamed("synthetic-chat")
    const sleeps: number[] = []
    const text = "x".repeat(500)
    const model = await startFixtureModel({
      latencyProfile: profile,
      seed: 5,
      reply: () => ({ text }),
      sleep: async (ms) => {
        sleeps.push(ms)
      },
    })
    try {
      for (let request = 0; request < 3; request += 1) {
        sleeps.length = 0
        const plan = planRequest(profile, NO_FAULTS, 5, request)
        const payloads = payloadsOf(await (await post(model.baseUrl, { stream: true })).text())
        const content = contentOf(payloads)
        expect(content).toHaveLength(planTokens(plan))
        expect(content.join("")).toBe(text)
        expect(payloads[payloads.length - 1]).toBe("[DONE]")
        expect(sleeps).toEqual([plan.firstTokenUs, ...plan.gapsUs].map((us) => us / 1000))
      }
      sleeps.length = 0
      const plan = planRequest(profile, NO_FAULTS, 5, 3)
      const buffered = await (await post(model.baseUrl, {})).json()
      expect(buffered.choices[0].message.content).toBe(text)
      const totalUs = plan.firstTokenUs + plan.gapsUs.reduce((sum, gap) => sum + gap, 0)
      expect(sleeps).toHaveLength(1)
      expect(sleeps[0]).toBeCloseTo(totalUs / 1000, 6)
    } finally {
      await model.close()
    }
  })

  it("draws first-token waits that follow the profile (fake clock)", async () => {
    const profile = profileNamed("synthetic-chat")
    const firstWaits: number[] = []
    let waitsInRequest = 0
    const model = await startFixtureModel({
      latencyProfile: profile,
      seed: 11,
      reply: () => {
        waitsInRequest = 0
        return { text: "a short answer" }
      },
      sleep: async (ms) => {
        if (waitsInRequest === 0) firstWaits.push(ms * 1000)
        waitsInRequest += 1
      },
    })
    try {
      for (let request = 0; request < 300; request += 1) {
        await (await post(model.baseUrl, { stream: true })).text()
      }
    } finally {
      await model.close()
    }
    expect(firstWaits).toHaveLength(300)
    const total = profile.firstTokenUs.buckets.reduce((sum, bucket) => sum + bucket.count, 0)
    for (const bucket of profile.firstTokenUs.buckets) {
      const share =
        firstWaits.filter((us) => us >= bucket.lower && us < bucket.upper).length /
        firstWaits.length
      expect(Math.abs(share - bucket.count / total)).toBeLessThan(0.08)
    }
  })

  it("answers rate limits and server errors without consuming the script", async () => {
    for (const [faults, status] of [
      [faultsWith({ rateLimitShare: 1 }), 429],
      [faultsWith({ serverErrorShare: 1 }), 500],
    ] as const) {
      let replies = 0
      const model = await startFixtureModel({
        faults,
        reply: () => {
          replies += 1
          return { text: "unused" }
        },
      })
      try {
        const response = await post(model.baseUrl, { stream: true })
        expect(response.status).toBe(status)
        if (status === 429) expect(response.headers.get("retry-after")).toBe("3")
        expect((await response.json()).error.type).toBe(
          status === 429 ? "rate_limit_error" : "server_error"
        )
        expect(replies).toBe(0)
        expect(model.requests).toHaveLength(1)
      } finally {
        await model.close()
      }
    }
  })

  it("cuts an answer half way, streamed or buffered", async () => {
    const profile = profileNamed("synthetic-fast")
    const text = "a reply long enough to split into sixteen pieces or so"
    const model = await startFixtureModel({
      latencyProfile: profile,
      faults: faultsWith({ cutShare: 1 }),
      seed: 2,
      reply: () => ({ text }),
    })
    try {
      const plan = planRequest(profile, faultsWith({ cutShare: 1 }), 2, 0)
      const streamed = await readUntilBroken(await post(model.baseUrl, { stream: true }))
      expect(streamed.broke).toBe(true)
      const payloads = payloadsOf(streamed.text)
      expect(contentOf(payloads)).toHaveLength(cutAfter(plan))
      expect(payloads).not.toContain("[DONE]")
      await expect(post(model.baseUrl, {})).rejects.toThrow()
    } finally {
      await model.close()
    }
  })

  it("stalls after the first delta until the fixture closes", async () => {
    const model = await startFixtureModel({
      latencyProfile: profileNamed("synthetic-fast"),
      faults: faultsWith({ stallShare: 1 }),
      reply: () => ({ text: "stalled answer" }),
    })
    const response = await post(model.baseUrl, { stream: true })
    const reader = response.body!.getReader()
    const first = new TextDecoder().decode((await reader.read()).value)
    expect(contentOf(payloadsOf(first))).toHaveLength(1)
    const buffered = post(model.baseUrl, {})
    const outcome = Promise.race([
      reader.read().then(
        () => "ended",
        () => "broke"
      ),
      new Promise((resolve) => setTimeout(() => resolve("still waiting"), 100)),
    ])
    expect(await outcome).toBe("still waiting")
    await model.close()
    await expect(buffered).rejects.toThrow()
  })

  it("speaks Anthropic Messages: models, token counts, buffered and streamed replies", async () => {
    const tool = { id: "toolu_1", name: "read", arguments: '{"path":"a"}' }
    const model = await startFixtureModel({
      models: ["load-stub"],
      reply: (request) =>
        request.messages.length > 1
          ? { toolCalls: [tool] }
          : { text: `echo:${request.api}:${request.model}:${request.tools.join(",")}` },
    })
    try {
      const anthropicModels = await (
        await fetch(`${model.baseUrl}/models`, { headers: { "anthropic-version": "2023-06-01" } })
      ).json()
      expect(anthropicModels).toMatchObject({
        data: [{ type: "model", id: "load-stub", display_name: "load-stub" }],
        has_more: false,
      })
      expect((await (await fetch(`${model.baseUrl}/models`)).json()).object).toBe("list")
      const counted = await (
        await fetch(`${model.baseUrl}/messages/count_tokens`, {
          method: "POST",
          body: JSON.stringify({ messages: [{ role: "user", content: "hello there" }] }),
        })
      ).json()
      expect(counted.input_tokens).toBeGreaterThan(0)

      const buffered = await (
        await postAnthropic(model.baseUrl, {
          messages: [{ role: "user", content: "x" }],
          tools: [{ name: "read", input_schema: { type: "object" } }],
        })
      ).json()
      expect(buffered).toMatchObject({
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "echo:anthropic:load-stub:read" }],
        stop_reason: "end_turn",
      })

      const streamed = await postAnthropic(model.baseUrl, {
        messages: [{ role: "user", content: "x" }],
        stream: true,
      })
      expect(streamed.headers.get("content-type")).toBe("text/event-stream")
      const events = eventsOf(await streamed.text())
      expect(events.map(([name]) => name)).toEqual([
        "message_start",
        "content_block_start",
        "content_block_delta",
        "content_block_stop",
        "message_delta",
        "message_stop",
      ])
      expect(events.every(([name, data]) => data.type === name)).toBe(true)
      expect(textDeltas(events)).toEqual(["echo:anthropic:load-stub:"])
      expect(events[4][1].delta?.stop_reason).toBe("end_turn")

      const toolTurn = eventsOf(
        await (
          await postAnthropic(model.baseUrl, {
            messages: [
              { role: "user", content: "x" },
              { role: "assistant", content: "y" },
            ],
            stream: true,
          })
        ).text()
      )
      expect(toolTurn.map(([name]) => name)).toEqual([
        "message_start",
        "content_block_start",
        "content_block_delta",
        "content_block_stop",
        "message_delta",
        "message_stop",
      ])
      expect(toolTurn[1][1].content_block).toMatchObject({
        type: "tool_use",
        id: "toolu_1",
        name: "read",
      })
      expect(toolTurn[2][1].delta).toEqual({
        type: "input_json_delta",
        partial_json: '{"path":"a"}',
      })
      expect(toolTurn[4][1].delta?.stop_reason).toBe("tool_use")
      expect(anthropicMessageBody("m", { toolCalls: [tool] })).toMatchObject({
        content: [{ type: "tool_use", input: { path: "a" } }],
        stop_reason: "tool_use",
      })
      expect(model.requests.map((request) => request.api)).toEqual([
        "anthropic",
        "anthropic",
        "anthropic",
      ])
    } finally {
      await model.close()
    }
  })

  it("times and faults Anthropic answers as it does chat completions", async () => {
    const profile = profileNamed("synthetic-chat")
    const sleeps: number[] = []
    const text = "y".repeat(400)
    const model = await startFixtureModel({
      latencyProfile: profile,
      seed: 5,
      reply: () => ({ text }),
      sleep: async (ms) => {
        sleeps.push(ms)
      },
    })
    try {
      for (let request = 0; request < 3; request += 1) {
        sleeps.length = 0
        const plan = planRequest(profile, NO_FAULTS, 5, request)
        const events = eventsOf(await (await postAnthropic(model.baseUrl, { stream: true })).text())
        expect(textDeltas(events)).toHaveLength(planTokens(plan))
        expect(textDeltas(events).join("")).toBe(text)
        expect(events.at(-1)?.[0]).toBe("message_stop")
        expect(sleeps).toEqual([plan.firstTokenUs, ...plan.gapsUs].map((us) => us / 1000))
      }
    } finally {
      await model.close()
    }

    for (const [faults, status, type] of [
      [faultsWith({ rateLimitShare: 1 }), 429, "rate_limit_error"],
      [faultsWith({ serverErrorShare: 1 }), 500, "api_error"],
    ] as const) {
      const faulty = await startFixtureModel({ faults, reply: () => ({ text: "unused" }) })
      try {
        const response = await postAnthropic(faulty.baseUrl, { stream: true })
        expect(response.status).toBe(status)
        if (status === 429) expect(response.headers.get("retry-after")).toBe("3")
        expect(await response.json()).toEqual({
          type: "error",
          error: { type, message: expect.any(String) },
        })
      } finally {
        await faulty.close()
      }
    }

    const fast = profileNamed("synthetic-fast")
    const cutting = await startFixtureModel({
      latencyProfile: fast,
      faults: faultsWith({ cutShare: 1 }),
      seed: 2,
      reply: () => ({ text: "a reply long enough to split into sixteen pieces or so" }),
    })
    try {
      const plan = planRequest(fast, faultsWith({ cutShare: 1 }), 2, 0)
      const streamed = await readUntilBroken(await postAnthropic(cutting.baseUrl, { stream: true }))
      expect(streamed.broke).toBe(true)
      const events = eventsOf(streamed.text)
      expect(textDeltas(events)).toHaveLength(cutAfter(plan))
      expect(events.map(([name]) => name)).not.toContain("message_stop")
    } finally {
      await cutting.close()
    }
  })

  it("listens where it is told and gives a loopback base URL", async () => {
    const model = await startFixtureModel({ host: "0.0.0.0", reply: () => ({ text: "hi" }) })
    try {
      expect(model.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/)
      expect((await fetch(`${model.baseUrl}/models`)).status).toBe(200)
    } finally {
      await model.close()
    }
  })
})
