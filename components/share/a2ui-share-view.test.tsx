import { render, screen } from "@testing-library/react"
import A2UIShareView from "./a2ui-share-view"

it("shows the fallback when the a2ui JSON lacks an app", () => {
  render(
    <A2UIShareView
      payload={{ kind: "a2ui", mime: "application/json", data: "{}", encoding: "utf8" }}
    />
  )
  expect(screen.getByText("This shared app could not be loaded.")).toBeInTheDocument()
})
