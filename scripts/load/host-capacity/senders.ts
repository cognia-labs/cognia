/**
 * Who sends each planned turn (ADR-0259 §12 fairness). A scenario names
 * sender groups; each group is `count` senders of one `weight`. Every
 * arrival goes to one sender, drawn by weight from a generator seeded by the
 * scenario's seed and the arrival's index, so the assignment does not depend
 * on the order arrivals are drawn in and repeats exactly for one seed.
 */
import { createSeededRandom } from "../../../packages/eval-core/src/seeded-random.ts"
import { mixSeed } from "../lib/profile.ts"
import type { HostChatTurnWorkload } from "../lib/scenario.ts"

export interface Sender {
  /** `<group>-<n>`, 1-based within its group. */
  name: string
  group: string
  weight: number
  /** 0-based across every group. */
  index: number
}

export function expandSenders(workload: HostChatTurnWorkload): Sender[] {
  const senders: Sender[] = []
  for (const group of workload.senders) {
    for (let n = 1; n <= group.count; n += 1) {
      senders.push({
        name: `${group.group}-${n}`,
        group: group.group,
        weight: group.weight,
        index: senders.length,
      })
    }
  }
  return senders
}

/**
 * Picks arrivals' senders. A different stream than the arrival process's:
 * the seed is mixed with a constant first, so changing the sender groups
 * never moves an arrival in time.
 */
export function createSenderPicker(senders: readonly Sender[], seed: number) {
  if (senders.length === 0) throw new Error("a Host scenario needs at least one sender")
  const cumulative: number[] = []
  let total = 0
  for (const sender of senders) {
    total += sender.weight
    cumulative.push(total)
  }
  const base = mixSeed(seed, 0x5e7d_e75)
  return (arrivalIndex: number): Sender => {
    const draw = createSeededRandom(mixSeed(base, arrivalIndex))() * total
    let lo = 0
    let hi = cumulative.length - 1
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (cumulative[mid] > draw) hi = mid
      else lo = mid + 1
    }
    return senders[lo]
  }
}
