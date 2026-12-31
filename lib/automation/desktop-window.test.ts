const getSession = jest.fn()
jest.mock("@/lib/db/sessions", () => ({ getSession: (id: string) => getSession(id) }))

import {
  desktopWindowLabel,
  desktopWindowOf,
  helperDesktopLimit,
  windowNameForModel,
} from "./desktop-window"

const window = { processId: 1, windowId: 2, appName: "Mail", title: "Inbox" }

describe("the window of a conversation", () => {
  it("tells none chosen from no limit", () => {
    expect(desktopWindowOf(undefined)).toBeUndefined()
    expect(desktopWindowOf({ id: "a" })).toBeUndefined()
    expect(desktopWindowOf({ id: "a", desktopWindow: null } as never)).toBeNull()
    expect(desktopWindowOf({ id: "a", desktopWindow: window } as never)).toEqual(window)
  })

  it("has the name a person tells it by", () => {
    expect(desktopWindowLabel(window)).toBe("Mail: Inbox")
    expect(desktopWindowLabel({ ...window, title: " " })).toBe("Mail")
    expect(desktopWindowLabel({ ...window, title: "Mail" })).toBe("Mail")
  })

  it("keeps a title with personal data from the model", () => {
    expect(windowNameForModel(window)).toBe("Mail: Inbox")
    expect(windowNameForModel({ ...window, title: "Mail to ada@example.com" })).toBe("Mail")
    expect(windowNameForModel({ ...window, appName: "ada@example.com", title: "" })).toBeUndefined()
  })
})

describe("a helper of the work", () => {
  it("gets no desktop when its parent has a limit", async () => {
    getSession.mockResolvedValueOnce({ id: "work", desktopWindow: window })
    await expect(helperDesktopLimit("work")).resolves.toEqual({ desktopWindow: null })
    getSession.mockResolvedValueOnce({ id: "work", desktopWindow: null })
    await expect(helperDesktopLimit("work")).resolves.toEqual({ desktopWindow: null })
  })

  it("is as ever otherwise", async () => {
    getSession.mockResolvedValueOnce({ id: "chat" })
    await expect(helperDesktopLimit("chat")).resolves.toEqual({})
    await expect(helperDesktopLimit(undefined)).resolves.toEqual({})
  })
})
