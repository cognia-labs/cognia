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
it("keeps every escape inside the guest", async () => {
  const exit = jest.spyOn(process, "exit").mockImplementation(() => undefined as never)
  const globals = "typeof process + typeof require + typeof fetch + typeof window"
  const absent = "undefined".repeat(4)
  await expect(evaluateWorkflowScript("process.exit(70)", {})).rejects.toThrow(/not defined/)
  await expect(evaluateWorkflowScript("return import('node:fs')", {})).rejects.toThrow(
    /could not load module/
  )
  for (const reach of ["(function(){})", "upstream.constructor", "(async () => {})"]) {
    expect(
      await evaluateWorkflowScript(
        `return ${reach}.constructor(${JSON.stringify(`return ${globals}`)})()`,
        { upstream: { a: 1 } }
      )
    ).toBe(absent)
  }
  // Closing the wrapper early leaves the function, not the guest.
  await expect(
    evaluateWorkflowScript(`}); throw new Error(${globals}); (async function(){`, {})
  ).rejects.toThrow(absent)
  expect(exit).not.toHaveBeenCalled()
  exit.mockRestore()
})
it("shares nothing between two scripts, or with the host", async () => {
  await evaluateWorkflowScript("Object.prototype.leak = 1; globalThis.leak = 1", {})
  expect(({} as { leak?: number }).leak).toBeUndefined()
  expect(await evaluateWorkflowScript("return [typeof leak, typeof ({}).leak]", {})).toEqual([
    "undefined",
    "undefined",
  ])
})
it.each([
  ["strings", "const a=[]; for(;;) a.push('x'.repeat(1e6)+a.length)"],
  ["buffers", "const a=[]; for(;;) a.push(new Uint8Array(1e6))"],
  ["small objects", "const a=[]; for(;;) a.push({ i: a.length })"],
  ["promise jobs", "const f=()=>Promise.resolve().then(f); return f()"],
])("stops a script that fills its memory with %s at 32 MB", async (_name, body) => {
  const memories: WebAssembly.Memory[] = []
  const Memory = WebAssembly.Memory
  const spy = jest.spyOn(WebAssembly, "Memory").mockImplementation((descriptor) => {
    memories.push(new Memory(descriptor))
    return memories.at(-1)!
  })
  try {
    await expect(evaluateWorkflowScript(body, {})).rejects.toThrow(/^out of memory: .* 32 MB$/)
  } finally {
    spy.mockRestore()
  }
  expect(memories).toHaveLength(1)
  expect(memories[0].buffer.byteLength).toBeLessThanOrEqual(32 * 1024 * 1024)
  expect(await evaluateWorkflowScript("return 1", {})).toBe(1)
})
it("takes a few megabytes of input, and says so when it is too much", async () => {
  const size = (upstream: string) => evaluateWorkflowScript("return upstream.length", { upstream })
  expect(await size("x".repeat(6e6))).toBe(6e6)
  await expect(size("x".repeat(15e6))).rejects.toThrow(/^out of memory/)
  // Few characters, many bytes: no room to even place the text.
  await expect(size("汉".repeat(12e6))).rejects.toThrow(/^out of memory/)
})
it("reports what the script threw", async () => {
  const thrown = (body: string) => evaluateWorkflowScript(body, {}).catch((error) => error.message)
  expect(await thrown("throw new TypeError('bad')")).toBe("bad")
  expect(await thrown("await null; throw 'later'")).toBe("later")
  expect(await thrown("throw { code: 7 }")).toBe('{"code":7}')
  expect(await thrown("throw null")).toBe("null")
  expect(await thrown("const f=()=>f()+1; return f()")).toMatch(/stack/i)
})
it("returns JSON, and fails on a result that has none", async () => {
  expect(
    await evaluateWorkflowScript("return { at: new Date(0), skip() {}, none: undefined }", {})
  ).toEqual({ at: "1970-01-01T00:00:00.000Z" })
  expect(await evaluateWorkflowScript("return null", {})).toBeNull()
  expect(await evaluateWorkflowScript("return", {})).toBeUndefined()
  await expect(evaluateWorkflowScript("const a = {}; a.a = a; return a", {})).rejects.toThrow(
    /circular/
  )
  await expect(evaluateWorkflowScript("return { n: 1n }", {})).rejects.toThrow(/BigInt/)
  expect(
    await evaluateWorkflowScript("JSON.stringify = () => 'not json'; return { a: 1 }", {})
  ).toEqual({ a: 1 })
})
it("names the time limit when a script runs past it", async () => {
  let now = 0
  const clock = jest.spyOn(performance, "now").mockImplementation(() => (now += 100))
  try {
    await expect(evaluateWorkflowScript("for(;;){}", {})).rejects.toThrow(/longer than 5 seconds/)
    await expect(evaluateWorkflowScript("return { toJSON() { for(;;){} } }", {})).rejects.toThrow(
      /longer than 5 seconds/
    )
  } finally {
    clock.mockRestore()
  }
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
