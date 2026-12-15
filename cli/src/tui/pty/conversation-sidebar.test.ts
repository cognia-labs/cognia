/** @jest-environment node */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { nodePtyAvailable } from "./node-pty-harness"
import { runConversation, type ConversationSession } from "./conversation-driver"

async function sidebar(session: ConversationSession) {
  await session.raw("\x18")
  await session.raw("\x05")
}

const terminal = nodePtyAvailable() ? describe : describe.skip
terminal("session sidebar", () => {
  jest.setTimeout(150_000)

  it("keeps a draft through focus, a new session, switching back and a narrow resize", async () => {
    const result = await runConversation(
      { geometry: { columns: 132, rows: 32 }, scenario: {} },
      async (session) => {
        await session.send("first-question")
        await session.waitForTurnEnd(1)
        await session.type("my-draft")
        await sidebar(session)
        await session.waitForText("by project", { timeoutMs: 5000 })
        await session.raw("n")
        await session.waitForText("New session")
        await session.waitForNoText("my-draft")
        await session.type("second-draft")
        await session.waitForText("second-draft")
        await sidebar(session)
        await session.waitForText("n New")
        await session.raw("/")
        await session.waitForText("Search /")
        await session.raw("first-question")
        await session.waitForText("Search /first-question")
        await session.press("enter")
        await session.waitForText("my-draft")
        expect(session.screen()).not.toContain("second-draft")
        await session.resize(70, 24)
        await session.waitForNoText("by project")
        await session.resize(132, 32)
        await session.waitForText("by project")
        await session.press("enter")
        await session.waitForTurnEnd(2)
      }
    )
    expect(result.record.prompts).toEqual(["first-question", "my-draft"])
    expect(result.modesAtExit.altScreen).toBe(false)
  })

  it("finds an unread result and switches back to a compact list and an untouched draft", async () => {
    const result = await runConversation(
      {
        geometry: { columns: 132, rows: 26 },
        scenario: {
          turns: [
            {
              steps: [
                { kind: "delay", ms: 2500 },
                { kind: "text", delta: "background-answer" },
              ],
            },
          ],
        },
      },
      async (session) => {
        await session.send("background-task")
        await sidebar(session)
        await session.waitForText("n New")
        await session.raw("n")
        await session.waitForText("New session")
        await session.type("keep-this-draft")
        await session.waitForText("Unread 1")
        expect(session.screen()).not.toContain("background-answer")
        await sidebar(session)
        await session.waitForText("n New")
        await session.raw("?")
        await session.waitForText("b Previous session")
        await session.raw("?")
        await session.waitForText("Ready")
        await session.raw("c")
        await session.waitForText("compact")
        await session.waitForNoText("Ready")
        await session.raw("u")
        await session.waitForText("Pinned 0")
        await session.press("enter")
        await session.waitForText("background-answer")
        await session.waitForNoText("Unread 1")
        expect(session.screen()).not.toContain("keep-this-draft")
        await sidebar(session)
        await session.waitForText("n New")
        await session.raw("b")
        await session.waitForText("keep-this-draft")
        await session.waitForText("compact")
        expect(session.screen()).not.toContain("Ready")
        expect(session.screen()).not.toContain("background-answer")
      }
    )
    expect(result.record.prompts).toEqual(["background-task"])
  })

  it("leaves a permission pending while another session completes its own turn", async () => {
    const result = await runConversation(
      {
        geometry: { columns: 132, rows: 32 },
        scenario: {
          turns: [
            {
              steps: [
                {
                  kind: "ask-permission",
                  toolName: "bash",
                  input: { command: "chmod +x deploy.sh" },
                },
                { kind: "text", delta: "original-response" },
              ],
            },
            { steps: [{ kind: "text", delta: "second-response" }] },
          ],
        },
      },
      async (session) => {
        await session.send("pending-request")
        await session.waitForText("Allow bash?")
        await sidebar(session)
        await session.waitForText("Needs you 1")
        await session.raw("n")
        await session.waitForText("New session")
        await session.waitForNoText("Allow bash?")
        await session.send("other-request")
        await session.waitForText("second-response")
        await session.waitForText("Needs you 1")
        await sidebar(session)
        await session.waitForText("n New")
        await session.press("tab")
        await session.waitForText("Running 0")
        await session.press("enter")
        await session.waitForText("Allow bash?")
        expect(session.screen()).not.toContain("second-response")
        await session.press("enter")
        await session.waitForText("original-response")
      }
    )
    expect(result.record.prompts).toEqual(["pending-request", "other-request"])
    expect(result.record.decisions).toEqual([{ toolName: "bash", decision: { decision: "allow" } }])
  })

  it("inspects a recent session and returns to a pending request without answering it", async () => {
    const result = await runConversation(
      {
        geometry: { columns: 120, rows: 26 },
        scenario: {
          turns: [
            {
              steps: [
                {
                  kind: "ask-permission",
                  toolName: "bash",
                  input: { command: "chmod +x deploy.sh" },
                },
                { kind: "text", delta: "request-complete" },
              ],
            },
          ],
        },
      },
      async (session) => {
        await session.send("review-later")
        await session.waitForText("Allow bash?")
        await sidebar(session)
        await session.waitForText("n New")
        await session.raw("n")
        await session.waitForText("New session")
        await session.waitForNoText("Allow bash?")
        await session.type("pending-draft")
        await sidebar(session)
        await session.waitForText("n New")
        await session.raw("s")
        await session.waitForText("Recent")
        await session.raw("i")
        await session.waitForText("Session details")
        await session.waitForText("Updated")
        await session.waitForText("pending-draft")
        expect(session.screen()).toContain("Session details")
        await session.raw("i")
        await session.waitForText("review-later")
        await session.raw("w")
        await session.waitForText("Allow bash?")
        expect(session.screen()).toContain("Recent")
        expect(session.screen()).not.toContain("request-complete")
        await session.press("enter")
        await session.waitForText("request-complete")
      }
    )
    expect(result.record.prompts).toEqual(["review-later"])
    expect(result.record.decisions).toEqual([{ toolName: "bash", decision: { decision: "allow" } }])
  })

  it("opens via the slash command and restores a history row with a mouse click", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "sidebar-history-"))
    try {
      fs.mkdirSync(path.join(home, "sessions"))
      fs.writeFileSync(
        path.join(home, "sessions", "saved.jsonl"),
        [
          { ts: 1, role: "user", content: "saved-question" },
          { ts: 2, role: "assistant", content: "history-reply" },
        ]
          .map((entry) => JSON.stringify(entry))
          .join("\n")
      )
      await runConversation(
        {
          home,
          cwd: home,
          geometry: { columns: 120, rows: 26 },
          scenario: { config: { mouse: "scroll" } },
        },
        async (session) => {
          await session.type("/sidebar on")
          await session.waitForText("› /sidebar on")
          await session.press("enter")
          await session.waitForText("saved-question")
          const row = session.rows().findIndex((line) => line.includes("saved-question"))
          await session.raw("\x1b[<0;6;" + (row + 1) + "M")
          await session.waitForText("history-reply")
          await session.waitForText("Focus sessions")
          await sidebar(session)
          await session.waitForText("n New")
          await session.raw("q")
          await session.waitForNoText("by project")
          await session.waitForText("history-reply")
          expect(session.modes().altScreen).toBe(true)
        }
      )
      expect(JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8")).sidebar).toBe(
        false
      )
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
})
