/**
 * @jest-environment jsdom
 */
import { useContext } from "react"
import { render, screen } from "@testing-library/react"
import type { ChatSession } from "@cognia/agent-config-types"

import {
  SessionOverviewContext,
  type SessionOverviewContextValue,
} from "./session-overview-context"

function Consumer() {
  const value = useContext(SessionOverviewContext)
  return <div data-testid="ctx">{value ? `${value.session.id}:${value.messageCount}` : "none"}</div>
}

describe("SessionOverviewContext", () => {
  it("defaults to null and propagates provided session overview values", () => {
    const { rerender } = render(<Consumer />)
    expect(screen.getByTestId("ctx")).toHaveTextContent("none")

    const value: SessionOverviewContextValue = {
      session: { id: "s_1" } as ChatSession,
      messageCount: 4,
      onNavigate: jest.fn(),
    }
    rerender(
      <SessionOverviewContext.Provider value={value}>
        <Consumer />
      </SessionOverviewContext.Provider>
    )
    expect(screen.getByTestId("ctx")).toHaveTextContent("s_1:4")
  })
})
