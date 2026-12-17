import { renderToStaticMarkup } from "react-dom/server"
import WindowLayout from "./layout"
import WindowLoading from "./loading"
import WindowError from "./error"
import WindowNotFound from "./not-found"

jest.mock("@/components/runtime/lightweight-route-shell", () => ({
  RuntimeThemeProvider: ({ children }: { children: React.ReactNode }) => (
    <div className="theme">{children}</div>
  ),
}))
jest.mock("@/components/providers/lightweight-providers", () => ({
  LightweightProviders: ({ children }: { children: React.ReactNode }) => (
    <div className="lightweight">{children}</div>
  ),
}))
jest.mock("@/components/error/error-page", () => ({
  ErrorPage: ({ variant }: { variant: string }) => <main>{variant}</main>,
}))

it("mounts the window providers unconditionally, including before pathname hydration", () => {
  expect(
    renderToStaticMarkup(
      <WindowLayout>
        <main>overlay</main>
      </WindowLayout>
    )
  ).toBe('<div class="theme"><div class="lightweight"><main>overlay</main></div></div>')
})

it("keeps loading transparent and preserves route error and not-found handling", () => {
  expect(renderToStaticMarkup(<WindowLoading />)).toBe("")
  expect(renderToStaticMarkup(<WindowNotFound />)).toBe("<main>not-found</main>")
  const error = new Error("window")
  const reset = jest.fn()
  expect(WindowError({ error, reset }).props).toEqual({ error, reset, variant: "error" })
})
