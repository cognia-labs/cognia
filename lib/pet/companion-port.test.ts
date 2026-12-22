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

import { port } from "./companion-port"

describe("the pet-companion port", () => {
  it("opens the pane and answers an offer", async () => {
    port.openSettings("pushes")
    expect(requestPetSettings).toHaveBeenCalledWith({ pane: "pushes" })
    await expect(port.topicStanding("x")).resolves.toBe("open")
    await expect(port.answerTopic("x", true)).resolves.toBe("watching")
  })
})
