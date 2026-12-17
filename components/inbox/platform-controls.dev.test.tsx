import { render, screen } from "@testing-library/react"
import { Suspense, type ReactNode } from "react"
import { ConversationHeader, HistoryLoadEarlier, InboxNoticeArea } from "./platform-controls.dev"

// Match the App Router alias used by the dev server.
jest.mock("next/dynamic", () => jest.requireActual("next/dist/shared/lib/app-dynamic"))

const mockImported = jest.fn()
jest.mock("./conversation-header", () => {
  mockImported("header")
  return { ConversationHeader: ({ title }: { title: string }) => <h2>{title}</h2> }
})
jest.mock("./history-load-earlier", () => {
  mockImported("history")
  return { HistoryLoadEarlier: ({ adapterId }: { adapterId: string }) => <p>{adapterId}</p> }
})
jest.mock("./notices/notice-area", () => {
  mockImported("notices")
  return {
    InboxNoticeArea: ({ conversationKey }: { conversationKey: string }) => <p>{conversationKey}</p>,
  }
})

it("loads only the controls mounted by the bound conversation", async () => {
  const workspace = (controls?: ReactNode) => (
    <Suspense fallback={<p>Restoring workspace</p>}>
      <nav>Conversations</nav>
      {controls}
    </Suspense>
  )
  expect(mockImported).not.toHaveBeenCalled()
  const { rerender } = render(workspace())
  const sidebar = screen.getByRole("navigation")
  rerender(workspace(<InboxNoticeArea conversationKey="room" />))
  expect(sidebar).toBeVisible()
  expect(await screen.findByText("room")).toBeVisible()
  expect(mockImported.mock.calls).toEqual([["notices"]])
  rerender(
    workspace(
      <>
        <ConversationHeader
          conversationKey="room"
          sessionId="session"
          title="Topic"
          platform="slack"
          policy={undefined}
        />
        <HistoryLoadEarlier conversationKey="room" adapterId="adapter" />
      </>
    )
  )
  expect(sidebar).toBeVisible()
  expect(await screen.findByRole("heading", { name: "Topic" })).toBeVisible()
  expect(await screen.findByText("adapter")).toBeVisible()
  expect(sidebar).toBeVisible()
  expect(mockImported).toHaveBeenCalledTimes(3)
})
