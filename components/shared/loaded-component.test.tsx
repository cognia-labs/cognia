import { Component, type ReactNode } from "react"
import { act, fireEvent, render, screen } from "@testing-library/react"
import { renderToString } from "react-dom/server"

import { loadedComponent } from "./loaded-component"

const Loading = () => <p>loading</p>
const Part = ({ name }: { name: string }) => <p>part {name}</p>

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

class Boundary extends Component<{ children: ReactNode }, { error: unknown }> {
  state = { error: undefined as unknown }
  static getDerivedStateFromError(error: unknown) {
    return { error }
  }
  render() {
    if (!this.state.error) return this.props.children
    return (
      <button onClick={() => this.setState({ error: undefined })}>
        {String(this.state.error)}
      </button>
    )
  }
}

it("draws the part in the next task once its chunk arrives, without a pause after the loading screen", async () => {
  jest.useFakeTimers()
  try {
    const chunk = deferred<typeof Part>()
    const Loaded = loadedComponent(() => chunk.promise, Loading)
    render(<Loaded name="a" />)
    expect(screen.getByText("loading")).toBeInTheDocument()
    await act(async () => chunk.resolve(Part))
    // Not in the task that is already drawing the providers above.
    expect(screen.getByText("loading")).toBeInTheDocument()
    await act(() => jest.advanceTimersByTimeAsync(0))
    // Suspense would hold the loading screen here for 300 ms.
    expect(screen.getByText("part a")).toBeInTheDocument()
    expect(screen.queryByText("loading")).not.toBeInTheDocument()
  } finally {
    jest.useRealTimers()
  }
})

it("loads once for every mount and then draws at once", async () => {
  const load = jest.fn(async () => Part)
  const Loaded = loadedComponent(load, Loading)
  const first = render(
    <>
      <Loaded name="a" />
      <Loaded name="b" />
    </>
  )
  await screen.findByText("part b")
  first.unmount()
  render(<Loaded name="c" />)
  expect(screen.getByText("part c")).toBeInTheDocument()
  expect(load).toHaveBeenCalledTimes(1)
})

it("throws a failed chunk to the error boundary and asks again on retry", async () => {
  const error = jest.spyOn(console, "error").mockImplementation(() => undefined)
  const load = jest.fn<Promise<typeof Part>, []>().mockRejectedValueOnce(new Error("offline"))
  load.mockResolvedValueOnce(Part)
  const Loaded = loadedComponent(load, Loading)
  render(
    <Boundary>
      <Loaded name="a" />
    </Boundary>
  )
  fireEvent.click(await screen.findByRole("button", { name: "Error: offline" }))
  expect(await screen.findByText("part a")).toBeInTheDocument()
  expect(load).toHaveBeenCalledTimes(2)
  error.mockRestore()
})

it("renders the loading screen on the server and nothing when it has none", () => {
  const load = jest.fn(async () => Part)
  const Quiet = loadedComponent(load)
  const Loaded = loadedComponent(load, Loading)
  expect(renderToString(<Loaded name="a" />)).toBe("<p>loading</p>")
  expect(renderToString(<Quiet name="a" />)).toBe("")
  expect(load).not.toHaveBeenCalled()
})
