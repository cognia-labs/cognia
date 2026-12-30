/**
 * @jest-environment jsdom
 */
import { act, render } from "@testing-library/react"

let search = ""
let pathname = "/settings"
jest.mock("next/navigation", () => ({
  usePathname: () => pathname,
  useSearchParams: () => new URLSearchParams(search),
}))

import {
  getNavHistorySnapshot,
  navigateBack,
  resetNavHistory,
} from "@/hooks/desktop/use-nav-history"
import { NavHistoryRecorder } from "./nav-history-recorder"

function visit(path: string, query: string, hash = "") {
  pathname = path
  search = query
  window.history.pushState(null, "", `${path}${query ? `?${query}` : ""}${hash}`)
}

beforeEach(() => resetNavHistory())

test("records the whole address, so Back returns to the section it left", () => {
  visit("/settings", "section=about", "#licences")
  const { rerender } = render(<NavHistoryRecorder />)
  expect(getNavHistorySnapshot().canBack).toBe(false)

  visit("/logs", "")
  rerender(<NavHistoryRecorder />)
  expect(getNavHistorySnapshot().canBack).toBe(true)

  const push = jest.fn()
  act(() => navigateBack({ push } as never))
  expect(push).toHaveBeenCalledWith("/settings?section=about#licences")
})
