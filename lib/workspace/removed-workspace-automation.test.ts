/** @jest-environment jsdom */

import "fake-indexeddb/auto"

import { installBot, listBotInstallations, updateBotInstallation } from "@/lib/db/bot-installations"
import { readForResolution, updateConversationConfigSection } from "@/lib/db/conversation-overrides"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import {
  holdAutoReplies,
  listAutoReplies,
  listWorkspaceBots,
  moveWorkspaceBots,
} from "./removed-workspace-automation"

beforeEach(setupDbTestFixture())

function bot(definitionId: string, projectId: string) {
  return installBot({
    definitionId,
    definitionSource: "plugin",
    pinnedVersion: "1.0.0",
    scope: { kind: "workspace", workspaceId: projectId },
  })
}

const chat = (id: string, key?: string) => ({
  id,
  ...(key
    ? { platformBinding: { adapterId: "lark", conversationKey: key } as never }
    : { platformBinding: undefined }),
})

describe("a removed workspace's Bots (W04)", () => {
  /** Two that run here, one mirrored from a Host, one that moved to one, one of another workspace. */
  async function bots() {
    const running = await bot("acme:running", "gone")
    const off = await bot("acme:off", "gone")
    await updateBotInstallation(off.id, { status: "disabled" })
    const mirrored = await bot("acme:mirrored", "gone")
    await getDb().botInstallations.update(mirrored.id, { syncedFromHost: true })
    const moved = await bot("acme:moved", "gone")
    await getDb().botInstallations.update(moved.id, {
      owner: { kind: "remote-host", hostId: "h" },
    } as never)
    await bot("acme:elsewhere", "other")
    return { running, off }
  }
  const placed = async () =>
    Object.fromEntries(
      (await listBotInstallations()).map((row) => [
        row.definitionId,
        [row.workspaceId, row.scope.workspaceId, row.paused ?? false],
      ])
    )

  it("go to Default, and one that runs on another Host stays that Host's", async () => {
    const { running, off } = await bots()
    expect((await listWorkspaceBots("gone")).map((row) => row.id).sort()).toEqual(
      [running.id, off.id].sort()
    )
    await moveWorkspaceBots("gone", "project-default", false)
    expect(await placed()).toEqual({
      "acme:running": ["project-default", "project-default", false],
      "acme:off": ["project-default", "project-default", false],
      "acme:mirrored": ["gone", "gone", false],
      "acme:moved": ["gone", "gone", false],
      "acme:elsewhere": ["other", "other", false],
    })
    // A retry of the removal finds nothing left to move.
    expect(await listWorkspaceBots("gone")).toEqual([])
  })

  it("arrive paused when only the archived workspace kept them from running", async () => {
    await bots()
    await moveWorkspaceBots("gone", "project-default", true)
    expect(await placed()).toMatchObject({
      "acme:running": ["project-default", "project-default", true],
      // Switched off is already stopped, and switching it on is asking it to run.
      "acme:off": ["project-default", "project-default", false],
    })
  })

  it("stay when the removal's target changed", async () => {
    await bots()
    const scope = {
      assertActive() {
        throw new Error("removal target changed")
      },
    }
    await expect(moveWorkspaceBots("gone", "project-default", true, scope)).rejects.toThrow(
      "removal target changed"
    )
    expect(await listWorkspaceBots("gone")).toHaveLength(2)
  })
})

describe("an archived workspace's auto-replies (W04)", () => {
  it("lists the conversations that are not answered by hand, and has them be", async () => {
    await updateConversationConfigSection({
      adapterId: "lark",
      conversationKey: "k-manual",
      sessionId: "s-manual",
      section: "behavior",
      patch: { mode: "manual" },
    })
    const sessions = [chat("s-local"), chat("s-auto", "k-auto"), chat("s-manual", "k-manual")]
    const replies = await listAutoReplies(sessions)
    expect(replies).toEqual([{ sessionId: "s-auto", adapterId: "lark", conversationKey: "k-auto" }])
    await holdAutoReplies(replies)
    expect(await readForResolution("k-auto")).toMatchObject({
      sessionId: "s-auto",
      mode: "manual",
    })
    expect(await listAutoReplies(sessions)).toEqual([])
  })
})
