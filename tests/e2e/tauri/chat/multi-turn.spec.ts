import { randomUUID } from "node:crypto"
import { expect, test } from "../fixtures"
import { expectSavedTurns } from "../../helpers/reopen-conversation"
import { tauriChatHost } from "../../helpers/tauri-chat"
import { gotoTauri } from "../../helpers/tauri-page"
import { setCogniaSettings, waitForTestGlobals } from "../../helpers/db-reset"
import {
  openTeamWelcome,
  pickSkills,
  seedCharacter,
  seedSkill,
  seedTeam,
} from "../../helpers/seed-workflow"
import {
  readAnthropicRequests,
  resetAnthropic,
  setAnthropicScenario,
} from "../../helpers/anthropic-control"

function desktopMarkers() {
  const run = randomUUID().replaceAll("-", "")
  return (turn: number) => `cognia-e2e:desktop:${run}:turn-${turn}`
}

test("@critical desktop chat keeps its model history across turns and reopening", async ({
  page,
}) => {
  test.setTimeout(120_000)
  const host = tauriChatHost(page)
  await host.openNewChat()
  const marker = desktopMarkers()
  const turns = [
    { prompt: `First turn ping ${marker(1)}`, reply: `First reply ${marker(2)}` },
    { prompt: `Second turn pong ${marker(3)}`, reply: `Second reply ${marker(4)}` },
    { prompt: `After reopening ${marker(5)}`, reply: "The conversation continued." },
  ]

  const send = async (index: number) => {
    const { prompt, reply } = turns[index]
    await setAnthropicScenario({ kind: "canned", text: reply })
    await host.send(prompt)
    await expect(page.getByRole("log").getByText(reply, { exact: true })).toBeVisible({
      timeout: 60_000,
    })
    await host.waitForIdle()
    const { hits } = await readAnthropicRequests()
    const current = index * 2 + 1
    const requests = hits.filter((hit) => hit.stream && hit.markers.includes(marker(current)))
    expect(requests).toHaveLength(1)
    expect(requests[0].markers).toEqual(
      expect.arrayContaining(Array.from({ length: current }, (_, i) => marker(i + 1)))
    )
  }

  try {
    await send(0)
    const sessionId = await host.activeSessionId()
    await send(1)
    expect(await host.activeSessionId()).toBe(sessionId)
    const completed = { source: "direct-chat", status: "succeeded" }
    await expect.poll(() => host.readLedger(sessionId)).toMatchObject([completed, completed])

    await gotoTauri(page, `/?session=${encodeURIComponent(sessionId)}`)
    await waitForTestGlobals(page, 30_000, true)
    await expectSavedTurns(page, sessionId, turns.slice(0, 2))
    expect(await host.readLedger(sessionId)).toHaveLength(2)

    await send(2)
    expect(await host.activeSessionId()).toBe(sessionId)
    await expect
      .poll(() => host.readLedger(sessionId))
      .toMatchObject([completed, completed, completed])
    await expectSavedTurns(page, sessionId, turns)
  } finally {
    await resetAnthropic()
  }
})

test("@critical group chat sends picked skill instructions to the member for one turn only", async ({
  page,
}) => {
  const host = tauriChatHost(page)
  await host.openNewChat()
  const marker = desktopMarkers()
  const characterId = await seedCharacter(page, {
    name: "Release reviewer",
    systemPrompt: `Review this deployment. ${marker(4)}`,
  })
  const name = "Deployment review"
  const teamId = await seedTeam(page, { name, members: [{ characterId }] })
  const skill = "Release checklist"
  await seedSkill(page, { name: skill, body: `Check deployment evidence. ${marker(3)}` })
  await setCogniaSettings(page, { conversationSidebar: { groupBy: "none" } })
  await openTeamWelcome(page, teamId, name)
  await expect(page.getByTestId("welcome-room-scope")).toContainText(name)
  await pickSkills(page, skill)
  try {
    const turns = [
      { prompt: "Review this deployment", reply: "The release desk finished its review." },
      { prompt: "What is left?", reply: "One item remains with the release desk." },
    ]
    for (const [index, { prompt, reply }] of turns.entries()) {
      await setAnthropicScenario({ kind: "canned", text: reply })
      const id = marker(index + 1)
      await host.send(`${prompt} ${id}`)
      await expect(page.getByRole("log").getByText(reply, { exact: true })).toBeVisible({
        timeout: 60_000,
      })
      await expect(page.getByTestId("composer-stop")).toHaveCount(0)
      const { hits } = await readAnthropicRequests()
      const requests = hits.filter(
        (hit) => hit.stream && hit.markers.includes(id) && hit.markers.includes(marker(4))
      )
      expect(requests.map((hit) => hit.markers.includes(marker(3)))).toEqual([index === 0])
    }
    const sessionId = await host.activeSessionId()
    await gotoTauri(page, `/?session=${encodeURIComponent(sessionId)}`)
    await waitForTestGlobals(page, 30_000, true)
    for (const turn of turns) {
      await expect(page.getByRole("log").getByText(turn.reply, { exact: true })).toBeVisible()
    }
  } finally {
    await resetAnthropic()
  }
})
