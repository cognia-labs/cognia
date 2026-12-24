/**
 * What to call each of several people where one is picked: their name, with the
 * id beside it only when somebody else in the list goes by the same one.
 */
export function personLabels(
  people: readonly { userId: string; displayName: string }[]
): Map<string, string> {
  const named = new Map<string, number>()
  for (const { displayName } of people) named.set(displayName, (named.get(displayName) ?? 0) + 1)
  return new Map(
    people.map(({ userId, displayName }) => [
      userId,
      !displayName
        ? userId
        : named.get(displayName)! > 1
          ? `${displayName} (${userId})`
          : displayName,
    ])
  )
}
