/** @jest-environment node */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { connectorVendor } from "@/lib/connectors/vendor-contribution"
import { wechatOaContribution } from "./contribution"

describe("wechatOaContribution", () => {
  it("opts the registered vendor into part checkpoints and imports nothing eagerly", () => {
    expect(connectorVendor("wechat-oa")).toBe(wechatOaContribution)
    expect(wechatOaContribution.resumesMultipart).toBe(true)
    const source = readFileSync(join(__dirname, "contribution.ts"), "utf8")
    expect(source.match(/^import\s+(?!type\b)/gm)).toBeNull()
  })
})
