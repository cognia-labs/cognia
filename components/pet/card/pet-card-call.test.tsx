/** @jest-environment jsdom */
import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import type { Character } from "@cognia/agent-config-types"
import messages from "@/i18n/messages/en.json"
import type { PetCardCall as Call } from "@/hooks/pet/use-pet-card-call"
import { createInitialLiveVoiceState, type LiveVoiceState } from "@/lib/voice/live/reducer"
import { PetCardCall } from "./pet-card-call"

const pet = { id: "p", name: "Pebble", avatarColor: "red" } as Character

const callOf = (state: Partial<LiveVoiceState>, over: Partial<Call> = {}): Call => ({
  active: true,
  state: { ...createInitialLiveVoiceState(), phase: "listening", ...state },
  inputLevel: 0,
  missing: null,
  tasks: null,
  desktop: null,
  start: jest.fn(),
  hangUp: jest.fn(),
  toggleMute: jest.fn(),
  stop: jest.fn(),
  pushToTalk: jest.fn(),
  retry: jest.fn(),
  ...over,
})
const openTasks = jest.fn()
const chooseWindow = jest.fn()
const tree = (call: Call) => (
  <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
    <PetCardCall
      call={call}
      pet={pet}
      approval={<p>approval here</p>}
      onOpenTasks={openTasks}
      onChooseWindow={chooseWindow}
    />
  </NextIntlClientProvider>
)

it("shows who is on the line, what was said last and the approval it waits for", () => {
  const call = callOf({
    turns: [1, 2, 3].map((n) => ({ id: `t${n}`, role: "user" as const, text: `line ${n}` })),
    assistantDraft: "And then",
  })
  render(tree(call))
  expect(screen.getByRole("region", { name: "Voice call with Pebble" })).toBeInTheDocument()
  expect(screen.getByTestId("pet-card-call-phase")).toHaveTextContent("Listening")
  const lines = screen.getByTestId("pet-card-call-lines")
  expect(lines.children).toHaveLength(3)
  expect(lines).not.toHaveTextContent("line 1")
  expect(lines).toHaveTextContent("Pebble: And then")
  expect(screen.getByText("approval here")).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "Hang up" }))
  expect(call.hangUp).toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: "Mute microphone" }))
  expect(call.toggleMute).toHaveBeenCalled()
})

it("draws the microphone's level moving, and nothing of it while muted", () => {
  jest.useFakeTimers()
  try {
    const { rerender } = render(tree(callOf({}, { inputLevel: 0.5 })))
    const meter = screen.getByRole("meter")
    expect(meter).toHaveAttribute("aria-valuenow", "50")
    act(() => void jest.advanceTimersByTime(300))
    const heights = () =>
      [...meter.children].map((bar) => Number.parseInt((bar as HTMLElement).style.height))
    expect(heights().slice(-3)).toEqual([22, 22, 22])
    expect(heights()[0]).toBe(4)
    rerender(tree(callOf({ muted: true }, { inputLevel: 0.5 })))
    act(() => void jest.advanceTimersByTime(100))
    expect(heights().at(-1)).toBe(4)
    expect(meter).toHaveAttribute("aria-valuenow", "0")
    expect(screen.getByRole("button", { name: "Unmute microphone" })).toHaveAttribute(
      "aria-pressed",
      "true"
    )
  } finally {
    jest.useRealTimers()
  }
})

it("is held to talk, where the person chose that", () => {
  const call = callOf({ turnMode: "push-to-talk" })
  const { rerender } = render(tree(call))
  const hold = screen.getByTestId("pet-card-call-hold")
  expect(hold).toHaveAccessibleName("Hold to talk (Space)")
  fireEvent.pointerDown(hold)
  fireEvent.pointerUp(hold)
  expect((call.pushToTalk as jest.Mock).mock.calls).toEqual([["begin"], ["end"]])
  rerender(tree(callOf({ turnMode: "push-to-talk", microphoneHeld: true })))
  expect(screen.getByTestId("pet-card-call-hold")).toBeDisabled()
  rerender(tree(callOf({ turnMode: "vad" })))
  expect(screen.queryByTestId("pet-card-call-hold")).toBeNull()
})

it("says what went wrong, and offers another try only when one can help", () => {
  const errorInfo = { code: "network" as const, message: "", retryable: true }
  const call = callOf({ phase: "error", errorInfo })
  const { rerender } = render(tree(call))
  expect(screen.getByTestId("pet-card-call-error")).toHaveTextContent("network")
  fireEvent.click(screen.getByTestId("pet-card-call-retry"))
  expect(call.retry).toHaveBeenCalled()
  rerender(tree(callOf({ phase: "error", errorInfo: { ...errorInfo, retryable: false } })))
  expect(screen.queryByTestId("pet-card-call-retry")).toBeNull()
})

it("tells what the call goes without, and the reconnect it is on", () => {
  render(
    tree(
      callOf(
        { phase: "reconnecting", reconnect: { attempt: 2, maxAttempts: 3 } },
        { missing: { history: true, tools: false, droppedTools: 2, contextTruncated: false } }
      )
    )
  )
  expect(screen.getByTestId("pet-card-call-phase")).toHaveTextContent("2 of 3")
  expect(screen.getByText(/without the earlier conversation history/)).toBeInTheDocument()
  expect(screen.getByText(/2 tools are not available/)).toBeInTheDocument()
})

it("stops the voice and the work on the desktop without hanging up", () => {
  const call = callOf({})
  render(tree(call))
  fireEvent.click(screen.getByRole("button", { name: "Stop speaking and desktop work" }))
  expect(call.stop).toHaveBeenCalledTimes(1)
  expect(call.hangUp).not.toHaveBeenCalled()
})

it("tells in one line how the call's tasks stand, and opens them in the main window", () => {
  const { rerender } = render(tree(callOf({})))
  expect(screen.queryByTestId("pet-card-call-tasks")).not.toBeInTheDocument()
  rerender(tree(callOf({}, { tasks: { total: 2, asking: 0 } })))
  expect(screen.getByTestId("pet-card-call-tasks")).toHaveTextContent("2 tasks")
  rerender(tree(callOf({}, { tasks: { total: 2, asking: 1 } })))
  const line = screen.getByTestId("pet-card-call-tasks")
  expect(line).toHaveTextContent(/1 tasks? needs? you/)
  fireEvent.click(line)
  expect(openTasks).toHaveBeenCalledTimes(1)
})

it("shows where desktop tasks work, and lets the person choose", () => {
  const { rerender } = render(tree(callOf({})))
  expect(screen.queryByTestId("pet-card-call-window")).not.toBeInTheDocument()
  rerender(tree(callOf({}, { desktop: { window: null } })))
  fireEvent.click(screen.getByRole("button", { name: "Desktop tasks: Choose a window" }))
  expect(chooseWindow).toHaveBeenCalledTimes(1)
  rerender(tree(callOf({}, { desktop: { window: "Notes: Groceries" } })))
  expect(
    screen.getByRole("button", { name: "Desktop tasks: Notes: Groceries" })
  ).toBeInTheDocument()
})
