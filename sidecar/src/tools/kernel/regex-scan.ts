import { Script, createContext } from "node:vm"

export function assertPatternLength(pattern: string) {
  if (pattern.length > 8192) throw new RangeError("regular expression pattern too long")
}

// The script is constant. Caller text and patterns stay data in the caller's
// closure. Apply the watchdog once per synchronous batch, never per line.
const script = new Script("scan()")
const context = createContext({})
export function boundedRegexScan(scan: () => void) {
  context.scan = scan
  try {
    script.runInContext(context, { timeout: 100 })
  } finally {
    delete context.scan
  }
}
