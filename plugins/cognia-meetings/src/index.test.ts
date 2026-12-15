import plugin, { join, leave, manifest } from "./index"
import { getActiveMeetingState } from "./active"
import { createFakeMeetingHost } from "./meeting.test-helpers"

describe("cognia-meetings plugin lifecycle, integration handlers, tools, and slash command", () => {
  it("activates runtime, registers read-only agent tools, /meeting command, and maintenance scheduler", async () => {
    const host = createFakeMeetingHost()
    const hooks = await plugin.activate(host.ctx)

    expect(manifest.id).toBe("cognia-meetings")
    expect(getActiveMeetingState().runtime).not.toBeNull()
    expect([...host.registeredTools.keys()].sort()).toEqual([
      "meeting_export_markdown",
      "meeting_get_summary",
      "meeting_get_transcript",
      "meeting_import_transcript",
      "meeting_list_sessions",
      "meeting_list_upcoming",
      "meeting_parse_link",
      "meeting_search_transcripts",
    ])
    expect(manifest.capabilities).not.toContain("sync")
    expect(manifest.permissions).not.toContain("sync:run")
    expect(manifest.viewsContainers?.[0]?.hideHeader).toBe(true)
    expect(host.ctx.auth.connections.onDidChange).toHaveBeenCalledTimes(1)
    expect(host.registeredQuickActions.some((a) => a.id === "open-meetings")).toBe(true)
    expect(manifest.commands).toContainEqual(
      expect.objectContaining({ id: "meeting", name: "/meeting" })
    )
    expect(host.registeredCommands.size).toBe(0)
    expect(host.registeredSchedulers.has("maintainMeetings")).toBe(true)

    // Tool: parse link without joining.
    const parsed = await host.registeredTools
      .get("meeting_parse_link")!
      .execute({ url: "https://vc.feishu.cn/j/123456789?pwd=xyz" })
    expect(parsed).toMatchObject({
      parsed: {
        provider: "feishu",
        meetingNumber: "123456789",
        officialUrl: "https://vc.feishu.cn/j/123456789",
      },
      capabilities: {
        joinParticipant: "supported",
        sendAudio: "unsupported",
      },
    })

    // Slash command opens the Meetings view container.
    const onCommand = hooks && hooks.onCommand
    if (!onCommand) throw new Error("Missing meeting command handler")
    await expect(onCommand("other", [])).resolves.toBe(false)
    expect(host.openViewContainerMock).not.toHaveBeenCalled()
    await expect(onCommand("meeting", [])).resolves.toEqual({ handled: true })
    await expect(onCommand("meeting", ["https://vc.feishu.cn/j/123456789"])).resolves.toMatchObject(
      {
        handled: true,
        message: expect.stringContaining("feishu (123456789)"),
      }
    )
    expect(host.openViewContainerMock).toHaveBeenCalledWith("meetings")

    // Maintenance scheduler runs cleanly.
    const maint = await host.registeredSchedulers.get("maintainMeetings")!()
    expect(maint).toMatchObject({ success: true })

    // Run disposers cleanly.
    for (const dispose of host.disposers) await dispose()
    expect(getActiveMeetingState().runtime).toBeNull()
  })

  it("refuses integration action handlers when connection is a user principal instead of a bot", async () => {
    const userContext = {
      connection: {
        ref: "conn_user",
        providerId: "feishu-user-oauth",
        accountLabel: "Alice",
        principalKind: "user",
        issuer: "https://accounts.feishu.cn",
        scopes: [],
        status: "connected",
        revision: 1,
      },
      authenticatedRequest: jest.fn(),
    } as unknown as Parameters<typeof join>[1]

    await expect(join({ meetingNumber: "123456789" }, userContext)).rejects.toMatchObject({
      code: "principal-mismatch",
    })
    await expect(leave({ meetingId: "7453201511283036672" }, userContext)).rejects.toMatchObject({
      code: "principal-mismatch",
    })
    expect(userContext.authenticatedRequest).not.toHaveBeenCalled()
  })
})
