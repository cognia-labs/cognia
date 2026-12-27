const ROW_HEIGHT = 44
const LIST_HEIGHT = 100_000

/**
 * Mounts every row of a windowed list for the tests of the calling file. jsdom
 * lays nothing out, so such a list measures itself as 0 px tall and mounts
 * nothing. Call it at the top level of a test file.
 */
export function mountWindowedRows(): void {
  const measured: Array<[object, string, PropertyDescriptor]> = [
    [Element.prototype, "clientHeight", { get: () => LIST_HEIGHT }],
    [HTMLElement.prototype, "offsetHeight", { get: () => ROW_HEIGHT }],
    [Element.prototype, "scrollTo", { value: () => undefined }],
  ]
  const original = measured.map(([proto, key]) => Object.getOwnPropertyDescriptor(proto, key))
  beforeAll(() => {
    for (const [proto, key, descriptor] of measured) {
      Object.defineProperty(proto, key, { ...descriptor, configurable: true })
    }
  })
  afterAll(() => {
    measured.forEach(([proto, key], index) => {
      const before = original[index]
      if (before) Object.defineProperty(proto, key, before)
      else Reflect.deleteProperty(proto, key)
    })
  })
}
