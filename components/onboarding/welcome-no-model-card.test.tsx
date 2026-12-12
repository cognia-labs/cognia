/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react"

const push = jest.fn()
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push }),
  usePathname: () => "/",
}))

jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))

import { onboardingHref } from "@/lib/onboarding/route"
import { WelcomeNoModelCard } from "./welcome-no-model-card"

beforeEach(() => {
  jest.clearAllMocks()
})

describe("WelcomeNoModelCard", () => {
  it("says no model is connected yet, as a labelled card on the page", () => {
    render(<WelcomeNoModelCard />)
    const card = screen.getByTestId("welcome-no-model")
    expect(card).toHaveAttribute("data-variant", "card")
    expect(screen.getByRole("region", { name: "title" })).toBe(card)
    expect(screen.getByText("description")).toBeInTheDocument()
  })

  it("connects a model through the setup flow's model step, like the other gap doors", () => {
    render(<WelcomeNoModelCard />)
    const connect = screen.getByTestId("welcome-no-model-connect")
    expect(connect).toHaveTextContent("cta")
    fireEvent.click(connect)
    expect(push).toHaveBeenCalledWith(onboardingHref("model"))
  })
})
