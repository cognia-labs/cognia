import { render, screen } from "@testing-library/react"
import { AppearancePreview } from "./appearance-preview"

jest.mock("next-intl", () => ({
  useTranslations: () =>
    Object.assign((key: string) => key, {
      rich: (_key: string, tags: Record<string, (chunks: string) => React.ReactNode>) => (
        <>
          {tags.link("a link")} {tags.code("a name")}
        </>
      ),
    }),
}))

it("shows a conversation through the live tokens", () => {
  render(<AppearancePreview className="extra" />)
  const preview = screen.getByTestId("appearance-preview")
  expect(preview).toHaveClass("extra")
  expect(screen.getByText("question")).toBeInTheDocument()
  // `--link` has no Tailwind colour of its own; a made-up class would paint it black.
  expect(screen.getByText("a link")).toHaveClass("text-(--link)")
  expect(screen.getByText("a name").tagName).toBe("CODE")
})

it("is a picture: nothing in it can be reached", () => {
  render(<AppearancePreview />)
  const preview = screen.getByRole("img", { name: "label" })
  expect(preview).toHaveAttribute("inert")
})
