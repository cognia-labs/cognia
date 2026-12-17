import { Suspense } from "react"
import type { ComponentProps } from "react"
import { render, screen } from "@testing-library/react"
import { CompanionTranscriptMessages, MessageList } from "./transcripts.dev"

const mockImported = jest.fn()
jest.mock("./message-list", () => {
  mockImported("local")
  return { MessageList: () => <p>Local history</p> }
})
jest.mock("./companion-transcript-messages", () => {
  mockImported("companion")
  return { CompanionTranscriptMessages: () => <p>Remote history</p> }
})

it("loads just the selected renderer and reuses it after switching back", async () => {
  const local = <MessageList {...({} as ComponentProps<typeof MessageList>)} />
  const remote = (
    <CompanionTranscriptMessages {...({} as ComponentProps<typeof CompanionTranscriptMessages>)} />
  )
  expect(mockImported).not.toHaveBeenCalled()
  const { rerender } = render(<Suspense>{local}</Suspense>)
  expect(await screen.findByText("Local history")).toBeVisible()
  expect(mockImported.mock.calls).toEqual([["local"]])
  rerender(<Suspense>{remote}</Suspense>)
  expect(await screen.findByText("Remote history")).toBeVisible()
  rerender(<Suspense>{local}</Suspense>)
  expect(screen.getByText("Local history")).toBeVisible()
  expect(mockImported.mock.calls).toEqual([["local"], ["companion"]])
})
