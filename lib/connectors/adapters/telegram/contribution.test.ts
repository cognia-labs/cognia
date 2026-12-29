/** @jest-environment node */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { connectorVendor } from "@/lib/connectors/vendor-contribution"
import { telegramContribution } from "./contribution"

describe("telegramContribution", () => {
  it("opts the registered vendor into part checkpoints and imports nothing eagerly", () => {
    expect(connectorVendor("telegram")).toBe(telegramContribution)
    expect(telegramContribution.resumesMultipart).toBe(true)
    const source = readFileSync(join(__dirname, "contribution.ts"), "utf8")
    expect(source.match(/^import\s+(?!type\b)/gm)).toBeNull()
  })
})
