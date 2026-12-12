import type { AuthConnectionRef } from "@cognia/plugin-sdk"
import {
  connectAndGrantFeishuBot,
  listFeishuBotConnections,
  verifyBoundBotConnection,
} from "./feishu-connection"
import { createFakeMeetingHost } from "./meeting.test-helpers"

describe("feishu-connection: strict bot principal isolation and consumer grants", () => {
  it("lists only bot connections and excludes user OAuth connections", async () => {
    const host = createFakeMeetingHost({
      connections: [
        {
          ref: "conn_user_1" as AuthConnectionRef,
          providerId: "feishu-user-oauth",
          accountLabel: "Alice User",
          principalKind: "user",
          method: "oauth-pkce",
          issuer: "https://accounts.feishu.cn",
          scopes: ["calendar:calendar:readonly"],
          status: "connected",
          revision: 1,
        },
        {
          ref: "conn_feishu_bot_1" as AuthConnectionRef,
          providerId: "feishu-user-oauth",
          accountLabel: "Acme Corp",
          tenantLabel: "Acme Corp",
          principalKind: "bot",
          method: "client-credentials",
          issuer: "https://accounts.feishu.cn",
          scopes: ["vc:meeting.bot.join:write"],
          status: "connected",
          revision: 2,
        },
      ],
    })

    const bots = await listFeishuBotConnections(host.ctx)
    expect(bots).toHaveLength(1)
    expect(bots[0]?.ref).toBe("conn_feishu_bot_1")
    expect(bots[0]?.revision).toBe(2)
  })

  it("requests bot connection with principalKind=bot, method=client-credentials and probes bot display name", async () => {
    const host = createFakeMeetingHost()
    const summary = await connectAndGrantFeishuBot(host.ctx)
    expect(summary).toMatchObject({
      ref: "conn_feishu_bot_1",
      botDisplayName: "Cognia Meeting Assistant",
      tenantLabel: "Acme Corp",
    })
    expect(host.ctx.auth!.connections.get).toHaveBeenCalledWith(
      expect.objectContaining({
        service: "auth.feishu",
        principalKind: "bot",
        method: "client-credentials",
        interactive: true,
      })
    )
    expect(host.requestGrantMock).toHaveBeenCalledTimes(2)
  })

  it("rejects stale connection revision and issuer drift before outbound calls", async () => {
    const host = createFakeMeetingHost()
    await expect(
      verifyBoundBotConnection(host.ctx, {
        connectionRef: "conn_feishu_bot_1",
        expectedRevision: 99,
      })
    ).rejects.toMatchObject({ code: "revision-conflict" })

    await expect(
      verifyBoundBotConnection(host.ctx, {
        connectionRef: "conn_feishu_bot_1",
        expectedIssuer: "https://accounts.larksuite.com",
      })
    ).rejects.toMatchObject({ code: "principal-mismatch" })
  })
})
