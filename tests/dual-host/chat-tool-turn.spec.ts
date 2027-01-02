import { expect } from "@playwright/test"
import expected from "./expected/chat-tool-turn.json"
import { defineDualHostBehaviour } from "./harness"
import { ledgerDiff } from "./ledger"
import { TOOL_TURN_MARKER, TOOL_TURN_FINAL_TEXT } from "../real-e2e/scenarios/tool-turn.mjs"

defineDualHostBehaviour(
  "a Glob chat turn has the same settled ledger",
  async (host, { page, testInfo }) => {
    await host.openNewChat()
    await host.send(`${TOOL_TURN_MARKER} List cognia-e2e-tool-turn-*.md, then finish.`)
    await host.waitForAssistantText(/\[dual-host\] tool turn (?:complete|failed)/)
    await expect(
      page.getByRole("log").getByText(TOOL_TURN_FINAL_TEXT, { exact: true })
    ).toBeVisible()
    await host.waitForIdle()
    const sessionId = await host.activeSessionId()
    if (host.kind === "web-headless") {
      await expect
        .poll(async () =>
          (await host.readLedger(sessionId)).filter((run) => run.source === "paired-chat")
        )
        .toEqual([
          {
            source: "paired-chat",
            kind: "agent-turn",
            status: "succeeded",
            events: [],
            toolCalls: [],
          },
        ])
    }
    const runs = await host.readLedger(sessionId)
    expect(runs).toHaveLength(host.kind === "web-headless" ? 2 : 1)
    const ledger = runs.filter((run) => run.source !== "paired-chat")
    expect(ledger).toHaveLength(1)
    expect(ledger[0]).toMatchObject({ source: "direct-chat", status: "succeeded" })
    expect(ledger[0].toolCalls).toEqual([{ name: "Glob", status: "completed" }])
    expect(ledger, ledgerDiff(expected, ledger)).toEqual(expected)

    if (host.kind === "web-headless") {
      const evidence = await page.evaluate(async (session) => {
        const paired = (await window.__cogniaReadExecutionRuns!(session)).filter(
          (run) => run.id.startsWith("paired:") && run.sourceId === `work:${run.id}`
        )
        if (paired.length !== 1) throw new Error("Expected one paired Host summary")
        const [summary] = paired
        const detail = (await window.__cogniaE2ECompanion!.call("execution_run_detail", {
          runId: summary.id,
        })) as { run?: typeof summary; events: typeof summary.events }
        const start = detail.events[0]?.payload
        return {
          matches:
            detail.run?.id === summary.id &&
            detail.run?.sessionId === session &&
            detail.run?.sourceId === summary.sourceId,
          status: detail.run?.status,
          ownsEvents: detail.events.every((event) => event.runId === summary.id),
          chatSubmission: start?.surface === "chat" && start.submissionId === summary.sourceId,
          events: detail.events.map((event) => event.type),
        }
      }, sessionId)
      expect(evidence).toEqual({
        matches: true,
        status: "completed",
        ownsEvents: true,
        chatSubmission: true,
        events: ["run.started", "run.completed"],
      })
      testInfo.annotations.push({ type: "brain-ledger", description: "present" })
    }
  }
)
