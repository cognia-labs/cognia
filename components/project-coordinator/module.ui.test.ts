import coordinatorUi from "./module.ui"

jest.mock("./thread-pr-card", () => ({
  __esModule: true,
  default: function ThreadPrCard() {
    return null
  },
}))

describe("project coordinator UI manifest", () => {
  it("puts a conversation's pull request at the end of its transcript, and nothing else", () => {
    expect(coordinatorUi.id).toBe("project-coordinator")
    expect(Object.keys(coordinatorUi.slots ?? {})).toEqual(["chat.footer"])
    expect("settingsSections" in coordinatorUi).toBe(false)
    expect("effects" in coordinatorUi).toBe(false)
  })

  it("loads the card lazily, as a default export", async () => {
    const loaded = await coordinatorUi.slots!["chat.footer"]!()
    expect(typeof loaded.default).toBe("function")
  })
})
