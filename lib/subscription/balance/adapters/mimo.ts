// Xiaomi MiMo pay-as-you-go credit balance adapter.
//
// Verified endpoint (2026-11): GET https://api.xiaomimimo.com/v1/platform/balance
// with `Authorization: Bearer <sk-...>` →
//   { balance_infos: [{ currency, total_available, cash_balance, gift_balance,
//       frozen_balance, credit_limit, credit_available }] }
// Zero available balance is a valid reading (never treated as an invalid key).
// Note: Token Plan keys (`tp-...`) hit `token-plan-*.xiaomimimo.com` and are
// handled by the `mimo-token-plan` descriptor in `limits/descriptor/catalog.ts`.

import type {
  BalanceAdapter,
  BalanceQuery,
  BalanceRequestDescriptor,
  BalanceSnapshot,
} from "@cognia/plugin-contract/types/subscription/index"

import { apiRootOf, bearer, errorSnapshot, parseJsonObject, toNum } from "./_shared"

const MIMO_TOKEN_PLAN_HOST_RE = /token-plan-[a-z0-9-]+\.xiaomimimo\.com/i

export const mimoBalanceAdapter: BalanceAdapter = {
  key: "mimo",

  matches(q) {
    if (q.baseUrl && MIMO_TOKEN_PLAN_HOST_RE.test(q.baseUrl)) return false
    if (
      q.providerKey === "mimo" ||
      q.providerKey === "xiaomi-mimo" ||
      q.providerKey === "xiaomi-mimo-anthropic"
    ) {
      return true
    }
    return q.baseUrl?.includes("api.xiaomimimo.com") ?? false
  },

  request(q: BalanceQuery): BalanceRequestDescriptor {
    return {
      url: `${apiRootOf(q.baseUrl)}/v1/platform/balance`,
      headers: bearer(q.token),
    }
  },

  parse(status: number, body: string, q: BalanceQuery): BalanceSnapshot {
    const obj = parseJsonObject(body)
    if (status < 200 || status >= 300 || !obj) {
      return errorSnapshot(q, "credit", `HTTP ${status}`, obj ?? {})
    }
    const infos = obj.balance_infos
    const first =
      Array.isArray(infos) && infos.length > 0 ? (infos[0] as Record<string, unknown>) : null
    if (!first) {
      return errorSnapshot(q, "credit", "no balance_infos", obj)
    }
    const explicitAvailable = toNum(first.total_available)
    const cash = toNum(first.cash_balance)
    const gift = toNum(first.gift_balance)
    const frozen = toNum(first.frozen_balance)
    const creditAvailable = toNum(first.credit_available)
    if (
      explicitAvailable === undefined &&
      cash === undefined &&
      gift === undefined &&
      creditAvailable === undefined
    ) {
      return errorSnapshot(q, "credit", "missing balance fields", obj)
    }
    const currency = typeof first.currency === "string" && first.currency ? first.currency : "CNY"
    const frozenAmt = frozen ?? 0
    const derivedTotal = (cash ?? 0) + (gift ?? 0) + (creditAvailable ?? 0)
    const remaining =
      explicitAvailable !== undefined ? explicitAvailable : Math.max(0, derivedTotal - frozenAmt)
    // `remaining + frozenAmt` equals total account credit (never double-count `frozen`).
    const total = remaining + frozenAmt
    return {
      fetchedAt: Date.now(),
      providerKey: q.providerKey,
      accountId: q.accountId,
      kind: "credit",
      currency,
      unit: currency,
      remaining,
      ...(total > 0 && frozenAmt > 0 ? { total, used: frozenAmt } : {}),
      raw: obj,
    }
  },
}
