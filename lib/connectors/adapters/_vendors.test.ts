import { CONNECTOR_VENDORS } from "./_vendors"
import { discordContribution } from "./discord/contribution"
import { larkContribution } from "./lark/contribution"
import { matrixContribution } from "./matrix/contribution"
import { onebotContribution } from "./onebot/contribution"
import { qqOfficialContribution } from "./qq-official/contribution"
import { slackContribution } from "./slack/contribution"
import { telegramContribution } from "./telegram/contribution"
import { wechatOaContribution } from "./wechat-oa/contribution"
import { wechatPersonalContribution } from "./wechat-personal/contribution"

describe("connector vendor catalog", () => {
  it("lists each vendor contribution once", () => {
    const platforms = CONNECTOR_VENDORS.map((vendor) => vendor.platform)
    expect(new Set(platforms).size).toBe(platforms.length)
    for (const contribution of [
      larkContribution,
      slackContribution,
      discordContribution,
      matrixContribution,
      qqOfficialContribution,
      wechatOaContribution,
      telegramContribution,
      onebotContribution,
      wechatPersonalContribution,
    ])
      expect(CONNECTOR_VENDORS).toContain(contribution)
  })
})
