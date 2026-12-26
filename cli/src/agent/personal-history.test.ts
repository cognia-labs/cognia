/** @jest-environment node */
jest.mock("@/lib/execution/personal-visibility", () => ({
  preparePersonalHistory: jest.fn(),
}))
jest.mock("../db/bootstrap", () => ({ ensureCliDb: jest.fn() }))
jest.mock("@/lib/execution/acting-authority", () => ({
  startToolExecutionRun: jest.fn(async () => ({ id: "host-run" })),
  finishToolExecutionRun: jest.fn(),
}))
jest.mock("@/lib/execution/personal-marks", () => ({ addPersonalMarksToRun: jest.fn() }))
jest.mock("@/lib/ai/agent/execution/run-and-capture", () => ({
  runAndCaptureAssistantReply: jest.fn(),
}))

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { SendOptions } from "@cognia/agent-config-types"
import { preparePersonalHistory } from "@/lib/execution/personal-visibility"
import { runAndCaptureAssistantReply } from "@/lib/ai/agent/execution/run-and-capture"
import { finishToolExecutionRun } from "@/lib/execution/acting-authority"
import { addPersonalMarksToRun } from "@/lib/execution/personal-marks"
import { ensureCliDb } from "../db/bootstrap"
import {
  assertNoPersonalTranscript,
  captureCliReply,
  createTurnHistory,
  prepareCliPersonalHistory,
  prepareCliPersonalMessages,
  readCanonicalTranscript,
  rebuildCliPersonalHistory,
} from "./personal-history"
import {
  realTranscriptFs,
  sessionTranscriptPath,
  readTranscriptTail,
  truncateTranscriptToUserTurns,
  writeTranscript,
  readTranscript,
  appendTranscript,
  createTransientTranscriptFs,
} from "./transcript"

const HOME = "/home/u/.cognia"

describe("CLI canonical personal history", () => {
  it("uses a real Host run for egress and retains marks from imported history", async () => {
    const mark = { person: { kind: "local-person" }, source: "integration-user", markedAt: 10 }
    const options = { execution: { identity: { runId: "event-only" } } } as SendOptions
    const capture = jest.mocked(runAndCaptureAssistantReply)
    capture.mockResolvedValueOnce({ text: "ready" } as Awaited<
      ReturnType<typeof runAndCaptureAssistantReply>
    >)
    await captureCliReply(
      HOME,
      [{ role: "user", ts: 1, content: "prior", metadata: { personalMarks: [mark] } }],
      "s",
      "hi",
      options
    )
    expect(addPersonalMarksToRun).toHaveBeenCalledWith(
      { sessionId: "s", executionRunId: "host-run" },
      [mark]
    )
    expect(capture).toHaveBeenCalledWith(
      "s",
      "hi",
      options,
      expect.objectContaining({
        outboundPolicy: expect.objectContaining({ executionRunId: "host-run" }),
      })
    )
    expect(finishToolExecutionRun).toHaveBeenLastCalledWith("host-run", false)
  })
  it("returns the reply when the run cannot be closed", async () => {
    jest
      .mocked(runAndCaptureAssistantReply)
      .mockResolvedValueOnce({ text: "ready" } as Awaited<
        ReturnType<typeof runAndCaptureAssistantReply>
      >)
    jest.mocked(finishToolExecutionRun).mockRejectedValueOnce(new Error("store taken over"))
    await expect(captureCliReply(HOME, [], "s", "hi", {} as SendOptions)).resolves.toEqual({
      text: "ready",
    })
  })
  it("refuses to hand a conversation with personal content to another program", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-personal-"))
    try {
      appendTranscript(home, "s", { role: "user", ts: 1, content: "plain" })
      await expect(assertNoPersonalTranscript(home, "s")).resolves.toBeUndefined()
      appendTranscript(home, "s", {
        role: "assistant",
        ts: 2,
        content: "from my mail",
        metadata: {
          personalMarks: [
            { person: { kind: "local-person" }, source: "integration-user", markedAt: 2 },
          ],
        },
      })
      await expect(assertNoPersonalTranscript(home, "s")).rejects.toThrow()
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
  it("closes the Host run if capture fails or is cancelled", async () => {
    const capture = jest.mocked(runAndCaptureAssistantReply)
    for (const signal of [undefined, AbortSignal.abort()]) {
      capture.mockRejectedValueOnce(new Error("interrupted"))
      await expect(captureCliReply(HOME, [], "s", "hi", {}, { signal })).rejects.toThrow(
        "interrupted"
      )
      expect(finishToolExecutionRun).toHaveBeenLastCalledWith(
        "host-run",
        signal ? "cancelled" : true
      )
    }
  })
  it("reads canonical rows in linear size, without expanding provider snapshots", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "history-canonical-"))
    try {
      const history = createTurnHistory(home, "s")
      await history.prepare()
      const messages: { role: string; content: string }[] = []
      for (let t = 0; t < 120; t++) {
        const user = { role: "user" as const, content: "question " + t }
        messages.push(user, { role: "assistant", content: "answer ".repeat(50) + t })
        appendTranscript(home, "s", user, history.fs)
        appendTranscript(
          home,
          "s",
          {
            role: "assistant",
            content: "answer " + t,
            meta: {
              model: "m",
              runtimeHistory: { runtime: "ai-sdk", version: 1, provider: "demo", messages },
            },
          },
          history.fs
        )
      }
      const stored = Buffer.byteLength(fs.readFileSync(sessionTranscriptPath(home, "s"), "utf8"))
      const rows = readCanonicalTranscript(home, "s")
      expect(rows).toHaveLength(240)
      expect(rows.at(-1)).toMatchObject({ role: "assistant", content: "answer 119" })
      expect(rows.at(-1)?.meta).toMatchObject({
        model: "m",
        runtimeHistory: { runtime: "ai-sdk", provider: "demo" },
      })
      for (const row of rows) {
        const runtime = row.meta?.runtimeHistory as Record<string, unknown> | undefined
        expect(runtime?.messages).toBeUndefined()
        expect(runtime?.addedMessages).toBeUndefined()
      }
      // The expanded form repeats the conversation on every reply: n² bytes.
      expect(Buffer.byteLength(JSON.stringify(rows))).toBeLessThan(stored)
      expect(Buffer.byteLength(JSON.stringify(readTranscript(home, "s")))).toBeGreaterThan(
        stored * 20
      )
      const prepared = await prepareCliPersonalHistory(home, "s")
      expect(prepared.entries).toEqual(rows)
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("writes growing provider snapshots once, resumes across restarts and rewinds losslessly", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "history-growth-"))
    try {
      const file = sessionTranscriptPath(home, "s")
      const messages: { role: string; content: string }[] = []
      for (let batch = 0; batch < 2; batch++) {
        const history = createTurnHistory(home, "s")
        await history.prepare()
        for (let t = batch * 20; t < (batch + 1) * 20; t++) {
          const user = { role: "user" as const, content: "问题 " + t }
          const answer = { role: "assistant" as const, content: "reply " + t }
          messages.push(user, { ...answer, content: "abc汉字".repeat(100) + t })
          appendTranscript(home, "s", user, history.fs)
          appendTranscript(
            home,
            "s",
            {
              ...answer,
              meta: {
                runtimeHistory: { runtime: "ai-sdk", version: 1, provider: "demo", messages },
              },
            },
            history.fs
          )
        }
      }
      const stored = fs.readFileSync(file, "utf8")
      expect(Buffer.byteLength(stored)).toBeLessThan(
        Buffer.byteLength(JSON.stringify(messages)) * 2
      )
      expect(readTranscriptTail(home, "s").latestAssistant?.meta?.runtimeHistory).toMatchObject({
        version: 1,
        messages,
      })
      const entries = readTranscript(home, "s")
      expect(entries[3].meta?.runtimeHistory).toMatchObject({ messages: messages.slice(0, 4) })
      expect(entries.at(-1)?.meta?.runtimeHistory).toMatchObject({ messages })
      truncateTranscriptToUserTurns(home, "s", 19)
      expect(readTranscriptTail(home, "s").latestAssistant?.meta?.runtimeHistory).toMatchObject({
        messages: messages.slice(0, 38),
      })
      expect(fs.statSync(file).size).toBeLessThan(Buffer.byteLength(stored))
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("reuses canonical rows across appends, rechecking visibility and invalidating on rewrite", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "turn-history-"))
    const read = jest.spyOn(realTranscriptFs, "read")
    try {
      const history = createTurnHistory(home, "s")
      appendTranscript(home, "s", { role: "user", content: "one" })
      expect((await history.prepare()).messages).toHaveLength(1)
      appendTranscript(
        home,
        "s",
        { role: "assistant", content: "two", meta: { runtimeHistory: { messages: ["opaque"] } } },
        history.fs
      )
      const prepared = await history.prepare()
      expect(prepared.messages.map((m) => m.content)).toEqual(["one", "two"])
      expect(JSON.stringify(prepared.messages)).not.toContain("opaque")
      expect(read).toHaveBeenCalledTimes(1)
      expect(readTranscript(home, "s")[1].meta?.runtimeHistory).toEqual({ messages: ["opaque"] })
      writeTranscript(home, "s", [
        {
          role: "user",
          content: "three",
          ts: 2,
          metadata: {
            personalMarks: [{ person: { kind: "local-person" }, source: "lark-user", markedAt: 1 }],
          },
        },
      ])
      const rewritten = await history.prepare()
      expect(rewritten.messages).toHaveLength(1)
      expect(rewritten.messages[0].content).toMatch(/^\[Withheld:/)
    } finally {
      read.mockRestore()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
  it("withholds portable marked records without a Host database and keeps stable legacy ids", async () => {
    const fs = createTransientTranscriptFs()
    appendTranscript(
      HOME,
      "s",
      {
        role: "assistant",
        content: "PRIVATE_SNIPPET",
        parts: [{ type: "text", text: "PRIVATE_TOOL_TITLE" }],
        metadata: {
          personalMarks: [{ person: { kind: "local-person" }, source: "lark-user", markedAt: 1 }],
        },
      },
      fs,
      10
    )
    const first = await prepareCliPersonalHistory(HOME, "s", fs)
    const second = await prepareCliPersonalHistory(HOME, "s", fs)
    expect(first.messages[0].content).toMatch(/^\[Withheld:/)
    expect(JSON.stringify(first.messages)).not.toContain("PRIVATE_")
    expect(first.withheldMessageIds).toEqual(["cli:0:10"])
    expect(second.visibilityDigest).toBe(first.visibilityDigest)
    expect(first.entries[0].content).toBe("PRIVATE_SNIPPET")
    expect(preparePersonalHistory).not.toHaveBeenCalled()
  })

  it("uses the Host reader resolution when a Host database exists and never swallows its failure", async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "indexedDB")
    Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: {} })
    const order: string[] = []
    jest.mocked(ensureCliDb).mockImplementationOnce(async () => {
      order.push("open store")
      return {} as Awaited<ReturnType<typeof ensureCliDb>>
    })
    jest.mocked(preparePersonalHistory).mockImplementationOnce(async () => {
      order.push("read")
      return { messages: [], visibilityDigest: "d", withheldMessageIds: [], readers: [] }
    })
    try {
      // `resume` gets here before any turn opened the CLI's store.
      await prepareCliPersonalMessages("s", [], HOME)
      expect(order).toEqual(["open store", "read"])
      expect(ensureCliDb).toHaveBeenLastCalledWith({ home: HOME })
      jest
        .mocked(preparePersonalHistory)
        .mockRejectedValueOnce(new Error("Host binding unavailable"))
      await expect(
        prepareCliPersonalHistory(HOME, "s", createTransientTranscriptFs())
      ).rejects.toThrow("Host binding unavailable")
      expect(preparePersonalHistory).toHaveBeenCalledWith("s", [])
    } finally {
      if (original) Object.defineProperty(globalThis, "indexedDB", original)
      else Reflect.deleteProperty(globalThis, "indexedDB")
    }
  })
})

describe("CLI runtime rebuild", () => {
  const canonical = [
    { role: "assistant" as const, content: "[Withheld: personal content of owner]" },
  ]

  it("clears every native resume selector and replays only filtered canonical text", () => {
    const options: SendOptions = {
      provider: "anthropic",
      resumeSessionId: "stale-sdk",
      forkFromSessionId: "stale-fork",
      claudeAgentSdk: { version: 1, sessionId: "stale-nested", continue: true },
    }
    rebuildCliPersonalHistory(options, canonical, "base instructions")
    expect(options.resumeSessionId).toBeUndefined()
    expect(options.forkFromSessionId).toBeUndefined()
    expect(options.claudeAgentSdk?.sessionId).toBeUndefined()
    expect(options.claudeAgentSdk?.continue).toBeUndefined()
    expect(options.initialConversation).toEqual([])
    expect(options.appendSystemPrompt).toBe(
      "base instructions\n\n[Conversation history]\n\nassistant: [Withheld: personal content of owner]"
    )
    rebuildCliPersonalHistory(options, canonical, "base instructions")
    expect(options.appendSystemPrompt?.match(/Conversation history/g)).toHaveLength(1)
  })

  it("replaces AI SDK runner state with filtered canonical messages", () => {
    const options: SendOptions = {
      provider: "deepseek",
      initialConversation: [{ role: "assistant", content: "STALE_PRIVATE_TOOL_RESULT" }],
    }
    rebuildCliPersonalHistory(options, canonical, undefined)
    expect(options.initialConversation).toEqual(canonical)
    expect(JSON.stringify(options)).not.toContain("STALE_PRIVATE")
  })
})
