import { cn } from "@/lib/utils"

export function ShareText({
  text,
  title,
  className,
}: {
  text: string
  title?: string
  className?: string
}) {
  return (
    <div className={cn("mx-auto w-full max-w-3xl", className)}>
      {title ? <h1 className="mb-4 text-xl font-semibold text-foreground">{title}</h1> : null}
      <pre className="overflow-auto whitespace-pre-wrap rounded-lg border border-transparent bg-muted/70 p-4 text-sm text-foreground">
        {text}
      </pre>
    </div>
  )
}
