/**
 * @jest-environment jsdom
 */
import React from "react"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { TooltipProvider } from "@/components/ui/tooltip"
import type { LiveVoiceCandidates } from "@/hooks/voice/use-live-voice-candidates"
import { useLiveVoiceCallRequests } from "@/lib/voice/live/call-request"
import { LiveVoiceButton } from "./live-voice-button"

let candidates: LiveVoiceCandidates
jest.mock("@/hooks/voice/use-live-voice-candidates", () => ({
  useLiveVoiceCandidates: () => candidates,
}))
let activeSessionId: string | null
jest.mock("@/stores/chat/chat-store", () => ({
  useChatStore: (select: (state: object) => unknown) => select({ activeSessionId }),
}))
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: object) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))

const button = () => screen.getByRole("button", { name: "startLive" })
function show(props: React.ComponentProps<typeof LiveVoiceButton> = {}) {
  render(
    <TooltipProvider>
      <LiveVoiceButton {...props} />
    </TooltipProvider>
  )
}
const asked = () => useLiveVoiceCallRequests.getState().request

beforeEach(() => {
  activeSessionId = "chat-in-front"
  candidates = {
    enabled: true,
    candidates: [],
    unavailable: null,
    planned: {
      provider: "qwen",
      region: "cn",
      transport: "native",
    } as LiveVoiceCandidates["planned"],
  }
  useLiveVoiceCallRequests.setState({ used: false, request: null })
})

it("asks for a call in the chat of its pane, or else the one in front", async () => {
  const user = userEvent.setup()
  show()
  await user.click(button())
  expect(useLiveVoiceCallRequests.getState().used).toBe(true)
  expect(asked()).toEqual({ chatId: "chat-in-front" })
})

it.each([
  ["chat-in-the-pane", "chat-in-the-pane"],
  // A pane with a new chat is not the chat of another pane.
  [null, null],
])("takes the pane's own chat %p", async (sessionId, chatId) => {
  const user = userEvent.setup()
  show({ sessionId })
  await user.click(button())
  expect(asked()).toEqual({ chatId })
})

it("says before the call who will be talked to", async () => {
  const user = userEvent.setup()
  show()
  await user.hover(button())
  expect(
    await screen.findByText(
      'preCallHint:{"provider":"qwen","region":"transparency.regionCn","transport":"transparency.transportNative"}'
    )
  ).toBeInTheDocument()
})

it("says what is missing where no call can be made", async () => {
  candidates = { ...candidates, planned: null, unavailable: "missing-credential" }
  const user = userEvent.setup()
  show()
  expect(button()).toBeDisabled()
  // A browser gives a disabled button no pointer events, only what is around it.
  await user.hover(button().parentElement!)
  expect(await screen.findByText("errors.missingCredential")).toBeInTheDocument()
})

it("is out of the way while the box dictates", () => {
  show({ disabled: true })
  expect(button()).toBeDisabled()
})

it("is gone while live voice is off", () => {
  candidates = { ...candidates, enabled: false }
  show()
  expect(screen.queryByRole("button")).not.toBeInTheDocument()
})
