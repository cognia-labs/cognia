import type {
  RuntimeMeterOptions,
  RuntimeMeterPricingPerToken,
} from "@cognia/agent-contracts/engine-mode"
import type { ConversationMessage } from "./wire/conversation.ts"
import { VERIFICATION_GUIDANCE, type VerificationBudget } from "./verification-budget.ts"

function validRates(rates: RuntimeMeterPricingPerToken) {
  return (
    rates &&
    [
      rates.inputUsd,
      rates.outputUsd,
      rates.cachedInputUsd === undefined ? 0 : rates.cachedInputUsd,
      rates.cacheWriteUsd === undefined ? 0 : rates.cacheWriteUsd,
    ].every((n) => Number.isFinite(n) && n >= 0)
  )
}

export function validateRuntimeOptions(options: {
  runtimeMeter?: RuntimeMeterOptions
  bashMaxTimeoutMs?: number
  contextPruneEnabled?: boolean
}) {
  const { bashMaxTimeoutMs: timeout, runtimeMeter: meter, contextPruneEnabled: prune } = options
  if (
    timeout !== undefined &&
    (!Number.isInteger(timeout) || timeout < 1000 || timeout > 86_400_000)
  )
    throw new Error("Invalid bashMaxTimeoutMs")
  if (prune !== undefined && typeof prune !== "boolean")
    throw new Error("Invalid contextPruneEnabled")
  if (meter === undefined) return
  const rates = meter?.pricingPerToken
  if (
    typeof meter?.enabled !== "boolean" ||
    (meter.factsOnly !== undefined && typeof meter.factsOnly !== "boolean") ||
    (meter.contextWindow !== undefined &&
      (!Number.isSafeInteger(meter.contextWindow) || meter.contextWindow <= 0)) ||
    (rates !== undefined &&
      (!validRates(rates) ||
        (rates.longContextAbove !== undefined &&
          (!Number.isSafeInteger(rates.longContextAbove) || rates.longContextAbove <= 0)) ||
        (rates.long !== undefined &&
          (!validRates(rates.long) || rates.longContextAbove === undefined))))
  ) {
    throw new Error("Invalid runtimeMeter")
  }
}

interface Usage {
  input: number
  output: number
  read: number
  write: number
  hourWrite?: number
  /** Missing token counts or charges without rates make the cumulative estimate unreliable. */
  unpriced?: boolean
}

export function createRuntimeMeter() {
  let options: RuntimeMeterOptions | undefined
  let turn = 0,
    step = 0,
    startedAt = 0
  let input = 0,
    output = 0,
    read = 0,
    write = 0
  let cost: number | undefined = 0
  return {
    start(next: RuntimeMeterOptions | undefined, turnIndex: number, startMs: number) {
      options = next
      turn = turnIndex
      step = 0
      startedAt = startMs
    },
    observe(usage: Usage | undefined) {
      step++
      if (!usage) {
        // Missing usage is not a free call. Keep the step and withhold cumulative cost.
        cost = undefined
        return
      }
      input += usage.input
      output += usage.output
      read += usage.read
      write += usage.write
      const base = options?.pricingPerToken
      const rates = base?.longContextAbove && usage.input > base.longContextAbove ? base.long : base
      const uncached = usage.input - usage.read - usage.write
      if (
        usage.unpriced ||
        !rates ||
        cost === undefined ||
        uncached < 0 ||
        usage.hourWrite ||
        (usage.read && rates.cachedInputUsd === undefined) ||
        (usage.write && rates.cacheWriteUsd === undefined)
      ) {
        cost = undefined
        return
      }
      cost +=
        uncached * rates.inputUsd +
        usage.read * (rates.cachedInputUsd ?? 0) +
        usage.write * (rates.cacheWriteUsd ?? 0) +
        usage.output * rates.outputUsd
    },
    metrics(contextTokens: number) {
      const bucket = (amount: number, total: number | undefined) =>
        total ? Math.min(100, 10 * Math.floor((10 * amount) / total)) : null
      return {
        step: step + 1,
        contextPctBucket: bucket(contextTokens, options?.contextWindow),
        cacheHitRatioBucket: bucket(read, input),
        costKnown: !!options?.pricingPerToken && cost !== undefined,
      }
    },
    line(contextTokens: number, budget: VerificationBudget, now: number) {
      const status = budget.snapshot()
      const seconds = (ms: number) => Math.max(0, Math.floor(ms / 1000)) + "s"
      const fields = [options?.enabled ? "[meter]" : "[verification]"]
      if (options?.enabled) {
        const window = options.contextWindow
        fields.push(
          "turn " + turn,
          "step " + (step + 1),
          "elapsed " + seconds(now - startedAt),
          "context ~" +
            contextTokens +
            (window ? "/" + window + " (" + Math.round((contextTokens / window) * 100) + "%)" : ""),
          "input " + input,
          "cached " + read,
          "write " + write,
          "output " + output
        )
        if (
          options.pricingPerToken &&
          cost !== undefined &&
          cost >= 0.00005 &&
          Number.isFinite(cost)
        )
          fields.push("~$" + cost.toFixed(4))
      }
      if (status.enabled)
        fields.push(
          "remaining " + seconds(status.remainingMs),
          "allowance " + seconds(status.verificationRemainingMs),
          "batch limit " + seconds(status.availableBatchMs),
          "completion reserve " + seconds(status.completionReserveMs)
        )
      if (status.enabled && options?.enabled && options.factsOnly === false)
        fields.push("\n" + VERIFICATION_GUIDANCE)
      return fields.length > 1 ? fields.join(" ") : ""
    },
  }
}

/** Called once per dispatch on a fresh projection, outside the SDK's carried message overrides. */
export function appendRuntimeMeter(
  messages: ConversationMessage[],
  line: string
): ConversationMessage[] {
  if (!line) return messages
  const last = messages.at(-1)
  if (last?.role !== "user") return [...messages, { role: "user", content: line }]
  const content = Array.isArray(last.content)
    ? [...last.content]
    : [{ type: "text", text: last.content }]
  const { providerOptions, ...user } = last
  const { anthropic, ...other } = (providerOptions ?? {}) as Record<string, Record<string, unknown>>
  if (anthropic?.cacheControl && content.length) {
    const i = content.length - 1
    const part = content[i]
    content[i] = {
      ...part,
      providerOptions: {
        ...part.providerOptions,
        anthropic: { ...part.providerOptions?.anthropic, cacheControl: anthropic.cacheControl },
      },
    }
    const stable = { ...anthropic }
    delete stable.cacheControl
    if (Object.keys(stable).length) other.anthropic = stable
    if (Object.keys(other).length) user.providerOptions = other
  } else if (providerOptions) user.providerOptions = providerOptions
  return [
    ...messages.slice(0, -1),
    { ...user, content: [...content, { type: "text", text: line }] },
  ]
}
