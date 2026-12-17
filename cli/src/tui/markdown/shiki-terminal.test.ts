import {
  diffLanguage,
  prepareDiffLanguage,
  shikiLines,
  subscribeDiffLanguage,
} from "./shiki-terminal"
const mockLoad = jest.fn()
const mockTokens = jest.fn((code: string) => ({
  tokens: code.split("\n").map((content) => [{ content, color: "#00ff00" }]),
}))
jest.mock("shiki/core", () => ({
  createHighlighterCore: async () => ({ loadLanguage: mockLoad, codeToTokens: mockTokens }),
}))
jest.mock("shiki/engine/javascript", () => ({ createJavaScriptRegexEngine: () => ({}) }))
jest.mock("shiki/langs/tsx.mjs", () => ({ default: [] }))
jest.mock("shiki/langs/jsx.mjs", () => ({ default: [] }))

it("distinguishes JSX/TSX from their base languages", () => {
  expect(["x.tsx", "x.ts", "x.jsx", "x.js"].map(diffLanguage)).toEqual([
    "tsx",
    "typescript",
    "jsx",
    "javascript",
  ])
})

it("shares a lazy load, updates subscribed renderers only once and bounds theme-specific tokens", async () => {
  const notify = jest.fn()
  const unsub = subscribeDiffLanguage(notify)
  expect(shikiLines("one\ntwo", "tsx", "dark")).toBeUndefined()
  await Promise.all([prepareDiffLanguage("tsx"), prepareDiffLanguage("tsx")])
  expect(notify).toHaveBeenCalledTimes(1)
  expect(mockLoad).toHaveBeenCalledTimes(1)
  const spans = shikiLines("one\ntwo", "tsx", "dark")
  expect(spans?.[1][0]).toMatchObject({ text: "two", color: "#00ff00" })
  expect(shikiLines("one\ntwo", "tsx", "dark")).toBe(spans)
  expect(shikiLines("one\ntwo", "tsx", "light")).not.toBe(spans)
  expect(mockTokens).toHaveBeenCalledTimes(2)
  expect(shikiLines("x".repeat(100000), "tsx", "dark")).toBeUndefined()
  unsub()
  await prepareDiffLanguage("jsx")
  expect(notify).toHaveBeenCalledTimes(1)
})
