/** Resolve a runtime Tailwind spacing token or an explicit CSS length. */
export function spacing(value: number | string): string {
  if (value === "px") return "1px"
  if (typeof value === "string" && !/^\d+(?:\.\d+)?$/.test(value)) return value
  return "calc(var(--spacing) * " + value + ")"
}
