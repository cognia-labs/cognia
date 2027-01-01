const push = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push }) }))
const info = jest.fn()
jest.mock("sonner", () => ({ toast: { info: (...args: unknown[]) => info(...args) } }))

import { render } from "@testing-library/react"
import { receiveHandoff } from "@/lib/scm/handoff"
import { HandoffReceiver } from "./handoff-receiver"

beforeEach(() => jest.clearAllMocks())

describe("HandoffReceiver", () => {
  it("asks first, and opens what the device was on", () => {
    render(<HandoffReceiver />)
    receiveHandoff({
      rootDir: "/work/app",
      workspace: "App",
      device: "Phone",
      branch: "main",
      file: { path: "a.ts", staged: true },
      tool: "blame",
    })
    const [title, options] = info.mock.calls[0]
    expect(title).toContain("Phone")
    expect(options).toMatchObject({ description: "App · main · a.ts", duration: Infinity })
    expect(push).not.toHaveBeenCalled()
    options.action.onClick()
    expect(push).toHaveBeenCalledWith(
      "/source-control?root=%2Fwork%2Fapp&path=a.ts&staged=1&branch=main&tool=blame"
    )
  })

  it("replaces the note it has with a newer one, and stops with the window", () => {
    const { unmount } = render(<HandoffReceiver />)
    const handoff = { rootDir: "/work/app", workspace: "App", device: null }
    receiveHandoff(handoff)
    receiveHandoff(handoff)
    expect(info.mock.calls[0][1].id).toBe(info.mock.calls[1][1].id)
    unmount()
    receiveHandoff(handoff)
    expect(info).toHaveBeenCalledTimes(2)
  })
})
