/**
 * @jest-environment jsdom
 */
import React from "react"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { TooltipProvider } from "@/components/ui/tooltip"
import { LiveVoiceControlsPanel } from "./live-voice-controls-panel"

const t = (key: string) => key

function baseProps() {
  return {
    hasController: true,
    muted: false,
    microphoneReady: true,
    switchingMic: false,
    activeMicId: "mic-1",
    effectiveTurnMode: "vad" as const,
    effectiveInterruptionMode: "immediate" as const,
    pushToTalkActive: false,
    supportsPushToTalk: true,
    outputDevices: [
      { deviceId: "spk-1", label: "USB Headphones" },
      { deviceId: "spk-2", label: "Studio Monitors" },
    ],
    activeOutputId: undefined,
    onTurnModeChange: jest.fn(),
    onInterruptionModeChange: jest.fn(),
    onMicOpenChange: jest.fn(),
    onSelectMicrophone: jest.fn(),
    onSelectOutputDevice: jest.fn(),
    onPushToTalk: jest.fn(),
    onStop: jest.fn(),
    onToggleMute: jest.fn(),
    onEndSession: jest.fn(),
    t,
  }
}

describe("LiveVoiceControlsPanel", () => {
  it("switches turn mode, interruption mode, mute, stops and ends the session", async () => {
    const props = baseProps()
    const user = userEvent.setup()
    render(
      <TooltipProvider>
        <LiveVoiceControlsPanel {...props} />
      </TooltipProvider>
    )

    await user.click(screen.getByRole("button", { name: "turnControl.pushToTalk" }))
    expect(props.onTurnModeChange).toHaveBeenCalledWith("push-to-talk")

    await user.click(screen.getByRole("button", { name: "turnControl.interruptionConfirm" }))
    expect(props.onInterruptionModeChange).toHaveBeenCalledWith("confirm")

    await user.click(screen.getByLabelText("mute"))
    expect(props.onToggleMute).toHaveBeenCalledTimes(1)

    await user.click(screen.getByLabelText("stopNow"))
    expect(props.onStop).toHaveBeenCalledTimes(1)
    expect(props.onEndSession).not.toHaveBeenCalled()

    await user.click(screen.getByLabelText("end"))
    expect(props.onEndSession).toHaveBeenCalledTimes(1)
  })

  it("offers no way to interrupt where the model itself decides that", () => {
    render(
      <TooltipProvider>
        <LiveVoiceControlsPanel {...baseProps()} continuous supportsPushToTalk={false} />
      </TooltipProvider>
    )
    expect(screen.getByText("turnControl.continuous")).toBeInTheDocument()
    expect(screen.queryByTestId("live-voice-interruption-mode")).not.toBeInTheDocument()
  })

  it("disables Push-to-Talk when the active provider does not support it", () => {
    const props = { ...baseProps(), supportsPushToTalk: false }
    render(
      <TooltipProvider>
        <LiveVoiceControlsPanel {...props} />
      </TooltipProvider>
    )
    expect(screen.getByRole("button", { name: "turnControl.pushToTalk" })).toBeDisabled()
  })

  it("triggers push-to-talk hold and release via pointer events", async () => {
    const props = { ...baseProps(), effectiveTurnMode: "push-to-talk" as const }
    const user = userEvent.setup()
    render(
      <TooltipProvider>
        <LiveVoiceControlsPanel {...props} />
      </TooltipProvider>
    )

    expect(screen.queryByTestId("live-voice-interruption-mode")).not.toBeInTheDocument()
    const ptt = screen.getByTestId("live-voice-ptt-button")
    await user.pointer([{ target: ptt, keys: "[MouseLeft>]" }])
    expect(props.onPushToTalk.mock.calls).toEqual([["begin"]])
    await user.pointer([{ target: ptt, keys: "[/MouseLeft]" }])
    expect(props.onPushToTalk.mock.calls).toEqual([["begin"], ["end"]])
  })

  it("leaves the space bar to the approval's buttons while an approval is asked", async () => {
    const props = {
      ...baseProps(),
      effectiveTurnMode: "push-to-talk" as const,
      microphoneHeld: true,
    }
    const onAllow = jest.fn()
    const user = userEvent.setup()
    render(
      <TooltipProvider>
        <LiveVoiceControlsPanel {...props} />
        <button onClick={onAllow}>Allow</button>
      </TooltipProvider>
    )
    expect(screen.getByTestId("live-voice-ptt-button")).toBeDisabled()

    screen.getByRole("button", { name: "Allow" }).focus()
    await user.keyboard(" ")
    expect(onAllow).toHaveBeenCalledTimes(1)
    expect(props.onPushToTalk).not.toHaveBeenCalled()
  })

  it("renders output selector when output sinks are available", () => {
    const props = baseProps()
    render(
      <TooltipProvider>
        <LiveVoiceControlsPanel {...props} />
      </TooltipProvider>
    )
    expect(screen.getByLabelText("selectOutput")).toBeInTheDocument()
  })
})
