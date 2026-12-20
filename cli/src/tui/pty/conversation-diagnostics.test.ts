/** @jest-environment node */
/**
 * Where input latency goes, measured in a real terminal.
 *
 * `/doctor` reports how long a key waits for its frame, how many keys wait,
 * and how long the UI thread spends in each phase that can hold a frame back
 * (`runtime/render-diagnostics.ts`). Those figures only mean something if they
 * are recorded while the app is under real load, so this drives a long
 * streaming answer through the shipped App in a PTY and, while it streams,
 * types, resizes, stops the turn with Esc, and starts the next one. Every
 * interaction must keep working, `/doctor` must show the phases, and the
 * snapshot the fixture writes on exit must be populated, sane, and free of
 * anything the user typed or the agent said.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { nodePtyAvailable } from "./node-pty-harness"
import { runConversation, type ConversationSession } from "./conversation-driver"
import type { ScenarioStep } from "./scenario"
import type { TuiRenderDiagnostics } from "../runtime/render-diagnostics"

const maybe = nodePtyAvailable() ? describe : describe.skip

/** A long Markdown answer streamed one line every 20ms: headings, list items,
 * inline emphasis and code, so every delta is tokenized and laid out again. */
function streamedMarkdown(prefix: string, lines: number): ScenarioStep[] {
  return Array.from({ length: lines }, (_, i): ScenarioStep[] => [
    {
      kind: "text",
      delta:
        i % 10 === 0
          ? `\n## ${prefix} section ${i}\n\n`
          : `- ${prefix} item ${i} with **bold** and \`code\`\n`,
    },
    { kind: "delay", ms: 20 },
  ]).flat()
}

const FIRST_TAIL = "final stretch of the first answer"
const SECOND_TAIL = "end of the second answer"
const STALL_MS = 200

/** The screen row that starts with `label`, whatever column the panel sits at. */
function rowOf(session: ConversationSession, label: string): string {
  const row = session.rows().find((line) => line.includes(label)) ?? ""
  return row.slice(row.indexOf(label) + label.length).trim()
}

const DURATIONS = /^p50 \d+\.\dms · p95 \d+\.\dms · max \d+\.\dms \(n=\d+\)/

maybe("conversation: input latency diagnostics", () => {
  jest.setTimeout(240_000)

  it("keeps typing, Esc, the next turn and resizes working through a long stream and records every phase", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cognia-diagnostics-"))
    const snapshotPath = join(dir, "diagnostics.json")
    try {
      const result = await runConversation(
        {
          geometry: { columns: 100, rows: 30 },
          timeoutMs: 150_000,
          env: { COGNIA_PTY_DIAGNOSTICS: snapshotPath },
          scenario: {
            turns: [
              {
                steps: [
                  ...streamedMarkdown("first", 250),
                  { kind: "text", delta: `\n${FIRST_TAIL}\n` },
                  // Open until Esc, however long the keystrokes above took.
                  { kind: "hold" },
                ],
              },
              {
                steps: [
                  ...streamedMarkdown("second", 60),
                  // A synchronous block mid-stream: the long-task sampler has
                  // to see it and charge it to no named phase.
                  { kind: "stall", ms: STALL_MS },
                  ...streamedMarkdown("later", 60),
                  { kind: "text", delta: `\n${SECOND_TAIL}\n` },
                ],
              },
            ],
          },
        },
        async (session) => {
          await session.send("write a long answer")
          await session.waitForText("first item 3")
          // Typing and resizing while the answer is still streaming.
          await session.type("typed while streaming")
          expect(session.flat()).not.toContain(FIRST_TAIL)
          await session.resize(72, 22)
          expect(session.flat()).not.toContain(FIRST_TAIL)
          await session.raw("\u0015")
          await session.waitForNoText("typed while streaming")
          // The stream went on through all of it.
          await session.waitForText(FIRST_TAIL)
          await session.press("escape")
          await session.waitForText("Turn stopped by user")
          await session.waitForTurnEnd(1)

          // The session recovers: the next turn streams to its end, through a
          // stall, a resize and more typing.
          await session.send("carry on")
          await session.waitForText("second item 5")
          await session.resize(100, 30)
          await session.type("still typing")
          await session.waitForText(SECOND_TAIL)
          await session.waitForTurnEnd(2)
          await session.raw("\u0015")
          await session.waitForNoText("still typing")

          // `/doctor` shows where the time went. Tall enough for the panel.
          await session.resize(110, 80)
          await session.type("/doctor")
          // The palette lists `/doctor` too: wait for the composer's own row,
          // or the Enter can land in the same read as the last letters.
          await session.waitFor((screen) =>
            screen.split("\n").some((row) => row.includes("/doctor") && row.includes("█"))
          )
          await session.press("enter")
          // The footer is drawn last: once it is on screen the whole panel is,
          // not just the PTY chunk that carried the heading.
          await session.waitForText("Input and output timing")
          await session.waitForText("esc/q close")
          expect(rowOf(session, "Latency")).toMatch(/^\d+\.\dms render p95/)
          expect(rowOf(session, "Input to frame")).toMatch(DURATIONS)
          expect(rowOf(session, "Input queue")).toMatch(
            /^depth p95 \d+ · max \d+ · \d+ not echoed within 2s/
          )
          expect(rowOf(session, "Key handlers")).toMatch(DURATIONS)
          expect(rowOf(session, "Markdown")).toMatch(DURATIONS)
          expect(rowOf(session, "Terminal write")).toMatch(DURATIONS)
          expect(rowOf(session, "Frame size")).toMatch(/^p95 [\d.]+ \w+ · max [\d.]+ \w+ · /)
          expect(rowOf(session, "Long tasks")).toMatch(
            /^\d+ over 50\.0ms · max \d+\.\dms · .*other \d+/
          )
          await session.press("escape")
          await session.waitForNoText("Input and output timing")
        }
      )

      expect(result.record.prompts).toEqual(["write a long answer", "carry on"])
      expect(result.record.aborted).toBe(1)
      expect(result.modesAtExit).toEqual({ altScreen: false, cursorVisible: true, mouse: [] })

      const raw = readFileSync(snapshotPath, "utf8")
      const snapshot = JSON.parse(raw) as TuiRenderDiagnostics
      // The driver sends the next letter as soon as the screen shows the text
      // so far, so a letter the screen already happened to show can share a
      // read with the next one: one arrival, one echo. At least half the
      // letters typed arrive on their own.
      const typed = "typed while streaming".length + "carry on".length + "still typing".length
      const reads = Math.floor(typed / 2)
      expect(snapshot.input.echoMs!.count).toBeGreaterThanOrEqual(reads)
      expect(snapshot.input.echoMs!.p50).toBeGreaterThan(0)
      expect(snapshot.input.echoMs!.p50).toBeLessThan(1_000)
      expect(snapshot.input.echoMs!.max).toBeLessThanOrEqual(snapshot.input.echoTimeoutMs)
      expect(snapshot.input.queueDepth!.max).toBeGreaterThanOrEqual(1)
      expect(snapshot.input.handlerMs!.count).toBeGreaterThanOrEqual(reads)
      expect(snapshot.renderDurationMs!.count).toBeGreaterThan(0)
      // Hundreds of streamed lines are hundreds of frames.
      expect(snapshot.phases.markdownMs!.count).toBeGreaterThan(0)
      expect(snapshot.phases.terminalWriteMs!.count).toBeGreaterThan(100)
      expect(snapshot.phases.terminalWriteBytes!.total).toBeGreaterThan(50_000)
      expect(snapshot.phases.terminalWriteBytes!.max).toBeLessThan(1_000_000)
      // The stall was seen, about as long as it was, and charged to no phase.
      expect(snapshot.longTasks.monitored).toBe(true)
      expect(snapshot.longTasks.byPhase.other).toBeGreaterThanOrEqual(1)
      expect(snapshot.longTasks.durationMs!.max).toBeGreaterThanOrEqual(STALL_MS - 50)
      // Durations and counts only: nothing typed, streamed or on disk.
      for (const content of [
        "typed while streaming",
        "still typing",
        "carry on",
        "write a long answer",
        "first item",
        FIRST_TAIL,
        SECOND_TAIL,
        "doctor",
        dir,
      ]) {
        expect(raw).not.toContain(content)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
