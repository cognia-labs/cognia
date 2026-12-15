/** @jest-environment node */
/**
 * Batch F: how the conversation behaves as a TERMINAL program.
 *
 * Geometry, resizing mid-stream, wide characters, scrollback keys, and what the
 * shell gets back at the end. These are the failures a unit test cannot see:
 * they are about columns and rows, not about state.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { nodePtyAvailable } from "./node-pty-harness"
import { runConversation, type ConversationSession } from "./conversation-driver"

const maybe = nodePtyAvailable() ? describe : describe.skip

/** The fixture's out-of-band lifecycle markers, in the order they were written. */
const markersOf = (session: ConversationSession) =>
  [...session.transcript().matchAll(/\u001b\]777;cognia;([^\u0007]*)\u0007/gu)].map((m) => m[1])
const markerAt = (session: ConversationSession, marker: string) =>
  session.transcript().indexOf(`\u001b]777;cognia;${marker}\u0007`)

/** Poll a condition outside the terminal (a file the stand-in helper writes). */
async function until(condition: () => boolean, what: string, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

/**
 * A stand-in Task Workspace helper, speaking the capture protocol the app uses
 * (`worker/workspace-client.ts`): it observes the turn in place and holds
 * `settle` until the test releases it. The app is pointed at it through
 * COGNIA_TASK_WORKSPACE_HELPER, so a turn can sit between "the backend
 * returned" and "the app committed" for exactly as long as a test needs.
 */
const HELD_CAPTURE_HELPER = `#!/usr/bin/env node
import fs from "node:fs"
import readline from "node:readline"
const release = process.env.COGNIA_TEST_CAPTURE_RELEASE
const log = process.env.COGNIA_TEST_CAPTURE_LOG
const reply = (id, result) => process.stdout.write(JSON.stringify({ id, result }) + "\\n")
const lines = readline.createInterface({ input: process.stdin })
lines.on("line", (line) => {
  const { id, method, params } = JSON.parse(line)
  fs.appendFileSync(log, method + "\\n")
  if (method === "begin") {
    const input = params.input
    reply(id, { runId: input.runId, taskId: input.taskId, isolationKind: "observed", workspaceId: null, executorStopUnconfirmed: false, executionRoot: input.workspaceRoot })
  } else if (method === "settle") {
    const settle = () => (fs.existsSync(release) ? reply(id, []) : setTimeout(settle, 20))
    settle()
  } else reply(id, null)
})
lines.on("close", () => process.exit(0))
`

function heldWorkspaceCapture() {
  const dir = mkdtempSync(join(tmpdir(), "cognia-held-capture-"))
  const helper = join(dir, "task-workspace-helper.mjs")
  const release = join(dir, "release")
  const log = join(dir, "calls.log")
  writeFileSync(helper, HELD_CAPTURE_HELPER, { mode: 0o755 })
  writeFileSync(log, "")
  return {
    env: {
      COGNIA_TASK_WORKSPACE_HELPER: helper,
      COGNIA_TEST_CAPTURE_RELEASE: release,
      COGNIA_TEST_CAPTURE_LOG: log,
    },
    /** The app asked the helper to settle the turn's capture, which it holds. */
    settling: () => readFileSync(log, "utf8").split("\n").includes("settle"),
    release: () => writeFileSync(release, ""),
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  }
}

// The stand-in helper is a script. Windows refuses to spawn a script without a
// shell, and the app spawns the helper without one, so these cases need POSIX.
const posixIt = process.platform === "win32" ? it.skip : it

const GEOMETRIES: Array<[number, number]> = [
  [20, 8],
  [40, 12],
  [80, 24],
  [160, 50],
]

maybe("conversation: terminal behaviour", () => {
  jest.setTimeout(180_000)

  it("keeps the native IME cursor on the CJK draft through arrow keys and resize", async () => {
    const result = await runConversation(
      { scenario: {}, geometry: { columns: 80, rows: 24 }, env: { COGNIA_TUI_CURSOR: "native" } },
      async (session) => {
        const expectCaret = async (offset: number) => {
          await session.waitFor(
            () => {
              const { row, column } = session.cursor()
              const line = session.rows()[row] ?? ""
              const start = line.indexOf("aq中b")
              return session.modes().cursorVisible && start >= 0 && column === start + offset
            },
            { timeoutMs: 4000, describe: "native cursor at draft column " + offset }
          )
        }
        await session.type("aq中b")
        await expectCaret(5)
        await session.press("left")
        await expectCaret(4)
        await session.press("left")
        await expectCaret(2)
        await session.resize(60, 18)
        await expectCaret(2)
        await session.press("right")
        await expectCaret(4)
        await session.raw("X")
        await session.waitForText("aq中Xb")
        await session.press("enter")
        await session.waitForTurnEnd(1)
      }
    )
    expect(result.record.prompts).toEqual(["aq中Xb"])
    expect(result.modesAtExit).toEqual({ altScreen: false, cursorVisible: true, mouse: [] })
  })

  it("preserves printable g/G and routes readline chords through the mounted app", async () => {
    const result = await runConversation({ scenario: {} }, async (session) => {
      await session.type("git")
      await session.waitForText("git█")
      await session.press("down")
      await session.raw("\x01")
      await session.waitForNoText("git█")
      await session.type("X")
      await session.waitForText("Xgit")
      await session.raw("\x05")
      await session.waitForText("Xgit█")
      await session.raw("\x15")
      await session.waitForText("Ask, run /commands")
      await session.type("Git")
      await session.waitForText("Git█")
      await session.press("enter")
      await session.waitForTurnEnd(1)
    })
    expect(result.record.prompts).toEqual(["Git"])
  })

  it("returns from !top on Ctrl+C and accepts another conversation", async () => {
    const result = await runConversation(
      {
        geometry: { columns: 100, rows: 30 },
        scenario: { turns: [{ steps: [{ kind: "text", delta: "reply after top" }] }] },
        timeoutMs: 30_000,
      },
      async (session) => {
        await session.type("!top")
        await session.press("enter")
        await session.waitFor((screen) => /Processes:|Tasks:/.test(screen))
        expect(session.modes().mouse).toEqual([])
        await session.raw("\x03")
        await session.waitFor(
          (screen) => screen.includes("Ask, run /commands") && !/Processes:|Tasks:/.test(screen)
        )
        expect(session.modes().altScreen).toBe(true)
        expect(session.modes().mouse).toContain("1000")
        expect(session.screen()).not.toContain("/analyze to debug")
        await session.send("hello after top")
        await session.waitForText("reply after top")
        await session.waitForTurnEnd(1)
        await session.type("!top")
        await session.press("enter")
        await session.waitFor((screen) => /Processes:|Tasks:/.test(screen))
        await session.raw("\x03")
        await session.waitFor(
          (screen) => screen.includes("Ask, run /commands") && !/Processes:|Tasks:/.test(screen)
        )
        await session.press("ctrlC")
        await session.waitForText("Press Ctrl+C again to exit")
      }
    )
    expect(result.record.prompts).toEqual(["hello after top"])
    expect(result.modesAtExit).toEqual({ altScreen: false, cursorVisible: true, mouse: [] })
  })

  it("keeps pasted image labels inside a narrow composer and sends the correct attachment", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cognia-pasted-image-"))
    const file = join(dir, "屏幕 shot.png")
    writeFileSync(
      file,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP1sAAAAASUVORK5CYII=",
        "base64"
      )
    )
    try {
      const result = await runConversation(
        {
          geometry: { columns: 40, rows: 14 },
          scenario: {
            turns: [{ steps: [{ kind: "text", delta: "image received" }] }],
          },
        },
        async (session) => {
          await session.type("beforeafter")
          for (let i = 0; i < 5; i++) await session.press("left")
          await session.raw(`\x1b[200~"${file}"\x1b[201~`)
          await session.waitForText("before[Image 1]")
          expect(session.screen()).toContain("after")
          expect(session.screen()).not.toContain("shot.png")
          const rows = session.rows()
          const imageRow = rows.findIndex((row) => row.includes("[Image 1]"))
          expect(imageRow).toBeGreaterThan(0)
          expect(imageRow).toBeLessThan(13)
          await session.press("enter")
          await session.waitForText("image received")
          await session.waitForTurnEnd(1)
          await session.waitForText("[Image 1]")
          expect(session.screen()).not.toContain("shot.png")
        }
      )
      // `before@"…"` reads as part of a word, not a file (T15): the sent
      // prompt separates the ref from the word before it.
      expect(result.record.prompts).toEqual([`before @"${file}"after`])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("opens slash submenus and a parameter form without executing a command", async () => {
    const result = await runConversation(
      { geometry: { columns: 100, rows: 30 }, scenario: {}, timeoutMs: 30_000 },
      async (session) => {
        await session.type("/skil")
        await session.waitForText("Enter open")
        await session.waitFor((screen) =>
          screen.split("\n").some((row) => row.includes("/skil") && row.includes("█"))
        )
        await session.press("enter")
        await session.waitForText("/skill › actions")
        expect(session.screen()).not.toContain("panel | list")
        await session.type("create")
        await session.waitForText("❯ create")
        await session.waitForText("/skill create")
        await session.press("enter")
        await session.waitForText("Name*:")
        await session.waitForText("Enter submit · Esc cancel")
        await session.press("escape")
        await session.waitForNoText("Name*:")
        await session.type("composer restored")
        await session.waitForText("composer restored")
      }
    )
    expect(result.record.prompts).toEqual([])
  })

  it("completes a filtered slash subcommand and preserves its typed argument", async () => {
    const result = await runConversation(
      { geometry: { columns: 100, rows: 30 }, scenario: {}, timeoutMs: 30_000 },
      async (session) => {
        await session.type("/skill")
        await session.waitFor((screen) =>
          screen.split("\n").some((row) => row.includes("/skill") && row.includes("█"))
        )
        await session.waitForText("Enter open")
        await session.press("tab")
        await session.waitForText("/skill › actions")
        await session.type("en")
        await session.waitForText("❯ enable")
        await session.waitForText("/skill en")
        await session.press("tab")
        await session.waitFor((screen) =>
          screen.split("\n").some((row) => row.includes("/skill enable") && row.includes("█"))
        )
        await session.type("my-skill-id")
        await session.waitForText("/skill enable my-skill-id")
        await session.press("tab")
        await session.waitForText("/skill enable my-skill-id")
      }
    )
    expect(result.record.prompts).toEqual([])
  })

  it("aligns reasoning effort labels with the slider positions", async () => {
    await runConversation(
      { geometry: { columns: 120, rows: 24 }, scenario: {} },
      async (session) => {
        await session.type("/effort")
        await session.raw("\r")
        await session.waitForText("Reasoning effort")
        await session.raw("5")
        await session.waitForText("maximum reasoning budget")
        const lines = session.screen().split("\n")
        const track = lines.find((line) => line.includes("Faster"))!
        const labels = lines[lines.indexOf(track) + 1]
        expect(labels.indexOf("max") + 1).toBe(track.indexOf("◉"))
      }
    )
  })

  it("supports screen-reader keyboard conversation without alternate screen, mouse capture, or a decorative caret", async () => {
    const result = await runConversation(
      {
        geometry: { columns: 100, rows: 30 },
        scenario: {
          config: { screenReader: true },
          turns: [
            {
              steps: [
                { kind: "text", delta: "reader first segment " },
                { kind: "delay", ms: 200 },
                { kind: "text", delta: "reader completed" },
              ],
            },
            { steps: [{ kind: "text", delta: "reader followup accepted" }] },
          ],
        },
      },
      async (session) => {
        expect(session.modes().altScreen).toBe(false)
        expect(session.modes().mouse).toEqual([])
        await session.send("hello reader")
        await session.waitForText("reader first segment")
        await session.waitForTurnEnd(1)
        await session.waitForText("reader completed")
        await session.send("followup")
        await session.waitForTurnEnd(2)
        await session.waitForText("reader followup accepted")
      }
    )
    expect(result.record.prompts).toEqual(["hello reader", "followup"])
    expect(result.transcript).not.toMatch(/\u001b\[\?(?:1049|1047|47|1000|1002|1003|1006)h/u)
    expect(result.transcript).not.toContain("█")
    expect(result.modesAtExit).toEqual({ altScreen: false, cursorVisible: true, mouse: [] })
  })

  it("browses settings without mutating values, saves explicit edits, and fits the lower panel after resize", async () => {
    const home = mkdtempSync(join(tmpdir(), "cognia-settings-navigation-"))
    const configPath = join(home, "config.json")
    const saved = () => (existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf8")) : {})
    try {
      await runConversation(
        { home, geometry: { columns: 100, rows: 30 }, scenario: { config: { theme: "dark" } } },
        async (session) => {
          await session.type("/settings")
          await session.waitFor((screen) =>
            screen.split("\n").some((row) => row.includes("› /settings") && row.includes("█"))
          )
          await session.press("enter")
          await session.waitForText("[Model & Reasoning]")
          await session.press("tab")
          await session.waitForText("[Appearance]")
          // The focused row: the selection marker, the label, the modified dot
          // (`dark` is not the default theme) right before the value.
          await session.waitForText("❯ Theme •dark")
          await session.waitFor((screen) => {
            const lines = screen.split("\n")
            const bottom = lines.findLastIndex((row) => row.includes("╰") && row.includes("╯"))
            return bottom >= 0 && Boolean(lines[bottom + 1]?.includes("anthropic"))
          })
          const appearanceRows = session.rows()
          const appearanceTop = appearanceRows.findIndex((row) => row.includes("Settings"))
          const borderBottom = appearanceRows.findLastIndex(
            (row) => row.includes("╰") && row.includes("╯")
          )
          expect(borderBottom).toBeGreaterThan(appearanceTop)
          expect(appearanceRows[borderBottom + 1]?.trim()).toBeTruthy()
          await session.press("right")
          await session.waitForText("[Display]")
          await session.press("left")
          await session.waitForText("[Appearance]")
          expect(saved().theme).toBeUndefined()
          await session.press("enter")
          await session.waitForText("Enter save")
          await session.press("right")
          await session.waitForText("‹ light ›")
          expect(saved().theme).toBeUndefined()
          await session.press("escape")
          await session.waitForText("❯ Theme •dark")
          expect(saved().theme).toBeUndefined()
          await session.press("enter")
          await session.waitForText("Enter save")
          await session.press("right")
          await session.waitForText("‹ light ›")
          await session.press("enter")
          // Saved: the edit footer gives way to the browsing footer and the row
          // shows the new value.
          await session.waitForNoText("Enter save")
          await session.waitForText("❯ Theme •light")
          expect(saved().theme).toBe("light")
          await session.press("tab")
          await session.waitForText("[Display]")
          expect(session.rows().findIndex((row) => row.includes("Settings"))).toBeLessThan(
            appearanceTop
          )
          await session.press("down")
          await session.waitForText("❯ Screen reader mode")
          await session.press("down")
          await session.waitForText("❯ Syntax-highlight")
          await session.raw(" ")
          await session.waitFor((screen) =>
            screen
              .split("\n")
              .some((row) => row.includes("Syntax-highlight") && row.includes("[ ]"))
          )
          expect(saved().render.syntaxHighlightInline).toBe(false)
          await session.resize(36, 12)
          // Read the panel only once it is completely re-laid out at the new
          // width: its bottom border, drawn last, fits 36 columns.
          await session.waitFor((screen) => {
            const lines = screen.split("\n")
            return (
              lines.some((row) => row.includes("[Display]")) &&
              lines.some((row) => row.length <= 36 && row.startsWith("╰") && row.endsWith("╯"))
            )
          })
          const resized = session.rows()
          expect(resized.every((row) => row.length <= 36)).toBe(true)
          expect(resized.filter((row) => row.includes("[Display]"))).toHaveLength(1)
          expect(resized.filter((row) => row.includes("Settings"))).toHaveLength(1)
          // The selection survived the resize: still the third Display row,
          // still marked, still showing its modified dot and new value.
          expect(session.flat()).toContain("3/12")
          expect(resized.filter((row) => row.includes("❯"))).toEqual([
            expect.stringMatching(/^│ ❯ Syntax-\S* •\[ \]/u),
          ])
          await session.press("tab")
          await session.waitForText("[Tools & Skills]")
          expect(saved().theme).toBe("light")
        }
      )
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it.each(GEOMETRIES)("holds a whole exchange at %sx%s", async (columns, rows) => {
    await runConversation(
      {
        geometry: { columns, rows },
        scenario: { turns: [{ steps: [{ kind: "text", delta: "a fitted reply" }] }] },
      },
      async (session) => {
        await session.send("hello")
        await session.waitForText("a fitted reply")
        // Nothing may be painted outside the terminal. A row wider than the
        // screen is a row the terminal wraps into the next one, which is how a
        // layout silently eats the composer.
        for (const row of session.rows()) {
          expect(row.length).toBeLessThanOrEqual(columns)
        }
        expect(session.rows().length).toBeLessThanOrEqual(rows)
      }
    )
  })

  it("survives a resize in the middle of a streaming turn", async () => {
    await runConversation(
      {
        geometry: { columns: 100, rows: 30 },
        scenario: {
          turns: [
            {
              steps: [
                { kind: "text", delta: "before the resize " },
                { kind: "delay", ms: 1_200 },
                { kind: "text", delta: "and after it" },
              ],
            },
          ],
        },
      },
      async (session) => {
        await session.send("stream")
        await session.waitForText("before the resize")
        await session.resize(60, 18)
        await session.waitForText("and after it")
        for (const row of session.rows()) expect(row.length).toBeLessThanOrEqual(60)
      }
    )
  })

  it("keeps a wide-character reply inside the terminal", async () => {
    await runConversation(
      {
        geometry: { columns: 40, rows: 14 },
        scenario: {
          turns: [
            {
              steps: [{ kind: "text", delta: "模型已经准备好了，随时可以开始工作。🚀 好的" }],
            },
          ],
        },
      },
      async (session) => {
        await session.send("status")
        await session.waitForText("模型已经准备好了")
        // Every CJK glyph is two columns. Measuring in code units instead lets
        // a row overflow by its own width again.
        for (const row of session.rows()) expect(row.length).toBeLessThanOrEqual(40)
      }
    )
  })

  it("frames a markdown table to the terminal, at every width", async () => {
    const table = [
      "| Model | Context | Note |",
      "| :-- | --: | :-: |",
      "| glm-5.3-flash | 128000 | fast |",
      "| 模型 | 8192 | ok |",
    ].join("\n")
    for (const [columns, rows] of [
      [100, 30],
      [46, 16],
    ] as Array<[number, number]>) {
      await runConversation(
        {
          geometry: { columns, rows },
          scenario: { turns: [{ steps: [{ kind: "text", delta: table }] }] },
        },
        async (session) => {
          await session.send("table")
          // Measure the committed frame. Until the turn is committed the
          // streaming render holds the table back (its header shows as one
          // unframed markdown line), and a slow commit - a workspace capture
          // still settling - leaves that frame on screen long enough for a
          // wait on "Context" alone to read it: zero framed rows.
          await session.waitForTurnEnd(1)
          expect(session.flat()).toContain("Context")
          const framed = session.rows().filter((row) => row.trimStart().startsWith("│ Model"))
          expect(framed.length).toBe(1)
          // The frame's rules and its body rows are the same width, or the
          // columns do not line up with the rule above them.
          const top = session.rows().find((row) => row.includes("┬"))
          expect(top).toBeDefined()
          expect(top!.length).toBe(framed[0].length)
          for (const row of session.rows()) expect(row.length).toBeLessThanOrEqual(columns)
        }
      )
    }
  })

  posixIt(
    "keeps the turn open while a slow workspace capture settles, so a message sent then steers",
    async () => {
      const capture = heldWorkspaceCapture()
      try {
        const result = await runConversation(
          {
            geometry: { columns: 100, rows: 30 },
            env: capture.env,
            scenario: {
              turns: [
                { steps: [{ kind: "text", delta: "first reply" }] },
                { steps: [{ kind: "text", delta: "second reply" }] },
              ],
            },
          },
          async (session) => {
            await session.send("first")
            await session.waitForMarker("TURN-RETURNED 1")
            await session.waitForText("first reply")
            await until(capture.settling, "the app to ask the helper to settle the capture")
            // The backend is done; the capture is not, so the turn is not
            // committed and the fixture must not call it over.
            expect(markersOf(session)).not.toContain("TURN-COMMITTED 1")
            expect(markersOf(session)).not.toContain("TURN-END 1")

            // A message sent now joins the running turn as a steer: queued, not
            // started, and delivered once the turn has committed.
            await session.type("second")
            await session.press("enter")
            await session.waitForText("Queued — will steer the run at the next turn boundary")
            expect(markersOf(session)).not.toContain("TURN-START 2")

            const releasedAt = session.transcript().length
            capture.release()
            await session.waitForTurnEnd(1)
            expect(markerAt(session, "TURN-COMMITTED 1")).toBeGreaterThan(releasedAt)
            await session.waitForTurnEnd(2)
            await session.waitForText("second reply")
          }
        )
        expect(result.record.prompts).toEqual(["first", "By the way (steering): second"])
      } finally {
        capture.dispose()
      }
    }
  )

  posixIt(
    "starts a new turn for a message sent after the turn end, however long the capture took",
    async () => {
      const capture = heldWorkspaceCapture()
      try {
        const result = await runConversation(
          {
            geometry: { columns: 100, rows: 30 },
            env: capture.env,
            scenario: {
              turns: [
                { steps: [{ kind: "text", delta: "first reply" }] },
                { steps: [{ kind: "text", delta: "second reply" }] },
              ],
            },
          },
          async (session) => {
            await session.send("first")
            await session.waitForMarker("TURN-RETURNED 1")
            await until(capture.settling, "the app to ask the helper to settle the capture")
            capture.release()
            await session.waitForTurnEnd(1)
            // Backend returned, then the app committed, then the frame settled.
            const markers = markersOf(session)
            expect(markers.indexOf("TURN-RETURNED 1")).toBeLessThan(
              markers.indexOf("TURN-COMMITTED 1")
            )
            expect(markers.indexOf("TURN-COMMITTED 1")).toBeLessThan(markers.indexOf("TURN-END 1"))

            await session.send("second")
            await session.waitForTurnEnd(2)
            await session.waitForText("second reply")
            expect(session.flat()).not.toContain("Queued — will steer")
          }
        )
        expect(result.record.prompts).toEqual(["first", "second"])
      } finally {
        capture.dispose()
      }
    }
  )

  it("scrolls back through a long transcript and returns to the live tail", async () => {
    const long = Array.from({ length: 60 }, (_, i) => `line ${i + 1} of the answer`).join("\n\n")
    await runConversation(
      {
        geometry: { columns: 80, rows: 20 },
        scenario: { turns: [{ steps: [{ kind: "text", delta: long }] }] },
      },
      async (session) => {
        await session.send("lots")
        await session.waitForText("line 60 of the answer")
        await session.waitForTurnEnd(1)
        await session.press("pageUp")
        // Scrolled up: the tail is off screen and an earlier line is on it.
        await session.waitForNoText("line 60 of the answer")
        await session.press("pageDown")
        await session.waitForText("line 60 of the answer")
        await session.press("pageUp")
        await session.waitForNoText("line 60 of the answer")
        await session.raw("\x1b[F")
        await session.waitForText("line 60 of the answer")
      }
    )
  })

  it("restores the terminal after a resize and an interrupted turn", async () => {
    const result = await runConversation(
      {
        geometry: { columns: 90, rows: 24 },
        scenario: {
          turns: [
            {
              steps: [{ kind: "text", delta: "working" }, { kind: "hold" }],
            },
          ],
        },
      },
      async (session) => {
        await session.send("start")
        await session.waitForText("working")
        await session.resize(70, 20)
        await session.press("escape")
        await session.waitForTurnEnd(1)
      }
    )
    expect(result.modesAtExit).toEqual({ altScreen: false, cursorVisible: true, mouse: [] })
  })
})
