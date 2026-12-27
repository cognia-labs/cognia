import { assertSelfContainedWorker, unbundledImports } from "./worker-entry"

const bytes = (source: string) => new TextEncoder().encode(source)

it("names every kind of import that points at another file, once and in source order", async () => {
  await expect(
    unbundledImports(`
      import { a } from "./a.js"
      import "../side-effect.js"
      export { b } from "./b.js"
      export * from "/abs/c.js"
      export default { fetch: async () => (await import("./lazy.js")).handle(a) }
      import again from "./a.js"
    `)
  ).resolves.toEqual(["./a.js", "../side-effect.js", "./b.js", "/abs/c.js", "./lazy.js"])
})

it("leaves out what the Workers runtime provides and what is not an import", async () => {
  await expect(
    unbundledImports(`
      import { DurableObject } from "cloudflare:workers"
      import { Buffer } from "node:buffer"
      const path = "./not-an-import.js"
      export const local = path
      export default { fetch: (request, env) => env.ASSETS.fetch(request) }
    `)
  ).resolves.toEqual([])
})

it("leaves a file it cannot parse to Cloudflare", async () => {
  await expect(unbundledImports("const = = {{{")).resolves.toEqual([])
})

it("refuses an entry that still needs a neighbouring file, and says which", async () => {
  await expect(
    assertSelfContainedWorker("dist/worker.js", bytes('import "./chunk-1.js"; export default {}'))
  ).rejects.toThrow("dist/worker.js still imports ./chunk-1.js")
  await expect(
    assertSelfContainedWorker("dist/worker.js", bytes("export default {}"))
  ).resolves.toBeUndefined()
})
