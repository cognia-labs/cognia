import { createTurnsInFlight } from "./turns-in-flight"

const settledIn = async (promise: Promise<void>) => {
  let settled = false
  void promise.then(() => {
    settled = true
  })
  await Promise.resolve()
  await Promise.resolve()
  return settled
}

it("has nothing to wait for when nobody works", async () => {
  const turns = createTurnsInFlight()
  expect(await settledIn(turns.afterNext())).toBe(true)
  expect(await settledIn(turns.afterAll())).toBe(true)
})

it("waits for the next turn to end, or for all of them", async () => {
  const turns = createTurnsInFlight()
  const [first, second] = [turns.enter(), turns.enter()]
  const next = turns.afterNext()
  const all = turns.afterAll()
  expect(await settledIn(next)).toBe(false)
  first()
  // Saying it twice does not end someone else's turn.
  first()
  expect(await settledIn(next)).toBe(true)
  expect(await settledIn(all)).toBe(false)
  second()
  expect(await settledIn(all)).toBe(true)
})

it("counts a turn that began while waiting", async () => {
  const turns = createTurnsInFlight()
  const first = turns.enter()
  const all = turns.afterAll()
  const second = turns.enter()
  first()
  expect(await settledIn(all)).toBe(false)
  second()
  expect(await settledIn(all)).toBe(true)
})
