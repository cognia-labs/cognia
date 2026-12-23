import { render } from "@testing-library/react"

import FleetPage from "./page"

const replace = jest.fn()
let searchParams = new URLSearchParams()
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace }),
  useSearchParams: () => searchParams,
}))
let props: { onFilter?: (filter?: string) => void } & Record<string, unknown> = {}
jest.mock("@/components/mobile/fleet/mobile-fleet-screen", () => ({
  MobileFleetScreen: (next: typeof props) => {
    props = next
    return null
  },
}))

beforeEach(() => {
  replace.mockReset()
})

it("hands the linked state and row to the screen, and drops a state it does not have", () => {
  searchParams = new URLSearchParams("state=awaiting&row=external%3Acodex%3As1")
  const view = render(<FleetPage />)
  expect(props).toMatchObject({ filter: "awaiting", linkedRowId: "external:codex:s1" })

  searchParams = new URLSearchParams("state=done")
  view.rerender(<FleetPage />)
  expect(props.filter).toBeUndefined()
  expect(props.linkedRowId).toBeUndefined()
})

it("keeps a chosen filter in the address", () => {
  searchParams = new URLSearchParams("row=chat%3As1")
  render(<FleetPage />)
  props.onFilter?.("failed")
  expect(replace).toHaveBeenLastCalledWith("/fleet?state=failed", { scroll: false })
  props.onFilter?.(undefined)
  expect(replace).toHaveBeenLastCalledWith("/fleet", { scroll: false })
})
