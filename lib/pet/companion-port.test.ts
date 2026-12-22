const requestPetSettings = jest.fn()
jest.mock("@/lib/pet/settings-panes", () => ({
  requestPetSettings: (detail: unknown) => requestPetSettings(detail),
}))
jest.mock("@/lib/pet/push/watch-list", () => ({
  topicStanding: jest.fn(async () => "open"),
  answerTopicOffer: jest.fn(async (_topic: string, watch: boolean) =>
    watch ? "watching" : "declined"
  ),
}))

const stopDeliverySource = jest.fn(async () => {})
jest.mock("@/lib/pet/delivery/live", () => ({ stopDeliverySource: () => stopDeliverySource() }))
const openDeliverySource = jest.fn(async () => {})
jest.mock("@/lib/pet/delivery/open-source", () => ({
  openDeliverySource: () => openDeliverySource(),
}))

import { port } from "./companion-port"

describe("the pet-companion port", () => {
  it("opens the pane and answers an offer", async () => {
    port.openSettings("pushes")
    expect(requestPetSettings).toHaveBeenCalledWith({ pane: "pushes" })
    await expect(port.topicStanding("x")).resolves.toBe("open")
    await expect(port.answerTopic("x", true)).resolves.toBe("watching")
  })

  it("goes to a delivery's source and stops it", async () => {
    const source = { kind: "plugin", id: "p", name: "P" } as const
    await port.openSource(source)
    await port.stopSource(source)
    expect(openDeliverySource).toHaveBeenCalled()
    expect(stopDeliverySource).toHaveBeenCalled()
  })
})
