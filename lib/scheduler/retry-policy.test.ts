import { DEFAULT_EXECUTION_CONFIG } from "@/types/scheduler"
import { createTaskStepRetry, defaultMaxRetries, taskRetryDelay } from "./retry-policy"

it("tries a workflow and a script once and everything else as often as the shared default", () => {
  expect(defaultMaxRetries("workflow")).toBe(0)
  expect(defaultMaxRetries("script")).toBe(0)
  expect(defaultMaxRetries("agent")).toBe(DEFAULT_EXECUTION_CONFIG.maxRetries)
  expect(DEFAULT_EXECUTION_CONFIG.maxRetries).toBeGreaterThan(0)
})

it("shares the remaining retry budget across individual steps", async () => {
  const config = { ...DEFAULT_EXECUTION_CONFIG, maxRetries: 2, retryDelay: 0 }
  const retry = createTaskStepRetry(config, 1, new AbortController().signal)
  const first = jest.fn().mockRejectedValueOnce(new Error("write")).mockResolvedValue("ok")
  const second = jest.fn().mockRejectedValue(new Error("other"))
  await expect(retry(first)).resolves.toBe("ok")
  await expect(retry(second)).rejects.toThrow("other")
  expect(first).toHaveBeenCalledTimes(2)
  expect(second).toHaveBeenCalledTimes(1)
})

it("honors the task delay cap and aborts during backoff", async () => {
  const config = {
    ...DEFAULT_EXECUTION_CONFIG,
    maxRetries: 3,
    retryDelay: 1000,
    maxRetryDelay: 1500,
  }
  expect(taskRetryDelay(config, 0, () => 0.5)).toBe(1125)
  expect(taskRetryDelay(config, 1, () => 0.5)).toBe(1500)
  const controller = new AbortController()
  const retry = createTaskStepRetry(config, 0, controller.signal)
  const step = jest.fn().mockRejectedValue(new Error("write"))
  const answer = retry(step)
  await Promise.resolve()
  controller.abort()
  await expect(answer).rejects.toMatchObject({ name: "AbortError" })
  expect(step).toHaveBeenCalledTimes(1)
})
