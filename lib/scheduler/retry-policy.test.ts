import { DEFAULT_EXECUTION_CONFIG } from "@/types/scheduler"
import { defaultMaxRetries } from "./retry-policy"

it("tries a workflow once and everything else as often as the shared default", () => {
  expect(defaultMaxRetries("workflow")).toBe(0)
  expect(defaultMaxRetries("agent")).toBe(DEFAULT_EXECUTION_CONFIG.maxRetries)
  expect(DEFAULT_EXECUTION_CONFIG.maxRetries).toBeGreaterThan(0)
})
