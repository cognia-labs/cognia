/** Every component form the contract accepts, mounted through the Host render gate. */
import { act, render, screen } from "@testing-library/react"
import {
  Component,
  createElement,
  forwardRef,
  lazy,
  memo,
  Suspense,
  useState,
  type ComponentType,
} from "react"

import { configurePersonalDispatchFence } from "@/lib/execution/personal-operation"
import {
  bindPluginCallbacks,
  markPluginSynchronousRenderer,
  pluginExecutionContext,
} from "./invocation-identity"

const PLUGIN = "forms"

interface CardProps {
  label: string
}

/** What the component saw of its own identity on each render. */
const identities: unknown[] = []
const constructed = jest.fn()

/** A new component each time: a binding may leave its execution on the function it was given. */
function functionCard() {
  return function FunctionCard({ label }: CardProps) {
    identities.push(pluginExecutionContext(PLUGIN))
    const [clicks, setClicks] = useState(0)
    return (
      <button type="button" onClick={() => setClicks((count) => count + 1)}>
        {label} {clicks}
      </button>
    )
  }
}

/** React wants the second parameter declared. */
function refCard() {
  const draw = functionCard()
  return forwardRef<unknown, CardProps>(function RefCard(props, _ref) {
    return draw(props)
  })
}

class ClassCard extends Component<CardProps, { clicks: number }> {
  state = { clicks: 0 }
  constructor(props: CardProps) {
    super(props)
    constructed()
  }
  render() {
    return (
      <button type="button" onClick={() => this.setState({ clicks: this.state.clicks + 1 })}>
        {this.props.label} {this.state.clicks}
      </button>
    )
  }
}

const FORMS: Array<[string, () => ComponentType<CardProps>]> = [
  ["function", functionCard],
  ["class", () => ClassCard],
  ["memo", () => memo(functionCard())],
  ["memo of a class", () => memo(ClassCard)],
  ["forwardRef", refCard],
  ["memo of forwardRef", () => memo(refCard())],
  ["lazy", () => lazy(async () => ({ default: functionCard() }))],
  ["lazy of a class", () => lazy(async () => ({ default: ClassCard }))],
  ["lazy of memo", () => lazy(async () => ({ default: memo(functionCard()) }))],
]

/** As a module entry reaches a bridge, and as `ctx.*` receives a bare argument. */
const ROUTES: Array<[string, (component: ComponentType<CardProps>) => ComponentType<CardProps>]> = [
  ["module export", (Card) => bindPluginCallbacks(PLUGIN, { Card }).Card],
  ["direct argument", (Card) => Card],
]

const CASES = FORMS.flatMap(([form, make]) =>
  ROUTES.map(([route, hand]) => [form, route, make, hand] as const)
)

beforeEach(() => {
  identities.length = 0
  constructed.mockClear()
})

describe.each(CASES)("%s component as a %s", (_form, _route, make, hand) => {
  it("mounts, keeps its state and follows its props", async () => {
    const Bound = markPluginSynchronousRenderer(PLUGIN, hand(make()))
    const view = (label: string) => (
      <Suspense fallback="loading">
        <Bound label={label} />
      </Suspense>
    )
    const { rerender } = render(view("first"))
    const button = await screen.findByRole("button", { name: "first 0" })
    act(() => button.click())
    rerender(view("second"))
    expect(screen.getByRole("button", { name: "second 1" })).toBe(button)
  })

  it("runs none of the plugin's code until the run's content check has an answer", async () => {
    let cold = true
    const restore = configurePersonalDispatchFence(() => (cold ? undefined : false))
    try {
      const exports = bindPluginCallbacks(PLUGIN, { Card: make() }, () => ({
        executionRunId: "cold",
      }))
      const Bound = markPluginSynchronousRenderer(PLUGIN, exports.Card)
      const view = () => (
        <Suspense fallback="loading">
          <Bound label="gated" />
        </Suspense>
      )
      const { container, rerender } = render(view())
      expect(container).toBeEmptyDOMElement()
      expect(identities).toEqual([])
      expect(constructed).not.toHaveBeenCalled()
      cold = false
      rerender(view())
      expect(await screen.findByRole("button", { name: "gated 0" })).toBeInTheDocument()
    } finally {
      restore()
    }
  })
})

it.each(CASES.filter(([form]) => !form.includes("class")))(
  "renders a %s component handed over as a %s inside the plugin's identity",
  async (...testCase) => {
    const [, , make, hand] = testCase
    const Bound = markPluginSynchronousRenderer(PLUGIN, hand(make()))
    render(
      <Suspense fallback="loading">
        <Bound label="identity" />
      </Suspense>
    )
    await screen.findByRole("button", { name: "identity 0" })
    expect(identities.length).toBeGreaterThan(0)
    for (const seen of identities) expect(seen).toMatchObject({ executionRunId: "" })
  }
)

it("keeps the host around a lazy component on screen while it loads", () => {
  const Bound = markPluginSynchronousRenderer(
    PLUGIN,
    lazy(() => new Promise<{ default: ComponentType<CardProps> }>(() => {}))
  )
  render(
    <Suspense fallback="the whole surface is gone">
      <p>host</p>
      <Bound label="pending" />
    </Suspense>
  )
  expect(screen.getByText("host")).toBeVisible()
  expect(screen.queryByText("the whole surface is gone")).not.toBeInTheDocument()
})

it("keeps the author's own memo comparison", async () => {
  const Card = memo(functionCard(), () => true)
  const Bound = markPluginSynchronousRenderer(PLUGIN, bindPluginCallbacks(PLUGIN, { Card }).Card)
  const { rerender } = render(<Bound label="first" />)
  rerender(<Bound label="second" />)
  expect(screen.getByRole("button", { name: "first 0" })).toBeInTheDocument()
})

it.each([undefined, "div", createElement("div"), { render: functionCard() }])(
  "refuses %p and names where it came from",
  (value) => {
    expect(() =>
      markPluginSynchronousRenderer(PLUGIN, value as never, 'entry "card.js" export "Card"')
    ).toThrow(/^entry "card\.js" export "Card" is not a React component/)
  }
)
