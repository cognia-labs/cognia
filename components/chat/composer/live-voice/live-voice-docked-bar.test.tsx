/**
 * @jest-environment jsdom
 */
import React from "react"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { CallTasks } from "@/hooks/voice/use-call-tasks"
import { LiveVoiceDockedBar } from "./live-voice-docked-bar"

jest.mock("./live-voice-task-list", () => ({
  LiveVoiceTaskList: ({
    onOpen,
    onLeave,
  }: {
    onOpen: (id: string) => void
    onLeave: () => void
  }) => (
    <div data-testid="live-voice-tasks">
      <button onClick={() => onOpen("task-1")}>details</button>
      <button onClick={onLeave}>show the run</button>
    </div>
  ),
}))

const NONE: CallTasks = { tasks: [], asking: 0, unread: false, answerStep: jest.fn() }
const tasksWith = (count: number, asking = 0) =>
  ({
    ...NONE,
    asking,
    tasks: Array.from({ length: count }, (_, index) => ({
      number: index + 1,
      task: { id: `task-${index + 1}` },
      approvals: [],
      queued: false,
    })),
  }) as unknown as CallTasks

function bar(over: Partial<React.ComponentProps<typeof LiveVoiceDockedBar>> = {}) {
  const props = {
    onEndSession: jest.fn(),
    onExpand: jest.fn(),
    onOpenTask: jest.fn(),
    onPushToTalk: jest.fn(),
    onStop: jest.fn(),
    onToggleMute: jest.fn(),
  }
  render(
    <LiveVoiceDockedBar
      muted={false}
      phase="listening"
      pushToTalkActive={false}
      t={t}
      tasks={NONE}
      turnMode="vad"
      {...props}
      {...over}
    />
  )
  return props
}

const t = (key: string, values?: Record<string, string | number>) =>
  values ? `${key}:${JSON.stringify(values)}` : key

describe("LiveVoiceDockedBar", () => {
  it.each<[string, Partial<React.ComponentProps<typeof LiveVoiceDockedBar>>, string]>([
    ["the button that opens the call again", {}, "expand"],
    ["the talk button, where the space bar talks", { turnMode: "push-to-talk" }, "hold"],
    ["not a talk button that is off", { turnMode: "push-to-talk", muted: true }, "expand"],
  ])("offers the focus %s", (_name, over, which) => {
    const focusRef = React.createRef<HTMLButtonElement>()
    bar({ focusRef, ...over })
    expect(focusRef.current).toHaveAccessibleName(
      which === "hold" ? "turnControl.holdToTalk" : "expand"
    )
  })

  it("shows the phase and carries the call's controls", async () => {
    const user = userEvent.setup()
    const props = bar({ turnMode: "push-to-talk" })
    expect(screen.getByTestId("live-voice-docked-bar")).toHaveTextContent("phases.listening")

    const ptt = screen.getByRole("button", { name: "turnControl.holdToTalk" })
    await user.pointer([{ target: ptt, keys: "[MouseLeft>]" }])
    expect(props.onPushToTalk.mock.calls).toEqual([["begin"]])
    await user.pointer([{ target: ptt, keys: "[/MouseLeft]" }])
    expect(props.onPushToTalk.mock.calls).toEqual([["begin"], ["end"]])

    await user.click(screen.getByLabelText("mute"))
    expect(props.onToggleMute).toHaveBeenCalledTimes(1)
    await user.click(screen.getByLabelText("stopNow"))
    expect(props.onStop).toHaveBeenCalledTimes(1)
    expect(props.onEndSession).not.toHaveBeenCalled()
    await user.click(screen.getByLabelText("expand"))
    expect(props.onExpand).toHaveBeenCalledTimes(1)
    await user.click(screen.getByLabelText("end"))
    expect(props.onEndSession).toHaveBeenCalledTimes(1)
  })

  it("cannot be held to talk while an approval is asked", () => {
    bar({ microphoneHeld: true, turnMode: "push-to-talk" })
    expect(screen.getByRole("button", { name: "turnControl.holdToTalk" })).toBeDisabled()
  })

  it("has no task button without a task", () => {
    bar()
    expect(screen.queryByRole("button", { name: /^tasks\./ })).not.toBeInTheDocument()
  })

  it("counts the tasks, and first of all those that need the person", () => {
    bar({ tasks: tasksWith(2) })
    expect(screen.getByRole("button", { name: 'tasks.count:{"count":2}' })).toBeInTheDocument()
    bar({ tasks: tasksWith(2, 1) })
    expect(screen.getByRole("button", { name: 'tasks.asking:{"count":1}' })).toBeInTheDocument()
  })

  it("does not count tasks it could not read", () => {
    bar({ tasks: { ...NONE, unread: true } })
    expect(screen.getByRole("button", { name: "tasks.title" })).toBeInTheDocument()
  })

  it("shows the list, which makes room for what it opens", async () => {
    const user = userEvent.setup()
    const props = bar({ tasks: tasksWith(1) })
    const button = screen.getByRole("button", { name: 'tasks.count:{"count":1}' })

    await user.click(button)
    await user.click(await screen.findByRole("button", { name: "details" }))
    expect(props.onOpenTask).toHaveBeenCalledWith("task-1")
    expect(screen.queryByTestId("live-voice-tasks")).not.toBeInTheDocument()

    await user.click(button)
    await user.click(await screen.findByRole("button", { name: "show the run" }))
    expect(screen.queryByTestId("live-voice-tasks")).not.toBeInTheDocument()
  })
})
