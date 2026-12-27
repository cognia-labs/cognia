/** @jest-environment node */

it("answers layout requests from the scope it is loaded in", async () => {
  // elkjs installs itself on `self` when there is no document, as in a worker.
  const scope = globalThis as { self?: unknown }
  const before = scope.self
  const answers: unknown[] = []
  const self: { onmessage?: (event: unknown) => void; postMessage(data: unknown): void } = {
    postMessage: (data) => answers.push(data),
  }
  scope.self = self
  try {
    await import("./elk-worker")
    self.onmessage?.({ data: { id: 1, cmd: "algorithms" } })
  } finally {
    scope.self = before
  }
  expect(answers).toEqual([{ id: 1, data: expect.any(Array) }])
})
