import { render } from "@testing-library/react"
import type { IntegrationsConsoleProps } from "@/components/integrations/integrations-console"

const mockReplace = jest.fn()
let mockParams = new URLSearchParams()
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: mockReplace }),
  useSearchParams: () => mockParams,
}))
let mockProps: IntegrationsConsoleProps
jest.mock("@/components/integrations/integrations-console", () => ({
  INTEGRATION_TABS: ["accounts", "subscriptions", "approvals", "audit"],
  IntegrationsConsole: (props: IntegrationsConsoleProps) => {
    mockProps = props
    return null
  },
}))

import IntegrationsPage from "./page"

const open = (query: string) => {
  mockParams = new URLSearchParams(query)
  render(<IntegrationsPage />)
  return { tab: mockProps.tab, account: mockProps.integrationAccountId }
}

it("reads the place from the address, and an unknown tab as the accounts", () => {
  expect(open("")).toEqual({ tab: "accounts", account: undefined })
  expect(open("tab=audit&account=a1")).toEqual({ tab: "audit", account: "a1" })
  expect(open("tab=nonsense")).toEqual({ tab: "accounts", account: undefined })
})

it("writes it back in the shortest form", () => {
  open("")
  mockProps.onNavigate({ tab: "accounts" })
  mockProps.onNavigate({ tab: "accounts", integrationAccountId: "a b" })
  mockProps.onNavigate({ tab: "approvals", integrationAccountId: "a1" })
  expect(mockReplace.mock.calls).toEqual([
    ["/integrations"],
    ["/integrations?account=a+b"],
    ["/integrations?tab=approvals&account=a1"],
  ])
})
