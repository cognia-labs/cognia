function intern(table, value) {
  const key = JSON.stringify(value)
  if (!table.has(key)) table.set(key, table.size)
  return table.get(key)
}

// Project the generated JSON only for its browser-dev consumer. Keep the
// original files as inputs so regeneration invalidates the module through HMR.
export default function devCatalogLoader(source) {
  const data = JSON.parse(source)
  if (this.resourcePath.endsWith("lucide-catalog.generated.json")) {
    // Name and alias lookup already uses the plugin contract's own index.
    // Keep the geometry as strings until an icon is actually requested.
    const nodes = new Map()
    const entries = Object.fromEntries(
      Object.entries(data.entries).map(([name, { className, iconNode }]) => [
        name,
        [className, ...iconNode.map((node) => intern(nodes, node))],
      ])
    )
    return `export default ${JSON.stringify({ entries, nodes: [...nodes.keys()] })}`
  }

  // Commands share a small vocabulary of policies. Intern whole records,
  // including fields introduced by later contract versions. Keep the arm
  // when it differs from the command name (ADR-0175).
  const { commands, ...header } = data
  const policies = new Map()
  const rows = commands.map(({ name, resource, verb, arm, ...policy }) => {
    const row = [name, resource, verb, intern(policies, policy)]
    if (arm !== name) row.push(arm)
    return row
  })
  return `export default ${JSON.stringify({ header, rows, policies: [...policies.keys()] })}`
}
