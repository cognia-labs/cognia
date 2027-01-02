import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { ComponentStage, stageProps } from "./component-stage"

jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))

it("stands on the page or on a picture of its own", () => {
  expect(stageProps("page")).toMatchObject({ "data-component-stage": "page" })
  expect(stageProps("page").style).not.toHaveProperty("backgroundImage")
  expect(stageProps("wallpaper").style?.backgroundImage).toContain("gradient(")
})

it("switches the ground and plays the opening again", async () => {
  const onGroundChange = jest.fn()
  const onReplay = jest.fn()
  render(
    <ComponentStage ground="page" onGroundChange={onGroundChange} onReplay={onReplay}>
      <button>inside</button>
    </ComponentStage>
  )
  // What is in the picture cannot be used.
  expect(screen.getByRole("img", { name: "label" })).toHaveAttribute("inert")
  await userEvent.click(screen.getByRole("radio", { name: "wallpaper" }))
  expect(onGroundChange).toHaveBeenCalledWith("wallpaper")
  await userEvent.click(screen.getByRole("button", { name: "replay" }))
  expect(onReplay).toHaveBeenCalled()
})

it("has nothing to play for what does not open", () => {
  render(
    <ComponentStage ground="page" onGroundChange={jest.fn()}>
      x
    </ComponentStage>
  )
  expect(screen.queryByRole("button", { name: "replay" })).not.toBeInTheDocument()
})
