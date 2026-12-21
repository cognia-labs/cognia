/** Left-border accent color keyed to squad task priority (shared by board & list views). */
export function priorityAccent(priority?: string): string {
  switch (priority) {
    case "critical":
      return "border-l-red-500"
    case "high":
      return "border-l-amber-500"
    case "low":
      return "border-l-blue-500"
    case "background":
      return "border-l-slate-400"
    default:
      return "border-l-border"
  }
}
