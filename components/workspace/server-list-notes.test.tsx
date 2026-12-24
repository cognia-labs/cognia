/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}(${Object.values(values).join(",")})` : key,
  useFormatter: () => ({ dateTime: (date: Date) => `date(${date.getTime()})` }),
}))

import { CollabError } from "@/lib/collab/client"
import { MorePages, StaleAnswer } from "./server-list-notes"

it("says from when a list is once it could not be read again, and tries again", () => {
  const reload = jest.fn()
  const { rerender, container } = render(
    <StaleAnswer answer={{ readAt: 5, error: null, reload }} />
  )
  expect(container).toBeEmptyDOMElement()
  // Nothing was ever read: whoever shows the list says that itself.
  rerender(<StaleAnswer answer={{ readAt: null, error: new Error("x"), reload }} />)
  expect(container).toBeEmptyDOMElement()
  rerender(<StaleAnswer answer={{ readAt: 5, error: new CollabError(500, "down"), reload }} />)
  expect(screen.getByRole("alert")).toHaveTextContent(
    "serverList.stale(date(5),errors.server(down))"
  )
  fireEvent.click(screen.getByRole("button", { name: "serverList.retry" }))
  expect(reload).toHaveBeenCalledTimes(1)
})

it("offers the next page while there is one, and says why it did not come", () => {
  const loadMore = jest.fn()
  const list = { hasMore: true, loadingMore: false, loadMore, moreError: null as unknown }
  const { rerender, container } = render(<MorePages list={list} hint="1 of 9" />)
  expect(screen.getByText("1 of 9")).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "serverList.loadMore" }))
  expect(loadMore).toHaveBeenCalledTimes(1)
  rerender(<MorePages list={{ ...list, loadingMore: true }} />)
  expect(screen.getByRole("button")).toBeDisabled()
  rerender(<MorePages list={{ ...list, moreError: new CollabError(500, "down") }} />)
  expect(screen.getByRole("alert")).toHaveTextContent("serverList.moreFailed(errors.server(down))")
  rerender(<MorePages list={{ ...list, hasMore: false }} hint="gone" />)
  expect(container).toBeEmptyDOMElement()
})
