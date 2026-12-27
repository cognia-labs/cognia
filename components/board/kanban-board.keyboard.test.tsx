/**
 * @jest-environment jsdom
 */

/**
 * The keyboard drag against the real dnd-kit, with a laid-out board: what the
 * mocked suite beside this one cannot show is the order in which dnd-kit
 * settles its own state between two key presses.
 */

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, string>) =>
    vars ? `${key}:${Object.values(vars).join(",")}` : key,
}))

jest.mock("@/components/chat/motion/motion-reveal", () => ({
  useFlowMotion: () => ({ reduce: true, durationScale: 0 }),
}))

import { useSortable } from "@dnd-kit/sortable"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"

import { KanbanBoard } from "./kanban-board"

type Lane = "todo" | "doing" | "done"
interface Card {
  id: string
  lane: Lane
}

const LANES: Lane[] = ["todo", "doing", "done"]
/** Taller than a card's own distance to the next column, as on a large display. */
const COLUMN_HEIGHT = 1000

function SortableCard({ id }: { id: string }) {
  const { setNodeRef, attributes, listeners } = useSortable({ id })
  return (
    <div ref={setNodeRef} {...attributes} {...listeners} data-testid={`card-${id}`}>
      {id}
    </div>
  )
}

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
  } as DOMRect
}

/** Three columns of 264px with 12px gaps, cards 100px tall under a 44px header. */
function layout(element: Element): DOMRect {
  const testId = element.getAttribute("data-testid") ?? ""
  const lane = LANES.findIndex((candidate) => testId === `k-column-${candidate}`)
  if (lane !== -1) return rect(12 + lane * 276, 0, 264, COLUMN_HEIGHT)
  if (testId.startsWith("card-") || testId === "clone") {
    const column = element.closest('[data-testid^="k-column-"]')
    const left = column ? layout(column).left + 8 : 20
    const siblings = column ? [...column.querySelectorAll('[data-testid^="card-"]')] : []
    return rect(left, 44 + Math.max(0, siblings.indexOf(element)) * 108, 248, 100)
  }
  return element.querySelector('[data-testid="clone"]')
    ? rect(20, 44, 248, 100)
    : rect(0, 0, 1200, COLUMN_HEIGHT)
}

function renderBoard(cards: readonly Card[], canReorder?: (card: Card) => boolean) {
  const onDrop = jest.fn()
  render(
    <KanbanBoard<Lane, Card>
      columns={LANES.map((lane) => ({ id: lane, items: cards.filter((c) => c.lane === lane) }))}
      itemId={(card) => card.id}
      itemLabel={(card) => card.id}
      columnLabel={(lane) => lane}
      dropId={(lane) => `col:${lane}`}
      renderCard={(card) => <SortableCard id={card.id} />}
      renderOverlay={(card) => <div data-testid="clone">{card.id}</div>}
      canReorder={canReorder}
      onDrop={onDrop}
      testId="board"
      testIdPrefix="k"
    />
  )
  return onDrop
}

/** One key press, then only the microtasks a browser runs before the next one. */
async function press(code: string) {
  document.dispatchEvent(new KeyboardEvent("keydown", { code, bubbles: true, cancelable: true }))
  for (let i = 0; i < 5; i += 1) await Promise.resolve()
}

async function pickUp(id: string) {
  const card = screen.getByTestId(`card-${id}`)
  card.focus()
  fireEvent.keyDown(card, { code: "Space" })
  await screen.findByTestId("clone")
  // The sensor starts listening in a task of its own, after the pick-up.
  await new Promise((resolve) => setTimeout(resolve, 20))
}

const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }

beforeEach(() => {
  jest.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
    this: Element
  ) {
    return layout(this)
  })
  // React's own scheduling is the thing under test; `act` would settle it.
  actEnvironment.IS_REACT_ACT_ENVIRONMENT = false
})

afterEach(() => {
  actEnvironment.IS_REACT_ACT_ENVIRONMENT = true
  jest.restoreAllMocks()
})

describe("KanbanBoard keyboard drag", () => {
  it("lands in the next column when Space follows the arrow at once", async () => {
    const onDrop = renderBoard([{ id: "a", lane: "todo" }])
    await pickUp("a")
    await press("ArrowRight")
    await press("Space")
    await waitFor(() => expect(onDrop).toHaveBeenCalledWith("a", "col:doing"))
  })

  it("crosses two columns on two quick arrows", async () => {
    const onDrop = renderBoard([{ id: "a", lane: "todo" }])
    await pickUp("a")
    await press("ArrowRight")
    await press("ArrowRight")
    await press("Space")
    await waitFor(() => expect(onDrop).toHaveBeenCalledWith("a", "col:done"))
  })

  it("targets the card it is held over in the next column", async () => {
    const onDrop = renderBoard([
      { id: "a", lane: "todo" },
      { id: "b", lane: "doing" },
      { id: "c", lane: "doing" },
    ])
    await pickUp("a")
    await press("ArrowRight")
    await press("Space")
    await waitFor(() => expect(onDrop).toHaveBeenCalledWith("a", "b"))
  })

  it("keeps a card that cannot be reordered in its own place", async () => {
    const onDrop = renderBoard(
      [
        { id: "a", lane: "todo" },
        { id: "b", lane: "todo" },
      ],
      () => false
    )
    await pickUp("a")
    await press("ArrowDown")
    await press("Space")
    await waitFor(() => expect(onDrop).toHaveBeenCalledWith("a", "a"))
  })
})
