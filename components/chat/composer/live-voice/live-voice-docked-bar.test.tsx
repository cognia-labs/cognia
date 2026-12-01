/**
 * @jest-environment jsdom
 */
import React from "react"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { LiveVoiceDockedBar } from "./live-voice-docked-bar"

const t = (key: string, values?: Record<string, string | number>) =>
  values ? `${key}:${JSON.stringify(values)}` : key

describe("LiveVoiceDockedBar", () => {
  it("renders phase, active delegation badge, mute, expand, end, and PTT actions", async () => {
    const onBeginPushToTalk = jest.fn()
    const onEndPushToTalk = jest.fn()
    const onToggleMute = jest.fn()
    const onExpand = jest.fn()
    const onEndSession = jest.fn()
    const user = userEvent.setup()

    render(
      <LiveVoiceDockedBar
        activeDelegationCount={2}
        muted={false}
        onBeginPushToTalk={onBeginPushToTalk}
        onEndPushToTalk={onEndPushToTalk}
        onEndSession={onEndSession}
        onExpand={onExpand}
        onToggleMute={onToggleMute}
        phase="listening"
        pushToTalkActive={false}
        t={t}
        turnMode="push-to-talk"
      />
    )

    const bar = screen.getByTestId("live-voice-docked-bar")
    expect(bar).toHaveTextContent("phases.listening")
    expect(bar).toHaveTextContent('delegation.activeCount:{"count":2}')

    const ptt = screen.getByRole("button", { name: "turnControl.holdToTalk" })
    await user.pointer([{ target: ptt, keys: "[MouseLeft>]" }])
    expect(onBeginPushToTalk).toHaveBeenCalledTimes(1)
    await user.pointer([{ target: ptt, keys: "[/MouseLeft]" }])
    expect(onEndPushToTalk).toHaveBeenCalledTimes(1)

    await user.click(screen.getByLabelText("mute"))
    expect(onToggleMute).toHaveBeenCalledTimes(1)

    await user.click(screen.getByLabelText("expand"))
    expect(onExpand).toHaveBeenCalledTimes(1)

    await user.click(screen.getByLabelText("end"))
    expect(onEndSession).toHaveBeenCalledTimes(1)
  })
})
