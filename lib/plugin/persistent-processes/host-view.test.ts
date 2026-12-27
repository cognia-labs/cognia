import { loadProcessView, provideProcessView } from "./host-view"

describe("the view for plugins", () => {
  it("draws nothing until the app hands one over", async () => {
    const { default: Nothing } = await loadProcessView()
    expect((Nothing as (props: object) => unknown)({})).toBeNull()
  })

  it("is the app's, loaded when a plugin renders it", async () => {
    const View = () => null
    const loader = jest.fn(async () => ({ default: View }))
    provideProcessView(loader)
    expect(loader).not.toHaveBeenCalled()
    await expect(loadProcessView()).resolves.toEqual({ default: View })
  })
})
