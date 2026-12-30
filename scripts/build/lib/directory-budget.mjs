import fs from "node:fs"
import path from "node:path"

/** Files and bytes under `directory`. */
export function measureDirectory(directory) {
  const total = { files: 0, bytes: 0 }
  for (const entry of fs.readdirSync(directory, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue
    total.files += 1
    total.bytes += fs.lstatSync(path.join(entry.parentPath, entry.name)).size
  }
  return total
}

/** How `total` is over `budget`, in words, or undefined when it fits. */
export function directoryBudgetProblem(total, budget) {
  const over = Object.keys(budget).filter((key) => total[key] > budget[key])
  if (over.length === 0) return undefined
  return over
    .map((key) => `${total[key].toLocaleString("en")} ${key}, limit ${budget[key].toLocaleString("en")}`)
    .join("; ")
}

/**
 * Refuse a staged tree that outgrew what an installer should carry. Both limits
 * matter: many small files slow every install and update, whatever they weigh.
 */
export function assertDirectoryBudget(directory, budget) {
  const total = measureDirectory(directory)
  const problem = directoryBudgetProblem(total, budget)
  if (problem) throw new Error(`${directory} is over its budget: ${problem}`)
  return total
}
