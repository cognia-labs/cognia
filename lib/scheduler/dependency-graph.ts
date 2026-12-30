import type { ScheduledTask } from "@/types/scheduler"
import type {
  DependencyKind,
  DependencyEdge,
  DependencyGraph,
  DependencyNode,
} from "@cognia/plugin-contract/types/scheduler/dependency"

export interface BuildDependencyGraphOptions {
  /** When set, restrict the graph to this task + its direct upstream/downstream. */
  focusTaskId?: string
}

function links(tasks: ScheduledTask[], scope: "present" | "declared" = "present") {
  const ids = scope === "present" ? new Set(tasks.map((task) => task.id)) : undefined
  const edges = new Map<string, Map<string, DependencyKind[]>>()
  function link(from: string, to: string, kind: DependencyKind) {
    if (ids && (!ids.has(from) || !ids.has(to))) return
    const adjacent = edges.get(from) ?? new Map<string, DependencyKind[]>()
    const kinds = adjacent.get(to) ?? []
    if (!kinds.includes(kind)) kinds.push(kind)
    adjacent.set(to, kinds)
    edges.set(from, adjacent)
  }
  for (const task of tasks) {
    for (const id of task.trigger.dependsOn ?? []) link(id, task.id, "dependency")
    for (const id of task.onSuccessTaskIds ?? []) link(task.id, id, "success")
    for (const id of task.onFailureTaskIds ?? []) link(task.id, id, "failure")
  }
  return Array.from(edges).flatMap(([from, adjacent]) =>
    Array.from(adjacent, ([to, kinds]) => ({ from, to, kinds }))
  )
}

function components(edges: ReturnType<typeof links>) {
  const ids = new Set<string>()
  for (const { from, to } of edges) ids.add(from).add(to)
  const out = new Map<string, string[]>()
  const incoming = new Map<string, string[]>()
  for (const id of ids) {
    out.set(id, [])
    incoming.set(id, [])
  }
  for (const { from, to } of edges) {
    out.get(from)!.push(to)
    incoming.get(to)!.push(from)
  }
  const seen = new Set<string>()
  const order: string[] = []
  for (const id of ids) {
    if (seen.has(id)) continue
    const stack = [{ id, index: 0 }]
    seen.add(id)
    while (stack.length) {
      const top = stack[stack.length - 1]
      const next = out.get(top.id)![top.index++]
      if (next === undefined) {
        order.push(top.id)
        stack.pop()
      } else if (!seen.has(next)) {
        seen.add(next)
        stack.push({ id: next, index: 0 })
      }
    }
  }
  const group = new Map<string, string>()
  const cycles = new Set<string>()
  for (const root of order.reverse()) {
    if (group.has(root)) continue
    const stack = [root]
    group.set(root, root)
    while (stack.length) {
      const id = stack.pop()!
      for (const prev of incoming.get(id)!) {
        if (prev === root) cycles.add(root)
        if (group.has(prev)) continue
        group.set(prev, root)
        stack.push(prev)
      }
    }
  }
  const levels = new Map<string, number>()
  const blocked = new Set<string>()
  const byGroup = new Map<string, Set<string>>()
  for (const key of group.values()) byGroup.set(key, new Set())
  for (const edge of edges) {
    const a = group.get(edge.from)!,
      b = group.get(edge.to)!
    if (a !== b) byGroup.get(a)!.add(b)
  }
  for (const [source, targets] of byGroup) {
    for (const target of targets) {
      levels.set(target, Math.max(levels.get(target) ?? 0, (levels.get(source) ?? 0) + 1))
      if (cycles.has(source) || blocked.has(source)) blocked.add(target)
    }
  }
  return { ids, group, cycles, levels, blocked }
}

export function buildDependencyGraph(
  tasks: ScheduledTask[],
  options: BuildDependencyGraphOptions = {}
): DependencyGraph {
  const all = links(tasks)
  const { ids, group, cycles, levels, blocked } = components(all)
  const focus = options.focusTaskId
  let shown = ids
  if (focus && tasks.some((task) => task.id === focus)) {
    shown = new Set([focus])
    for (const { from, to } of all)
      if (from === focus || to === focus) {
        shown.add(from)
        shown.add(to)
      }
  }
  const nodes: DependencyNode[] = tasks
    .filter((task) => shown.has(task.id))
    .map((task) => {
      const key = group.get(task.id) ?? task.id
      const inCycle = cycles.has(key)
      return {
        id: task.id,
        name: task.name,
        type: task.type,
        status: task.status,
        level: levels.get(key) ?? 0,
        inCycle,
        blockedByCycle: !inCycle && blocked.has(key),
      }
    })
  const firstLevel = nodes.reduce((min, node) => Math.min(min, node.level), Infinity)
  for (const node of nodes) node.level -= firstLevel
  nodes.sort(
    (a, b) => a.level - b.level || a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
  )
  const edges: DependencyEdge[] = all
    .filter(({ from, to }) => shown.has(from) && shown.has(to))
    .map((edge) => ({
      ...edge,
      inCycle: group.get(edge.from) === group.get(edge.to),
    }))
  const cycleNodeIds = nodes.filter((node) => node.inCycle).map((node) => node.id)
  return {
    nodes,
    edges,
    levelCount: nodes.reduce((max, node) => Math.max(max, node.level + 1), 0),
    cycleNodeIds,
    blockedNodeIds: nodes.filter((node) => node.blockedByCycle).map((node) => node.id),
    hasCycle: cycleNodeIds.length > 0,
  }
}

export function hasDependencyLinks(task: ScheduledTask, allTasks: ScheduledTask[]): boolean {
  return links(allTasks).some((edge) => edge.to === task.id || edge.from === task.id)
}

export function assertAcyclicTaskChanges(current: ScheduledTask[], changed: ScheduledTask[]): void {
  const changedIds = new Set(changed.map((task) => task.id))
  const tasks = [...current.filter((task) => !changedIds.has(task.id)), ...changed]
  const { group, cycles } = components(links(tasks, "declared"))
  if (!cycles.size) return
  const previous = new Map(current.map((task) => [task.id, task]))
  for (const task of changed) {
    const component = group.get(task.id)
    if (component === undefined || !cycles.has(component)) continue
    const before = previous.get(task.id)
    function addsEdge(prior?: string[], next?: string[]) {
      const existing = new Set(prior)
      return next?.some((id) => group.get(id) === component && !existing.has(id))
    }
    if (
      !before ||
      addsEdge(before.trigger.dependsOn, task.trigger.dependsOn) ||
      addsEdge(before.onSuccessTaskIds, task.onSuccessTaskIds) ||
      addsEdge(before.onFailureTaskIds, task.onFailureTaskIds)
    )
      throw new Error(`Task cycle involving "${task.name}"`)
  }
}
