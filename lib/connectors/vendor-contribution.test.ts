import { connectorVendor, connectorVendors } from "./vendor-contribution"
import { CONNECTOR_VENDORS } from "./adapters/_vendors"
import { larkContribution } from "./adapters/lark/contribution"

describe("connector vendor lookup", () => {
  it("lists the catalog in order", () => {
    expect(connectorVendors()).toBe(CONNECTOR_VENDORS)
  })

  it("finds a contribution by platform", () => {
    expect(connectorVendor("lark")).toBe(larkContribution)
  })

  it("does not infer resumable delivery from the presence of a vendor", () => {
    expect(connectorVendor("slack")?.resumesMultipart).toBe(true)
    expect(connectorVendor("discord")?.resumesMultipart).toBeUndefined()
    expect(connectorVendor("telegram")?.resumesMultipart).toBeUndefined()
  })

  it("finds the personal-delivery vendors, which alone can prove an audience", () => {
    const personal = ["lark", "slack", "discord", "matrix", "qq-official", "telegram"].filter(
      (platform) => connectorVendor(platform)?.personalDelivery
    )
    expect(personal).toEqual(["lark", "slack"])
  })

  it("returns undefined for a platform whose vendor contributes nothing", () => {
    expect(connectorVendor("telegram")).toBeUndefined()
    expect(connectorVendor("")).toBeUndefined()
  })
})
