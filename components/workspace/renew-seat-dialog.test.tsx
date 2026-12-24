/** @jest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("next-intl", () => ({
  useTranslations: (namespace: string) => (key: string, values?: Record<string, unknown>) =>
    `${namespace}.${key}${values ? `:${Object.values(values).join(",")}` : ""}`,
  useFormatter: () => ({ dateTime: (date: Date) => `date(${date.getTime()})` }),
}))

import { RenewSeatDialog } from "./renew-seat-dialog"

const DAY = 86_400_000

describe("RenewSeatDialog", () => {
  it("is closed without a target", () => {
    render(
      <RenewSeatDialog target={null} busy={false} onCancel={jest.fn()} onConfirm={jest.fn()} />
    )
    expect(screen.queryByTestId("workspace-renew-seat")).not.toBeInTheDocument()
  })

  it("says the current end and renews 30 days from now by default", () => {
    const onConfirm = jest.fn()
    render(
      <RenewSeatDialog
        target={{ userId: "usr_gus", name: "Gus", expiresAt: 5 * DAY }}
        busy={false}
        onCancel={jest.fn()}
        onConfirm={onConfirm}
        now={() => 1_000}
      />
    )
    expect(screen.getByTestId("workspace-renew-seat")).toHaveTextContent(
      `workspace.members.renew.currentEnd:date(${5 * DAY})`
    )
    fireEvent.click(screen.getByTestId("workspace-renew-seat-confirm"))
    expect(onConfirm).toHaveBeenCalledWith(1_000 + 30 * DAY)
  })

  it("makes a seat last, or picks a longer term", async () => {
    const user = userEvent.setup()
    const onConfirm = jest.fn()
    render(
      <RenewSeatDialog
        target={{ userId: "usr_gus", name: "Gus" }}
        busy={false}
        onCancel={jest.fn()}
        onConfirm={onConfirm}
        now={() => 0}
      />
    )
    expect(screen.getByTestId("workspace-renew-seat")).toHaveTextContent(
      "workspace.members.renew.noEnd"
    )
    await user.click(screen.getByTestId("workspace-renew-seat-term"))
    await user.click(
      await screen.findByRole("option", { name: "workspace.members.renew.termDays:180" })
    )
    fireEvent.click(screen.getByTestId("workspace-renew-seat-confirm"))
    expect(onConfirm).toHaveBeenLastCalledWith(180 * DAY)
    await user.click(screen.getByTestId("workspace-renew-seat-term"))
    await user.click(
      await screen.findByRole("option", { name: "workspace.members.renew.termNone" })
    )
    fireEvent.click(screen.getByTestId("workspace-renew-seat-confirm"))
    expect(onConfirm).toHaveBeenLastCalledWith(null)
  })

  it("holds while a write is in flight", () => {
    render(
      <RenewSeatDialog
        target={{ userId: "u", name: "U" }}
        busy
        onCancel={jest.fn()}
        onConfirm={jest.fn()}
      />
    )
    expect(screen.getByTestId("workspace-renew-seat-confirm")).toBeDisabled()
  })

  it("starts over on every opening and person, but keeps the choice when only the end changed (M03, M01)", async () => {
    const user = userEvent.setup()
    const onConfirm = jest.fn()
    const dialog = (target: React.ComponentProps<typeof RenewSeatDialog>["target"]) => (
      <RenewSeatDialog
        target={target}
        busy={false}
        onCancel={jest.fn()}
        onConfirm={onConfirm}
        now={() => 0}
      />
    )
    const lasting = async () => {
      await user.click(screen.getByTestId("workspace-renew-seat-term"))
      await user.click(
        await screen.findByRole("option", { name: "workspace.members.renew.termNone" })
      )
    }
    const confirmed = () => {
      fireEvent.click(screen.getByTestId("workspace-renew-seat-confirm"))
      return onConfirm.mock.lastCall![0]
    }
    const a = { userId: "a", name: "A" }
    const { rerender } = render(dialog(a))
    await lasting()
    rerender(dialog({ ...a, expiresAt: 9, changedMeanwhile: true }))
    expect(screen.getByTestId("workspace-renew-changed")).toBeVisible()
    expect(confirmed()).toBeNull()
    // Cancelled, then the same person again.
    rerender(dialog(null))
    rerender(dialog(a))
    expect(confirmed()).toBe(30 * DAY)
    await lasting()
    rerender(dialog({ userId: "b", name: "B" }))
    expect(confirmed()).toBe(30 * DAY)
  })

  it("only ever gives an end where one must be set (A02)", async () => {
    const user = userEvent.setup()
    const onConfirm = jest.fn()
    render(
      <RenewSeatDialog
        mustEnd
        target={{ userId: "usr_gus", name: "Gus" }}
        busy={false}
        onCancel={jest.fn()}
        onConfirm={onConfirm}
        now={() => 0}
      />
    )
    expect(screen.getByTestId("workspace-renew-seat")).toHaveTextContent("renew.titleLimit:Gus")
    await user.click(screen.getByTestId("workspace-renew-seat-term"))
    expect(await screen.findAllByRole("option")).toHaveLength(4)
    expect(screen.queryByRole("option", { name: "workspace.members.renew.termNone" })).toBeNull()
    await user.keyboard("{Escape}")
    fireEvent.click(screen.getByTestId("workspace-renew-seat-confirm"))
    expect(onConfirm).toHaveBeenCalledWith(30 * DAY)
  })
})
