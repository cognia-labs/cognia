import { defaultLoopRounds, MAX_LOOP_ROUNDS } from "./loop-limits"

it("limits a loop that counts its rounds only by the ceiling, and a condition much earlier", () => {
  expect(defaultLoopRounds("forEach")).toBe(MAX_LOOP_ROUNDS)
  expect(defaultLoopRounds("times")).toBe(MAX_LOOP_ROUNDS)
  expect(defaultLoopRounds("while")).toBe(1_000)
})
