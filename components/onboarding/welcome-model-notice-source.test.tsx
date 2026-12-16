/** @jest-environment jsdom */
import { act, render } from "@testing-library/react"

import type { WelcomeNotice } from "@/lib/chat/welcome-notice"
import { useWelcomeNoticeStore } from "@/stores/chat/welcome-notice-store"

// Whether any model is reachable: `null` is "cannot say yet".
let mockLiveModelAccess: boolean | null = false
// Whether setup ran to its end; until then the notice is laid out as a first run.
let mockSetupCompleted = true
jest.mock("@/hooks/onboarding/use-setup-status", () => ({
  useLiveModelAccess: () => mockLiveModelAccess,
  useSetupCompleted: () => mockSetupCompleted,
}))

let mockStandalone = false
jest.mock("@/lib/runtime/standalone-mode", () => ({
  isStandaloneChatMode: () => mockStandalone,
  useMobileRuntimeMode: () => undefined,
}))

const push = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push }) }))

import { WelcomeModelNoticeSource } from "./welcome-model-notice-source"

beforeEach(() => {
  useWelcomeNoticeStore.setState({ entries: {} })
  mockLiveModelAccess = false
  mockStandalone = false
  mockSetupCompleted = true
  push.mockClear()
})

function queued(): { id: string; priority: number; notice: WelcomeNotice }[] {
  return Object.values(useWelcomeNoticeStore.getState().entries)
}

function onlyNotice(): WelcomeNotice {
  const entries = queued()
  expect(entries).toHaveLength(1)
  return entries[0]!.notice
}

describe("WelcomeModelNoticeSource", () => {
  it("reports the missing model at the top priority, holding the send", () => {
    const { container } = render(<WelcomeModelNoticeSource />)
    expect(container).toBeEmptyDOMElement()
    const [entry] = queued()
    expect(entry).toMatchObject({ id: "model", priority: 1000 })
    expect(entry!.notice).toMatchObject({
      title: "No model connected yet",
      description: "Write your message now; it sends once a model is connected.",
      blocksSend: true,
      sendHint: "Connect a model to send",
      model: { chipLabel: "No model connected" },
      placement: "strip",
    })
  })

  it("offers the three ways to connect, each opening the model step on that way", () => {
    render(<WelcomeModelNoticeSource />)
    const action = onlyNotice().action
    expect(action).toMatchObject({
      kind: "choices",
      label: "Connect model",
      heading: "Choose how to connect",
    })
    if (action?.kind !== "choices") throw new Error("expected choices")
    expect(action.choices.map((choice) => choice.id)).toEqual(["subscription", "key", "local"])
    expect(action.choices[1]).toMatchObject({ title: "API key" })

    act(() => action.choices[2]!.onSelect())
    expect(push).toHaveBeenCalledWith("/onboarding?focus=model&way=local")
  })

  it("leaves out subscription sign-in where this shell cannot use it", () => {
    mockStandalone = true
    render(<WelcomeModelNoticeSource />)
    const action = onlyNotice().action
    if (action?.kind !== "choices") throw new Error("expected choices")
    expect(action.choices.map((choice) => choice.id)).toEqual(["key", "local"])
  })

  it("takes the starter row on a first run, with its own title and no strip line", () => {
    mockSetupCompleted = false
    render(<WelcomeModelNoticeSource />)
    const notice = onlyNotice()
    expect(notice.placement).toBe("starters")
    expect(notice.title).toBe("Connect a model, and what you write can be sent")
    expect(notice.description).toBeUndefined()
  })

  it.each([
    ["a model is reachable", true],
    ["the answer is not known yet", null],
  ])("reports nothing while %s", (_label, access) => {
    mockLiveModelAccess = access
    render(<WelcomeModelNoticeSource />)
    expect(queued()).toEqual([])
  })

  it("withdraws the notice when it unmounts", () => {
    const { unmount } = render(<WelcomeModelNoticeSource />)
    unmount()
    expect(queued()).toEqual([])
  })
})
