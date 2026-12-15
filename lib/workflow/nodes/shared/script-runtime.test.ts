import { evaluateWorkflowScript } from "./script-runtime"

it("isolates globals and passes only the supplied data", async () => {
  const data = { n: 2 }
  expect(
    await evaluateWorkflowScript("globalThis.marker=1; data.n++;return Promise.resolve(data.n)", {
      data,
    })
  ).toBe(3)
  expect(data.n).toBe(2)
  expect(
    await evaluateWorkflowScript(
      "return [typeof marker, typeof window, typeof process,typeof fetch]",
      {}
    )
  ).toEqual(Array(4).fill("undefined"))
})
it("rejects a pending promise and interrupts synchronous work", async () => {
  await expect(evaluateWorkflowScript("return new Promise(()=>{})", {})).rejects.toThrow(
    /unsettled/
  )
  let reads = 0
  const signal = {
    get aborted() {
      return ++reads > 4
    },
  } as AbortSignal
  await expect(
    evaluateWorkflowScript("let n=0;for(let i=0;i<10000000;i++) n+=i;return n", {}, signal)
  ).rejects.toThrow(/interrupt/i)
})
