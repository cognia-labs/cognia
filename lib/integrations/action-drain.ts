export interface ActionDrainPorts {
  /** Ids of the jobs due now, in the order they are to run. */
  dueIds: () => Promise<string[]>
  /** The account of each job in `ids`, omitting missing or temporarily ineligible jobs. */
  accountsOf: (ids: string[]) => Promise<{ id: string; accountId: string }[]>
  run: (jobId: string) => Promise<unknown>
  /** Jobs of the account running now, whoever started them. */
  running: (accountId: string) => number
  onError: (jobId: string, error: unknown) => void
}

export interface ActionDrainLimits {
  total: number
  perAccount: number
  /** How many jobs to look up at a time. */
  page: number
}

export interface ActionDrain {
  /** Runs every due job and resolves with their ids once they settled. */
  drain: () => Promise<string[]>
  /** A slot the drain does not hold itself became free. */
  slotFreed: () => void
}

/**
 * Runs due jobs as slots free up, accounts in turns. A backlog is held as ids
 * only: a job is read when a slot it could use is free, and started when it is
 * its account's turn. One pass runs at a time; asking again during a pass makes
 * it look for new jobs, so a long backlog of one account delays nobody else.
 */
export function createActionDrain(ports: ActionDrainPorts, limits: ActionDrainLimits): ActionDrain {
  /** Jobs this drain started, by id, until they settle. */
  const inFlight = new Map<string, { accountId: string; settled: Promise<void> }>()
  let pass: Promise<string[]> | undefined
  let lookAgain = false
  let wake: () => void = () => {}

  const slotsTaken = (accountId: string) => {
    let own = 0
    for (const job of inFlight.values()) if (job.accountId === accountId) own += 1
    return Math.max(own, ports.running(accountId))
  }

  const runPass = async (): Promise<string[]> => {
    const ran = new Set<string>()
    const known = new Set<string>()
    let unread: string[] = []
    /** Jobs read and not started, by account; the first account is next. */
    const waiting = new Map<string, string[]>()

    const start = (id: string, accountId: string) => {
      ran.add(id)
      const settled = (async () => {
        try {
          await ports.run(id)
        } catch (error) {
          ports.onError(id, error)
        } finally {
          inFlight.delete(id)
          known.delete(id)
          wake()
        }
      })()
      inFlight.set(id, { accountId, settled })
    }

    const startNext = (): boolean => {
      for (const [accountId, ids] of waiting) {
        if (slotsTaken(accountId) >= limits.perAccount) continue
        waiting.delete(accountId)
        const id = ids.shift()!
        if (ids.length) waiting.set(accountId, ids)
        start(id, accountId)
        return true
      }
      return false
    }

    try {
      while (true) {
        const changed = new Promise<void>((resolve) => {
          wake = resolve
        })
        if (lookAgain) {
          lookAgain = false
          const due = (await ports.dueIds()).filter((id) => !known.has(id) && !inFlight.has(id))
          for (const id of due) known.add(id)
          unread = unread.concat(due)
        }
        while (inFlight.size < limits.total) {
          if (startNext()) continue
          if (!unread.length) break
          const page = unread.slice(0, limits.page)
          unread = unread.slice(limits.page)
          const accounts = await ports.accountsOf(page)
          if (accounts.length < page.length) {
            const selected = new Set(accounts.map(({ id }) => id))
            for (const id of page) if (!selected.has(id)) known.delete(id)
          }
          for (const { id, accountId } of accounts) {
            const ids = waiting.get(accountId)
            if (ids) ids.push(id)
            else waiting.set(accountId, [id])
          }
        }
        if (lookAgain) continue
        if (!unread.length && !waiting.size) break
        await changed
      }
    } finally {
      pass = undefined
    }
    return [...ran]
  }

  return {
    async drain() {
      lookAgain = true
      wake()
      pass ??= runPass()
      const ran = await pass
      await Promise.all(ran.map((id) => inFlight.get(id)?.settled))
      return ran
    },
    slotFreed: () => wake(),
  }
}
