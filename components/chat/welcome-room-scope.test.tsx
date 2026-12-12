/** @jest-environment jsdom */

import { render, screen } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations:
    () =>
    (key: string, values?: Record<string, unknown>): string =>
      values ? `${key}:${JSON.stringify(values)}` : key,
}))

let mockTeam: { id: string; name: string } | undefined
jest.mock("@/hooks/data", () => ({
  useClientLiveQuery: () => mockTeam,
}))
jest.mock("@/lib/db/teams", () => ({ getTeam: jest.fn() }))

import { WelcomeRoomScope } from "./welcome-room-scope"

describe("WelcomeRoomScope", () => {
  it("names the group chat the first message starts in", () => {
    mockTeam = { id: "t1", name: "前端评审" }
    render(<WelcomeRoomScope teamId="t1" />)
    expect(screen.getByTestId("welcome-room-scope")).toHaveTextContent('label:{"name":"前端评审"}')
  })

  it("says nothing while the group chat loads or once it is gone", () => {
    mockTeam = undefined
    const { container } = render(<WelcomeRoomScope teamId="t1" />)
    expect(container).toBeEmptyDOMElement()
  })
})
