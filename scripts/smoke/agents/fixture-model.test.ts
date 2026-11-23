/** @jest-environment node */
import { readFileSync } from "node:fs"
import path from "node:path"

import { NO_FAULTS, cutAfter, planRequest, planTokens } from "../../load/lib/profile.ts"
import type { ProviderFaults, ProviderProfile } from "../../load/lib/scenario.ts"
import { completionBody, completionChunks, splitText, startFixtureModel } from "./fixture-model"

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
})
