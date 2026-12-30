/**
 * @jest-environment jsdom
 */

import { StrictMode } from "react"
import { act, render, screen } from "@testing-library/react"
import {
  askForHostApproval,
  canAskForHostApproval,
} from "@/lib/plugin/lifecycle/host-approval-prompt"
import SchedulerLayout, { metadata } from "./layout"

describe("SchedulerLayout", () => {
  it("shows one Host prompt across rerenders and cancels it when leaving the scheduler", async () => {
    const route = (content: string) => (
      <StrictMode>
        <SchedulerLayout>{content}</SchedulerLayout>
      </StrictMode>
    )
    const page = render(route("tasks"))
    expect(canAskForHostApproval()).toBe(true)
    let answer!: ReturnType<typeof askForHostApproval>
    act(() => {
      answer = askForHostApproval({ code: "SX12" })
    })
    page.rerender(route("runs"))
    expect(
      screen.getByRole("dialog", { name: "The Host is waiting for approval" })
    ).toHaveTextContent("SX12")
    page.unmount()
    expect(canAskForHostApproval()).toBe(false)
    render(route("tasks"))
    expect(screen.queryByRole("dialog")).toBeNull()
    await expect(answer).resolves.toBe("cancel")
  })

  it("renders children unchanged", () => {
    const { getByTestId } = render(
      <SchedulerLayout>
        <span data-testid="child">hi</span>
      </SchedulerLayout>
    )
    expect(getByTestId("child")).toBeInTheDocument()
  })

  it("exports a Metadata object with a title and description", () => {
    expect(metadata.title).toBe("Task Scheduler - Cognia")
    expect(typeof metadata.description).toBe("string")
  })
})
